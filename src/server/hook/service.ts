// The app side of the outside-session hook (spec section 6.7, items 6 to 15).
//
// 1. The hook opens a prompt. The service maps the session's folder to a
//    project and stores the prompt through the prompt broker, which publishes
//    prompt.created with source "outside" (items 7 to 9).
// 2. The hook then long-polls. Dave answers through the broker's answer route,
//    the same route as for ACC prompts. The broker hands the result to this
//    service, which stores the hook's decision and wakes the waiting hook
//    (item 10).
// 3. The hook may give up: Dave answered in VS Code, the session ended, or the
//    hook reached its time limit. The service then closes the prompt or labels
//    its alert "answer in VS Code" (item 11). A hook that vanishes without a
//    word gets the same label after a grace period.
// 4. Each instance has its own secret, kept in its own database (6.17, item
//    4a). Every hook request must carry it (section 10, item 6).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Db } from '../db/index.js';
import type { PromptBroker } from '../prompts/broker.js';
import {
  HOOK_CONFIG_FILE,
  InstallError,
  applyPlan,
  containerCommand,
  containerPaths,
  hostInstructions,
  installedCommands,
  planContainer,
  readHookSource,
  hookSourcePath,
  type FileChange,
  type HookFileConfig,
  type HostInstructions,
  type InstallPlan,
} from './install.js';
import type { ProjectMapper } from './project-map.js';

export const SECRET_HEADER = 'x-acc-hook-secret';

/** The decision JSON that the hook prints inside hookSpecificOutput (spike 7, item 6). */
export type HookDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string };

export type WaitResult =
  | { status: 'open' }
  | { status: 'answered'; decision: HookDecision }
  | { status: 'closed'; promptStatus: string };

export type ReleaseReason = 'closed_elsewhere' | 'session_ended' | 'time_limit' | 'hook_stopped';
export const RELEASE_REASONS: ReleaseReason[] = ['closed_elsewhere', 'session_ended', 'time_limit', 'hook_stopped'];

export interface OpenRequest {
  hookVersion?: number;
  location: 'container' | 'host';
  hostname?: string | null;
  sessionId: string;
  cwd?: string | null;
  transcriptPath?: string | null;
  toolName: string;
  toolInput: Record<string, unknown>;
  permissionSuggestions?: unknown[];
  agentId?: string | null;
}

export interface PingRequest {
  hookVersion?: number;
  location: 'container' | 'host';
  hostname?: string | null;
  platform?: string | null;
  node?: string | null;
}

export interface HookSeen {
  at: string;
  hookVersion: number | null;
  platform?: string | null;
  node?: string | null;
  hostname?: string | null;
}

export interface HookServiceOptions {
  db: Db;
  broker: PromptBroker;
  mapper: ProjectMapper;
  instance: string;
  port: number;
  /**
   * The claude-code-config volume as ACC's container sees it. Null turns the
   * dev container install off, which is what tests get unless they pass a
   * temp folder.
   */
  configDir: string | null;
  hostUserProfile: string | null;
  /** The host's settings.json through a read-only mount, if one exists. */
  hostSettingsPath?: string | null;
  /** The URL that hooks in dev containers call. The default is http://host.docker.internal:<port>. */
  containerUrl?: string;
  /** How long one wait request is held before it returns "open". */
  holdMs?: number;
  /** A hook that has not called for this long is treated as gone. */
  staleMs?: number;
  sweepMs?: number;
  hookSourceFile?: string;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface HookRow {
  id: number;
  source: string;
  kind: 'permission' | 'question';
  status: string;
  hook_decision_json: string | null;
}

const URL_FORM = /^http:\/\/[A-Za-z0-9.-]+:\d{1,5}$/;

export function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/** Turns the broker's result into the decision that the hook prints. */
export function toHookDecision(kind: 'permission' | 'question', result: PermissionResult): HookDecision {
  if (result.behavior === 'deny') return { behavior: 'deny', message: result.message };
  const out: HookDecision = { behavior: 'allow' };
  // A question's answers travel in updatedInput (spike 4 and spike 7, item 6.3).
  if (kind === 'question' && result.updatedInput) out.updatedInput = result.updatedInput;
  // "Allow always" reaches only this session (spec 6.7, item 3).
  const ups = (result.updatedPermissions ?? []).filter((u) => (u as { destination?: string }).destination === 'session');
  if (ups.length) out.updatedPermissions = ups;
  return out;
}

export class HookService {
  readonly holdMs: number;
  readonly staleMs: number;
  private readonly waiters = new Map<number, Set<(r: WaitResult) => void>>();
  private readonly lastSeen = new Map<number, number>();
  private readonly startedAt: number;
  private timer: NodeJS.Timeout | null = null;
  private cachedSecret: string | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: HookServiceOptions) {
    this.holdMs = opts.holdMs ?? 25_000;
    this.staleMs = opts.staleMs ?? 120_000;
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    opts.broker.setOutsideAnswerListener((promptId, result) => this.onAnswered(promptId, result));
  }

  // -------------------------------------------------------------------------
  // Secret (spec 6.17, item 4a, and 10, item 6)

  /** This instance's hook secret. The first call generates it. */
  secret(): string {
    if (this.cachedSecret) return this.cachedSecret;
    this.opts.db
      .prepare("INSERT INTO hook_state (key, value, updated_at) VALUES ('secret', ?, ?) ON CONFLICT (key) DO NOTHING")
      .run(randomBytes(32).toString('hex'), new Date(this.now()).toISOString());
    const row = this.opts.db.prepare("SELECT value FROM hook_state WHERE key = 'secret'").get() as { value: string };
    this.cachedSecret = row.value;
    return row.value;
  }

  /** Compares in constant time. Hashing first makes both sides the same length. */
  verify(given: string | string[] | undefined): boolean {
    if (typeof given !== 'string' || given.length === 0 || given.length > 1024) return false;
    return timingSafeEqual(digest(given), digest(this.secret()));
  }

  // -------------------------------------------------------------------------
  // Hook calls

  async open(req: OpenRequest): Promise<{ promptId: number; holdMs: number; projectId: number | null }> {
    const mapped = await this.opts.mapper.map({ location: req.location, cwd: req.cwd ?? null, hostname: req.hostname ?? null });
    const promptId = this.opts.broker.requestOutside({
      projectId: mapped.projectId,
      toolName: req.toolName,
      input: req.toolInput ?? {},
      suggestions: req.permissionSuggestions ?? [],
      agentId: req.agentId ?? null,
      sessionId: req.sessionId,
      cwd: req.cwd ?? null,
      transcriptPath: req.transcriptPath ?? null,
      location: req.location,
      container: mapped.container,
    });
    this.lastSeen.set(promptId, this.now());
    this.record(`request.${req.location}`, { at: new Date(this.now()).toISOString(), hookVersion: req.hookVersion ?? null, hostname: req.hostname ?? null });
    this.opts.log?.('outside prompt opened', { promptId, projectId: mapped.projectId, via: mapped.via, location: req.location });
    return { promptId, holdMs: this.holdMs, projectId: mapped.projectId };
  }

  /** Long-poll. Resolves with the answer, or with "open" after holdMs. */
  wait(promptId: number, signal?: AbortSignal): Promise<WaitResult | null> {
    const row = this.row(promptId);
    if (!row) return Promise.resolve(null);
    this.lastSeen.set(promptId, this.now());
    const now = this.settled(row);
    if (now) return Promise.resolve(now);

    return new Promise<WaitResult>((resolve) => {
      let set = this.waiters.get(promptId);
      if (!set) this.waiters.set(promptId, (set = new Set()));
      const done = (r: WaitResult) => {
        clearTimeout(timer);
        set!.delete(done);
        if (set!.size === 0) this.waiters.delete(promptId);
        this.lastSeen.set(promptId, this.now());
        resolve(r);
      };
      const timer = setTimeout(() => done({ status: 'open' }), this.holdMs);
      set.add(done);
      signal?.addEventListener('abort', () => done({ status: 'open' }));
    });
  }

  /** The hook ended without an answer (spec 6.7, item 11). Returns false for an unknown prompt. */
  release(promptId: number, reason: ReleaseReason): boolean {
    const row = this.row(promptId);
    if (!row) return false;
    this.lastSeen.delete(promptId);
    if (row.status !== 'open') return true;
    this.opts.db.prepare('UPDATE prompts SET hook_released_reason = ? WHERE id = ?').run(reason, promptId);
    const status = reason === 'closed_elsewhere' || reason === 'session_ended' ? 'closed_elsewhere' : 'answer_in_vscode';
    this.opts.broker.closeOutside(promptId, status);
    this.wake(promptId, { status: 'closed', promptStatus: status });
    this.opts.log?.('outside prompt released by its hook', { promptId, reason });
    return true;
  }

  ping(req: PingRequest): { ok: true; instance: string } {
    this.record(`ping.${req.location}`, {
      at: new Date(this.now()).toISOString(),
      hookVersion: req.hookVersion ?? null,
      platform: req.platform ?? null,
      node: req.node ?? null,
      hostname: req.hostname ?? null,
    });
    return { ok: true, instance: this.opts.instance };
  }

  // -------------------------------------------------------------------------
  // Answers and lost hooks

  private onAnswered(promptId: number, result: PermissionResult): void {
    const row = this.row(promptId);
    if (!row) return;
    const decision = toHookDecision(row.kind, result);
    this.opts.db.prepare('UPDATE prompts SET hook_decision_json = ? WHERE id = ?').run(JSON.stringify(decision), promptId);
    this.wake(promptId, { status: 'answered', decision });
  }

  private settled(row: HookRow): WaitResult | null {
    if (row.hook_decision_json) return { status: 'answered', decision: JSON.parse(row.hook_decision_json) as HookDecision };
    if (row.status !== 'open') return { status: 'closed', promptStatus: row.status };
    return null;
  }

  private wake(promptId: number, r: WaitResult): void {
    for (const w of [...(this.waiters.get(promptId) ?? [])]) w(r);
  }

  /**
   * Labels open outside prompts whose hook stopped calling. The dialog may
   * still be open in VS Code, so the alert stays with "answer in VS Code"
   * (anti-goal 4). Returns the IDs it labelled.
   */
  sweep(): number[] {
    const rows = this.opts.db.prepare("SELECT id FROM prompts WHERE source = 'outside' AND status = 'open'").all() as { id: number }[];
    const out: number[] = [];
    const now = this.now();
    for (const { id } of rows) {
      if ((this.waiters.get(id)?.size ?? 0) > 0) continue;
      const last = this.lastSeen.get(id) ?? this.startedAt;
      if (now - last < this.staleMs) continue;
      this.opts.db.prepare("UPDATE prompts SET hook_released_reason = 'hook_lost' WHERE id = ?").run(id);
      if (this.opts.broker.closeOutside(id, 'answer_in_vscode')) out.push(id);
      this.lastSeen.delete(id);
    }
    if (out.length) this.opts.log?.('outside prompts lost their hook', { promptIds: out });
    return out;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (err) {
        this.opts.log?.('hook sweep failed', { error: String(err) });
      }
    }, this.opts.sweepMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const [id] of this.waiters) this.wake(id, { status: 'open' });
  }

  // -------------------------------------------------------------------------
  // Install (spec 6.7, item 14)

  containerUrl(override?: string): string {
    const url = override ?? this.opts.containerUrl ?? `http://host.docker.internal:${this.opts.port}`;
    if (!URL_FORM.test(url)) throw new InstallError(400, 'The URL must look like http://host:port');
    return url;
  }

  hostUrl(): string {
    return `http://127.0.0.1:${this.opts.port}`;
  }

  private hookSource(): string {
    return readHookSource(this.opts.hookSourceFile ?? hookSourcePath());
  }

  private containerPlan(action: 'install' | 'uninstall', url?: string): InstallPlan {
    if (!this.opts.configDir) throw new InstallError(503, 'No Claude settings folder is set for the dev container install');
    const config: HookFileConfig = { url: this.containerUrl(url), secret: this.secret(), location: 'container', instance: this.opts.instance };
    return planContainer({ action, configDir: this.opts.configDir, hookSource: this.hookSource(), config });
  }

  /** The preview. It writes nothing. */
  previewContainer(action: 'install' | 'uninstall', url?: string): { action: string; target: string; url: string | null; token: string; changes: FileChange[]; notes: string[] } {
    const plan = this.containerPlan(action, url);
    const notes: string[] = [];
    if (action === 'install' && this.opts.instance !== 'daily') {
      notes.push(
        'This install points the hook at the development instance. Containers reach port 4318 only through a shared Docker network or a port published on the host (spike 2). Install from the daily instance to point the hook back at port 4317.',
      );
    }
    return { action, target: plan.target, url: action === 'install' ? this.containerUrl(url) : null, token: plan.token, changes: plan.changes, notes };
  }

  /** Writes the plan when the token matches the preview that Dave confirmed. */
  applyContainer(action: 'install' | 'uninstall', token: string, url?: string): { changes: FileChange[] } {
    const plan = this.containerPlan(action, url);
    if (plan.token !== token) {
      throw new InstallError(409, 'The files changed since the preview. Open the preview again and confirm the new change.');
    }
    const changes = applyPlan(plan);
    this.opts.log?.(`hook ${action} applied`, { target: plan.target });
    return { changes };
  }

  containerStatus(): Record<string, unknown> {
    const dir = this.opts.configDir;
    if (!dir) return { available: false };
    const p = containerPaths(dir);
    const read = (f: string) => {
      try {
        return readFileSync(f, 'utf8');
      } catch {
        return null;
      }
    };
    const settings = read(p.settings);
    const hook = read(p.hook);
    const configRaw = read(p.config);
    type Stored = { url?: unknown; secret?: unknown; location?: unknown; instance?: unknown };
    let config: Stored | null;
    try {
      config = configRaw ? (JSON.parse(configRaw) as Stored) : null;
    } catch {
      config = null;
    }
    const commands = installedCommands(settings);
    return {
      available: true,
      target: dir,
      settingsEntry: commands.includes(containerCommand()) ? 'current' : commands.length ? 'different' : 'missing',
      hookFile: hook === null ? 'missing' : hook === this.hookSource() ? 'current' : 'outdated',
      configFile:
        config === null
          ? 'missing'
          : {
              url: typeof config.url === 'string' ? config.url : null,
              instance: typeof config.instance === 'string' ? config.instance : null,
              thisInstance: typeof config.secret === 'string' && this.verify(config.secret),
            },
      configFileName: HOOK_CONFIG_FILE,
    };
  }

  hostInstructions(): HostInstructions & { url: string } {
    const config: HookFileConfig = { url: this.hostUrl(), secret: this.secret(), location: 'host', instance: this.opts.instance };
    return {
      url: this.hostUrl(),
      ...hostInstructions({
        hostUserProfile: this.opts.hostUserProfile,
        hookSource: this.hookSource(),
        config,
        readableSettingsPath: this.opts.hostSettingsPath ?? null,
      }),
    };
  }

  /** The host check: the settings file when ACC can read it, and the last test request (spec 6.7, item 14.2). */
  hostCheck(): { settings: HostInstructions['readable']; lastPing: HookSeen | null; lastRequest: HookSeen | null } {
    return {
      settings: this.hostInstructions().readable,
      lastPing: this.seen('ping.host'),
      lastRequest: this.seen('request.host'),
    };
  }

  status(): Record<string, unknown> {
    return {
      instance: this.opts.instance,
      port: this.opts.port,
      containerUrl: this.containerUrl(),
      hostUrl: this.hostUrl(),
      container: { ...this.containerStatus(), lastPing: this.seen('ping.container'), lastRequest: this.seen('request.container') },
      host: { lastPing: this.seen('ping.host'), lastRequest: this.seen('request.host') },
    };
  }

  // -------------------------------------------------------------------------

  private record(key: string, value: HookSeen): void {
    this.opts.db
      .prepare('INSERT INTO hook_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, JSON.stringify(value), value.at);
  }

  private seen(key: string): HookSeen | null {
    const row = this.opts.db.prepare('SELECT value FROM hook_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as HookSeen) : null;
  }

  private row(id: number): HookRow | null {
    const r = this.opts.db
      .prepare("SELECT id, source, kind, status, hook_decision_json FROM prompts WHERE id = ? AND source = 'outside'")
      .get(id) as HookRow | undefined;
    return r ?? null;
  }
}
