// A fake Docker CLI for runtime tests. It keeps containers and images in
// memory and answers the docker commands that the runtime manager runs.
import type { CommandOptions, CommandResult, CommandRunner } from '../../src/server/runtime/command.js';
import { PROBE_SCRIPT } from '../../src/server/runtime/probe.js';

export interface FakeMount {
  Type: string;
  Source: string;
  Name?: string;
  Destination: string;
  RW: boolean;
}

export interface FakeContainer {
  Id: string;
  Name: string;
  Created: string;
  Image: string;
  State: { Running: boolean; Status: string; StartedAt: string };
  Config: { Labels: Record<string, string>; Env: string[]; User: string; Image: string };
  Mounts: FakeMount[];
  /** The probe answers for this container. */
  probe?: Partial<ProbeAnswers>;
  claudeMd?: string | null;
  vscodeAttached?: boolean;
  gitDubious?: boolean;
}

export interface ProbeAnswers {
  arch: string;
  libc: string;
  home: string;
  git: string;
  tools: Record<string, boolean>;
  pythonFull: boolean;
  playwright: boolean;
  logins: Record<string, boolean>;
}

const DEFAULT_PROBE: ProbeAnswers = {
  arch: 'x86_64',
  libc: 'glibc',
  home: '/home/vscode',
  git: 'git version 2.56.1',
  tools: { git: true, gh: true, node: true, python3: true, sf: false, gcloud: true, npx: true },
  pythonFull: false,
  playwright: false,
  logins: {},
};

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code = 1): CommandResult => ({ code, stdout: '', stderr });

let seq = 0;
function newId(): string {
  seq++;
  return seq.toString(16).padStart(12, '0') + 'f'.repeat(52);
}

export class FakeDocker implements CommandRunner {
  readonly containers = new Map<string, FakeContainer>();
  readonly images = new Map<string, { id: string; labels: Record<string, string> }>();
  readonly calls: { command: string; args: string[]; opts?: CommandOptions }[] = [];
  /** Answers an exec before the built-in answers when it returns a result (milestone M17). */
  onExec: ((container: FakeContainer, argv: string[], user: string) => CommandResult | undefined) | null = null;
  /** Runs before each docker run, so a test can hold a start or change something under it. */
  beforeRun: (() => Promise<void> | void) | null = null;
  /** Answers devcontainer CLI calls. */
  devcontainer: (args: string[], opts?: CommandOptions) => CommandResult = () => fail('devcontainer: not set up');
  clock = Date.parse('2026-12-23T10:00:00Z');

  constructor() {
    this.images.set('acc-runner:latest', { id: 'sha256:runner', labels: {} });
  }

  addContainer(c: Partial<FakeContainer> & { Name: string }): FakeContainer {
    const full: FakeContainer = {
      Id: c.Id ?? newId(),
      Created: c.Created ?? new Date(this.clock).toISOString(),
      Image: c.Image ?? 'img',
      State: c.State ?? { Running: false, Status: 'exited', StartedAt: '2026-12-01T00:00:00Z' },
      Mounts: c.Mounts ?? [],
      ...c,
      Name: c.Name.startsWith('/') ? c.Name : `/${c.Name}`,
      Config: { Labels: {}, Env: [], User: '', Image: c.Image ?? 'img', ...(c.Config ?? {}) },
    };
    this.containers.set(full.Id, full);
    return full;
  }

  find(ref: string): FakeContainer | undefined {
    for (const c of this.containers.values()) {
      if (c.Id === ref || c.Id.startsWith(ref) || c.Name === `/${ref}` || c.Name === ref) return c;
    }
    return undefined;
  }

  commands(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(' '));
  }

  async run(command: string, args: string[], opts?: CommandOptions): Promise<CommandResult> {
    this.calls.push({ command, args, opts });
    if (command === 'devcontainer') return this.devcontainer(args, opts);
    const [sub, ...rest] = args;
    switch (sub) {
      case 'ps':
        return this.ps(rest);
      case 'container':
        if (rest[0] === 'inspect') return this.inspect(rest.slice(1));
        break;
      case 'image':
        if (rest[0] === 'inspect') return this.imageInspect(rest.slice(1));
        break;
      case 'start': {
        const c = this.find(rest[0]!);
        if (!c) return fail(`Error: No such container: ${rest[0]}`);
        c.State = { Running: true, Status: 'running', StartedAt: new Date(this.clock).toISOString() };
        return ok(rest[0] + '\n');
      }
      case 'stop': {
        const c = this.find(rest[rest.length - 1]!);
        if (!c) return fail('Error: No such container');
        c.State = { ...c.State, Running: false, Status: 'exited' };
        return ok();
      }
      case 'rm': {
        const c = this.find(rest[rest.length - 1]!);
        if (c) this.containers.delete(c.Id);
        return ok();
      }
      case 'exec':
        return this.exec(rest, opts);
      case 'run':
        await this.beforeRun?.();
        return this.runContainer(rest);
      case 'build': {
        const tag = rest[rest.indexOf('--tag') + 1]!;
        const labels: Record<string, string> = {};
        rest.forEach((a, i) => {
          if (a === '--label') {
            const [k, ...v] = rest[i + 1]!.split('=');
            labels[k!] = v.join('=');
          }
        });
        this.images.set(tag, { id: `sha256:${newId()}`, labels });
        return ok('built');
      }
    }
    return fail(`fake docker: unsupported command ${args.join(' ')}`);
  }

  private ps(args: string[]): CommandResult {
    const filters: string[] = [];
    args.forEach((a, i) => {
      if (a === '--filter') filters.push(args[i + 1]!);
    });
    const all = args.includes('-a');
    const ids = [...this.containers.values()]
      .filter((c) => all || c.State.Running)
      .filter((c) =>
        filters.every((f) => {
          const m = /^label=([^=]+)(?:=(.*))?$/.exec(f);
          if (!m) return true;
          const v = c.Config.Labels[m[1]!];
          return m[2] === undefined ? v !== undefined : v === m[2];
        }),
      )
      .map((c) => c.Id);
    return ok(ids.join('\n') + (ids.length ? '\n' : ''));
  }

  private inspect(refs: string[]): CommandResult {
    const found = refs.map((r) => this.find(r)).filter((c): c is FakeContainer => !!c);
    const out = found.map(({ probe: _p, claudeMd: _c, vscodeAttached: _v, gitDubious: _g, ...raw }) => raw);
    return { code: found.length === refs.length ? 0 : 1, stdout: JSON.stringify(out), stderr: found.length === refs.length ? '' : 'Error: No such container' };
  }

  private imageInspect(args: string[]): CommandResult {
    const tag = args[args.length - 1]!;
    const img = this.images.get(tag);
    if (!img) return fail(`Error: No such image: ${tag}`);
    const format = args[args.indexOf('--format') + 1] ?? '';
    if (format.includes('acc.dockerfile-hash')) return ok((img.labels['acc.dockerfile-hash'] ?? '') + '\n');
    return ok(img.id + '\n');
  }

  private runContainer(args: string[]): CommandResult {
    const labels: Record<string, string> = {};
    const env: string[] = [];
    const mounts: FakeMount[] = [];
    let name = '';
    let user = '';
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--detach' || a === '--init') continue;
      if (a === '--name') name = args[++i]!;
      else if (a === '--user') user = args[++i]!;
      else if (a === '--workdir' || a === '--network') i++;
      else if (a === '--label') {
        const [k, ...v] = args[++i]!.split('=');
        labels[k!] = v.join('=');
      } else if (a === '--env') env.push(args[++i]!);
      else if (a === '--mount') {
        const fields = Object.fromEntries(
          args[++i]!.split(',').map((f) => {
            const [k, ...v] = f.split('=');
            return [k!, v.join('=')];
          }),
        );
        mounts.push({
          Type: fields.type!,
          Source: fields.type === 'volume' ? `/var/lib/docker/volumes/${fields.source ?? 'anon'}/_data` : fields.source!,
          Name: fields.type === 'volume' ? (fields.source ?? newId()) : undefined,
          Destination: fields.target!,
          RW: !('readonly' in fields),
        });
      } else break;
    }
    if (this.find(name)) return fail(`Conflict. The container name "/${name}" is already in use`, 125);
    const image = args[i]!;
    if (!this.images.has(image)) return fail(`Unable to find image '${image}' locally`, 125);
    const c = this.addContainer({
      Name: name,
      Image: image,
      State: { Running: true, Status: 'running', StartedAt: new Date(this.clock).toISOString() },
      Config: { Labels: labels, Env: env, User: user, Image: image },
      Mounts: mounts,
    });
    return ok(c.Id + '\n');
  }

  private exec(args: string[], _opts?: CommandOptions): CommandResult {
    let i = 0;
    let user = '';
    for (; i < args.length; i++) {
      const a = args[i]!;
      if (a === '-i') continue;
      if (a === '-u') user = args[++i]!;
      else if (a === '-w' || a === '-e') i++;
      else break;
    }
    const c = this.find(args[i]!);
    if (!c) return fail('Error: No such container');
    if (!c.State.Running) return fail(`Error response from daemon: container ${c.Id} is not running`);
    const argv = args.slice(i + 1);
    const hooked = this.onExec?.(c, argv, user);
    if (hooked) return hooked;
    if (argv[0] === 'sh' && argv[2] === PROBE_SCRIPT) {
      const p = { ...DEFAULT_PROBE, ...(c.probe ?? {}) };
      const tools = { ...DEFAULT_PROBE.tools, ...(c.probe?.tools ?? {}) };
      const lines = [`arch=${p.arch}`, `libc=${p.libc}`, `home=${p.home}`, `git=${p.git}`];
      for (const [t, v] of Object.entries(tools)) lines.push(`tool.${t}=${v ? 1 : 0}`);
      lines.push(`python.full=${p.pythonFull ? 1 : 0}`, `playwright=${p.playwright ? 1 : 0}`);
      for (const login of argv.slice(4)) lines.push(`ghlogin.${login}=${p.logins[login] ? 1 : 0}`);
      lines.push('probe=done');
      return ok(lines.join('\n') + '\n');
    }
    if (argv[0] === 'sh' && argv[2]?.includes('CLAUDE.md')) {
      return c.claudeMd == null ? fail('No such file') : ok(c.claudeMd);
    }
    if (argv[0] === 'sh' && argv[2]?.includes('/proc/')) return ok(c.vscodeAttached ? 'attached\n' : 'free\n');
    if (argv[0] === 'git' && argv[3] === 'rev-parse') {
      return c.gitDubious ? fail(`fatal: detected dubious ownership in repository at '${argv[2]}'`, 128) : ok('.git\n');
    }
    if (argv[0] === 'git' && argv[1] === 'config') {
      c.gitDubious = false;
      return ok();
    }
    void user;
    return ok(`ran ${argv.join(' ')}\n`);
  }
}
