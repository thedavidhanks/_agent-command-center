// Terminal sessions for sign-in (milestone M21, spec sections 6.8 items 3, 5,
// and 9, 6.10 item 1a, and 11 item 6).
//
// One session joins one browser WebSocket to one TTY exec in a container.
// The rules in code:
//   1. The resolver picks the container and the command. The browser picks
//      neither (targets.ts).
//   2. Every exec runs as vscode.
//   3. At most `maxOpen` terminals are open at once, and one per sign-in target.
//   4. A terminal closes after `idleMs` without input or output.
//   5. Closing the socket ends the session. In a runtime, ACC stops the
//      process through the PID file that the wrapper wrote. A throwaway
//      container is removed with docker rm -f.
//   6. ACC never logs or stores the stream. Log lines carry only the session
//      ID, the purpose, the container, and Docker's own error text.
//   7. Exit code 0 runs the plan's follow-up, such as recording the Google
//      sign-in time for the reminder clock (spec section 6.8, item 5).
import { randomBytes } from 'node:crypto';
import { MAX_TERMINAL_INPUT, type TerminalInfo, type TerminalRequest, type TerminalServerMessage } from '../../shared/terminal.js';
import type { Instance } from '../config.js';
import { LABELS } from '../runtime/constants.js';
import type { Docker } from '../runtime/docker.js';
import { firstLine } from '../runtime/docker.js';
import type { TtyBackend, TtyExec } from './engine.js';
import { TERMINAL_USER, TerminalRefused, type TerminalFollowUp, type TerminalPlan } from './targets.js';

/** The kind label of a throwaway sign-in container. */
export const TERMINAL_KIND = 'terminal-signin';
/** The label that ties a throwaway container to its session. */
export const TERMINAL_SESSION_LABEL = 'acc.terminal-session';
export const DEFAULT_MAX_TERMINALS = 3;
export const DEFAULT_IDLE_MS = 10 * 60_000;

/** Where the wrapper writes the process ID inside a runtime. */
const PID_DIR = '/tmp/acc/term';
/** Writes the PID to $0 and then replaces itself with the command, so the PID stays the same. */
const PID_WRAPPER = `mkdir -p ${PID_DIR} 2>/dev/null; echo $$ > "$0" 2>/dev/null; exec "$@"`;
/**
 * Hangs up the process group and the process, then kills both, then removes
 * the PID file. dash's kill takes no "--" and stops at the first bad number,
 * so each kill names one target.
 */
const KILL_SCRIPT = [
  'p=$(cat "$0" 2>/dev/null)',
  'case "$p" in ""|*[!0-9]*) rm -f "$0"; exit 0;; esac',
  'kill -HUP -"$p" 2>/dev/null; kill -HUP "$p" 2>/dev/null',
  'sleep 1',
  'kill -KILL -"$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null',
  'rm -f "$0"',
].join('\n');
const RM_PID_SCRIPT = 'rm -f "$0"';

export interface TerminalIo {
  sendJson(message: TerminalServerMessage): void;
  sendBytes(data: Buffer): void;
  close(code: number): void;
}

export interface TerminalHandle {
  readonly id: string;
  input(data: string): void;
  resize(cols: number, rows: number): void;
  /** Ends the session. Safe to call more than once. */
  end(): Promise<void>;
}

export interface TerminalServiceOptions {
  resolver: { resolve(req: TerminalRequest): Promise<TerminalPlan> };
  backend: TtyBackend;
  /** The Docker CLI, for throwaway containers and for stopping a process in a runtime. */
  docker: Docker;
  instance: Instance;
  /** Labels added to every throwaway container, such as acc.test=true in tests. */
  extraLabels?: () => Record<string, string>;
  /** The Docker network of throwaway containers, when ACC uses one. */
  network?: string | null;
  /** Runs after exit code 0. It returns a sentence for the panel, or null. */
  followUp?: (f: TerminalFollowUp) => Promise<string | null>;
  maxOpen?: number;
  idleMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const clamp = (n: unknown, lo: number, hi: number, dflt: number) =>
  typeof n === 'number' && Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : dflt;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

class TerminalSession implements TerminalHandle {
  readonly id = randomBytes(12).toString('hex');
  plan: TerminalPlan | null = null;
  private exec: TtyExec | null = null;
  /** The exec's container: the runtime's ID or the throwaway container's ID. */
  private container: string | null = null;
  private throwaway: string | null = null;
  private cols = 80;
  private rows = 24;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private ending: Promise<void> | null = null;
  private exited = false;

  constructor(
    private readonly svc: TerminalService,
    private readonly o: TerminalServiceOptions,
    private readonly io: TerminalIo,
  ) {}

  get pidFile(): string {
    return `${PID_DIR}/${this.id}.pid`;
  }

  get ended(): boolean {
    return this.ending !== null;
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    if (this.ended) return;
    const ms = this.o.idleMs ?? DEFAULT_IDLE_MS;
    this.idle = setTimeout(() => {
      const minutes = Math.round(ms / 60_000);
      this.io.sendJson({
        type: 'error',
        message: `ACC closed the terminal after ${minutes >= 1 ? `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : 'a short time'} without activity.`,
      });
      void this.end();
    }, ms);
    this.idle.unref?.();
  }

  private fail(message: string): void {
    this.io.sendJson({ type: 'error', message });
    void this.end();
  }

  async start(req: TerminalRequest): Promise<void> {
    this.touch();
    let plan: TerminalPlan;
    try {
      plan = await this.o.resolver.resolve(req);
    } catch (err) {
      if (!(err instanceof TerminalRefused)) this.o.log?.('could not plan a terminal', { purpose: req.purpose, error: errText(err) });
      this.fail(err instanceof TerminalRefused ? err.message : 'ACC could not prepare the terminal.');
      return;
    }
    if (this.ended) return;
    if (this.svc.keyTaken(plan.key, this)) {
      this.fail('A terminal for this sign-in is already open. Use that one, or close it first.');
      return;
    }
    this.plan = plan;

    try {
      if (plan.target.kind === 'throwaway') {
        this.throwaway = this.svc.throwawayName(plan.target.slot);
        this.container = await this.svc.runThrowaway(this.throwaway, plan, this.id);
      } else {
        this.container = plan.target.containerId;
      }
      if (this.ended) {
        // The socket closed while the container started, so end() may have run before the container existed.
        if (this.throwaway) await this.svc.removeThrowaway(this.throwaway);
        return;
      }
      const info: TerminalInfo = {
        sessionId: this.id,
        purpose: plan.purpose,
        signin: plan.signin,
        title: plan.title,
        container: plan.target.kind === 'runtime' ? plan.target.name : this.throwaway!,
        containerKind: plan.target.kind,
        user: TERMINAL_USER,
        account: plan.account,
        command: plan.argv[0] === 'sh' ? 'a login shell' : plan.argv.join(' '),
        idleMinutes: Math.round((this.o.idleMs ?? DEFAULT_IDLE_MS) / 60_000),
      };
      this.io.sendJson({ type: 'info', info });
      this.io.sendJson({ type: 'state', state: 'connecting' });

      const env = ['TERM=xterm-256color', ...Object.entries(plan.env).map(([k, v]) => `${k}=${v}`)];
      const argv = plan.target.kind === 'runtime' ? ['sh', '-c', PID_WRAPPER, this.pidFile, ...plan.argv] : plan.argv;
      const exec = await this.o.backend.open({
        container: this.container,
        argv,
        user: TERMINAL_USER,
        ...(plan.workdir ? { workdir: plan.workdir } : {}),
        env,
        cols: this.cols,
        rows: this.rows,
      });
      if (this.ended) {
        exec.stream.destroy();
        await this.stopProcess(exec);
        return;
      }
      this.exec = exec;
      exec.stream.on('data', (chunk: Buffer) => {
        this.touch();
        this.io.sendBytes(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      const done = () => void this.finish();
      exec.stream.once('end', done);
      exec.stream.once('close', done);
      exec.stream.once('error', done);
      this.io.sendJson({ type: 'state', state: 'connected' });
      this.touch();
    } catch (err) {
      this.o.log?.('could not open a terminal', { session: this.id, purpose: plan.purpose, container: this.container, error: errText(err) });
      this.fail(`ACC could not open the terminal. ${errText(err)}`);
    }
  }

  /** The process ended by itself. */
  private async finish(): Promise<void> {
    if (this.exited || this.ended || !this.exec || !this.plan) return;
    this.exited = true;
    const exec = this.exec;
    let code: number | null = null;
    try {
      code = await exec.exitCode();
    } catch {
      code = null;
    }
    let note: string | null = null;
    if (code === 0 && this.o.followUp) {
      try {
        note = await this.o.followUp(this.plan.followUp);
      } catch (err) {
        this.o.log?.('a terminal follow-up failed', { session: this.id, error: errText(err) });
      }
    }
    this.io.sendJson({ type: 'exit', code, signedIn: code === 0 && this.plan.signin !== 'shell', note });
    await this.end();
  }

  input(data: string): void {
    if (!this.exec || this.ended || typeof data !== 'string' || data.length === 0) return;
    if (data.length > MAX_TERMINAL_INPUT) {
      this.io.sendJson({ type: 'error', message: 'ACC dropped a paste that was larger than 64 KB.' });
      return;
    }
    this.touch();
    this.exec.stream.write(data, 'utf8');
  }

  resize(cols: number, rows: number): void {
    this.cols = clamp(cols, 2, 500, this.cols);
    this.rows = clamp(rows, 2, 200, this.rows);
    if (!this.exec || this.ended) return;
    this.exec.resize(this.cols, this.rows).catch(() => {});
  }

  /** Stops a process that still runs in a runtime, and removes the PID file. */
  private async stopProcess(exec: TtyExec): Promise<void> {
    if (!this.plan || this.plan.target.kind !== 'runtime' || !this.container) return;
    let running = false;
    try {
      running = await exec.running();
    } catch {
      running = false;
    }
    // A finished process's PID may already belong to another process, so only a running one is killed.
    const script = running ? KILL_SCRIPT : RM_PID_SCRIPT;
    try {
      await this.o.docker.exec(this.container, ['sh', '-c', script, this.pidFile], { user: TERMINAL_USER, timeoutMs: 15_000 });
    } catch (err) {
      this.o.log?.('could not stop a terminal process', { session: this.id, container: this.container, error: errText(err) });
    }
  }

  end(): Promise<void> {
    if (this.ending) return this.ending;
    this.ending = (async () => {
      if (this.idle) clearTimeout(this.idle);
      this.idle = null;
      const exec = this.exec;
      if (exec) {
        exec.stream.removeAllListeners('data');
        exec.stream.on('error', () => {});
        exec.stream.destroy();
        await this.stopProcess(exec);
      }
      if (this.throwaway) await this.svc.removeThrowaway(this.throwaway);
      this.svc.forget(this);
      this.io.close(1000);
    })();
    return this.ending;
  }
}

/** A handle for a terminal that never started, such as one over the limit. */
const refusedHandle = (id: string): TerminalHandle => ({ id, input: () => {}, resize: () => {}, end: async () => {} });

export class TerminalService {
  private readonly sessions = new Set<TerminalSession>();

  constructor(private readonly o: TerminalServiceOptions) {}

  /** The number of open terminals, including ones that are still starting. */
  get openCount(): number {
    return this.sessions.size;
  }

  /** Opens a terminal for a request. The handle exists at once, and the terminal starts in the background. */
  open(req: TerminalRequest, io: TerminalIo, size?: { cols?: number; rows?: number }): TerminalHandle {
    const max = this.o.maxOpen ?? DEFAULT_MAX_TERMINALS;
    if (this.sessions.size >= max) {
      io.sendJson({ type: 'error', message: `ACC allows at most ${max} terminals at once. Close one, then try again.` });
      io.close(1013);
      return refusedHandle('refused');
    }
    const s = new TerminalSession(this, this.o, io);
    if (size) s.resize(size.cols ?? 80, size.rows ?? 24);
    this.sessions.add(s);
    void s.start(req);
    return s;
  }

  /** True when another open session already serves this key. */
  keyTaken(key: string, self: TerminalSession): boolean {
    for (const s of this.sessions) if (s !== self && !s.ended && s.plan?.key === key) return true;
    return false;
  }

  forget(s: TerminalSession): void {
    this.sessions.delete(s);
  }

  throwawayName(slot: string): string {
    return `${this.o.instance === 'daily' ? 'acc' : 'acc-dev'}-term-${slot}-${randomBytes(4).toString('hex')}`;
  }

  /** Starts a throwaway container that mounts only the plan's one volume, and returns its ID. */
  async runThrowaway(name: string, plan: TerminalPlan, sessionId: string): Promise<string> {
    if (plan.target.kind !== 'throwaway') throw new Error('The plan has no throwaway container.');
    const t = plan.target;
    const labels = ['--label', `${LABELS.kind}=${TERMINAL_KIND}`, '--label', `${LABELS.instance}=${this.o.instance}`, '--label', `${TERMINAL_SESSION_LABEL}=${sessionId}`];
    for (const [k, v] of Object.entries(this.o.extraLabels?.() ?? {})) labels.push('--label', `${k}=${v}`);
    const args = [
      'run',
      '-d',
      '--name',
      name,
      ...labels,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      TERMINAL_USER,
      '--mount',
      `type=volume,source=${t.volume},target=${t.mountTarget}`,
      ...(this.o.network ? ['--network', this.o.network] : []),
      '--entrypoint',
      'sleep',
      t.image,
      'infinity',
    ];
    const r = await this.o.docker.raw(args, { timeoutMs: 60_000 });
    const id = r.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (r.code !== 0 || !/^[a-f0-9]{12,128}$/i.test(id)) {
      await this.removeThrowaway(name);
      throw new Error(`Docker could not start the sign-in container. Docker said: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    }
    return id;
  }

  async removeThrowaway(name: string): Promise<void> {
    try {
      const r = await this.o.docker.raw(['rm', '-f', name], { timeoutMs: 20_000 });
      if (r.code !== 0 && !/no such container/i.test(r.stderr)) {
        this.o.log?.('could not remove a sign-in container', { name, error: firstLine(r.stderr) });
      }
    } catch (err) {
      this.o.log?.('could not remove a sign-in container', { name, error: errText(err) });
    }
  }

  /**
   * Removes throwaway sign-in containers of this instance that no open
   * session owns, such as ones left by a crash. It touches no other container.
   */
  async sweep(): Promise<string[]> {
    let ids: string[];
    try {
      ids = await this.o.docker.listIds([`label=${LABELS.kind}=${TERMINAL_KIND}`, `label=${LABELS.instance}=${this.o.instance}`]);
    } catch (err) {
      this.o.log?.('could not list sign-in containers', { error: errText(err) });
      return [];
    }
    if (ids.length === 0 || this.sessions.size > 0) return [];
    for (const id of ids) await this.removeThrowaway(id);
    return ids;
  }

  /** Ends every terminal, for shutdown. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.end()));
  }
}
