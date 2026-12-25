// The auth monitor (spec section 6.8, items 2 to 5, and section 6.10, item 6).
//
// Every 15 minutes, and before the first conversation in a runtime, the
// monitor runs these checks inside each running runtime:
//   1. gcloud auth application-default print-access-token
//   2. gh auth status, unless no project of the runtime has a GitHub account.
//   3. sf org display, for each org that a project's .sf/config.json names.
//      This runs only where the sf CLI exists.
//   4. git ls-remote origin, in each Bitbucket project.
//
// A failure raises a sign-in alert that names the runtime and the fixing
// command. Runtimes that share a login volume share one alert. A change from
// failing to passing resolves the alert. For the Google check, it also
// records the time of the last successful sign-in.
//
// A passing Google check also reads when the ADC credentials file was last
// written. "gcloud auth login --update-adc" rewrites that file, so its time is
// the sign-in time. This catches a sign-in that Dave makes while the old one
// still works, which no failing-to-passing change would show.
//
// A command that is missing from the runtime (exit code 127) skips the check.
// A command that can't run at all, such as in a stopped container, records an
// error and raises no alert. The runtime manager reports those failures.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AuthCheckName } from '../../shared/alerts.js';
import type { AlertService } from '../alerts/alert-service.js';
import { systemClock, type Clock } from '../alerts/clock.js';
import { GOOGLE_FIX_COMMAND } from './reminders.js';
import {
  noExec,
  noRuntimes,
  type ExecResult,
  type MonitoredRuntime,
  type RuntimeExec,
  type RuntimeSource,
} from './runtime-exec.js';

export type CheckStatus = 'pass' | 'fail' | 'absent' | 'error';

export interface CheckOutcome {
  runtimeId: string;
  check: AuthCheckName;
  /** The org alias for sf, or the project ID for bitbucket. Null otherwise. */
  target: string | null;
  projectId: number | null;
  /** The dedupe key of the alert that this check raises or resolves. */
  key: string;
  status: CheckStatus;
  /** The command's error output, trimmed, or the reason for an error. */
  detail: string;
  fixCommand: string | null;
  at: string;
  /** For a passing gcloud check: when the ADC credentials file was last written. */
  credentialsWrittenAt?: string;
}

export interface MonitorStatus {
  running: boolean;
  lastRunAt: string | null;
  outcomes: CheckOutcome[];
}

/** What the monitor needs to know about a project. ProjectsStore provides it. */
export interface ProjectInfo {
  /** The project's folder inside the app container, for reading .sf/config.json. */
  containerPath: string;
  gitRemote: string | null;
  /** Whether the project's version-control account is a GitHub account. Undefined runs the check. */
  usesGitHub?: boolean;
}

export interface AuthMonitorDeps {
  alerts: AlertService;
  exec?: RuntimeExec;
  runtimes?: RuntimeSource;
  project?: (projectId: number) => ProjectInfo | null;
  /** Called with a newer Google sign-in time (spec section 6.8, item 5). */
  onGoogleSignIn?: (at: Date) => void;
  /** The recorded Google sign-in time, so the monitor reports only newer ones. */
  lastGoogleSignIn?: () => Date | null;
  clock?: Clock;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** How long one command may run. */
  timeoutMs?: number;
}

export const GCLOUD_ARGV = ['gcloud', 'auth', 'application-default', 'print-access-token'];
export const GH_ARGV = ['gh', 'auth', 'status'];
/** Prints the ADC file's modification time in seconds since 1970. */
export const ADC_MTIME_ARGV = [
  'sh',
  '-c',
  'stat -c %Y "${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}/application_default_credentials.json"',
];
export const GH_FIX_COMMAND = 'gh auth login';
/** The key for a Google sign-in alert whose runtime is unknown. Any passing Google check resolves it. */
export const UNKNOWN_GCLOUD_KEY = 'signin:gcloud:unknown';

function shareKey(runtime: MonitoredRuntime, volume: string | undefined): string {
  return volume ? `volume:${volume}` : `runtime:${runtime.id}`;
}

export function gcloudKey(runtime: MonitoredRuntime): string {
  return `signin:gcloud:${shareKey(runtime, runtime.volumes?.gcloud)}`;
}

export function isBitbucketRemote(remote: string | null | undefined): boolean {
  return !!remote && /bitbucket/i.test(remote);
}

/** The org aliases that a project's .sf/config.json names (spec section 6.8, item 2). */
export function readSfOrgs(projectFolder: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(path.join(projectFolder, '.sf', 'config.json'), 'utf8');
  } catch {
    return [];
  }
  try {
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    const orgs = ['target-org', 'target-dev-hub']
      .map((k) => cfg[k])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim());
    return [...new Set(orgs)];
  } catch {
    return [];
  }
}

function tail(text: string, max = 400): string {
  const t = text.trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
}

/** True when the command itself is missing from the runtime. */
export function isMissingCommand(r: ExecResult): boolean {
  if (r.exitCode === 127) return true;
  return r.exitCode === 126 && /not found|no such file/i.test(r.stderr + r.stdout);
}

/** sf can exit 0 for an org whose token no longer works, so the JSON status counts too. */
function sfFailed(r: ExecResult): boolean {
  if (r.exitCode !== 0) return true;
  try {
    const json = JSON.parse(r.stdout) as { result?: { connectedStatus?: unknown } };
    const status = json.result?.connectedStatus;
    return typeof status === 'string' && /error|expired|invalid|refresh/i.test(status);
  } catch {
    return false;
  }
}

export class AuthMonitor {
  private exec: RuntimeExec;
  private runtimes: RuntimeSource;
  private readonly clock: Clock;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly outcomes = new Map<string, CheckOutcome>();
  private readonly keyState = new Map<string, CheckStatus>();
  private readonly known = new Map<string, MonitoredRuntime>();
  private readonly checkedRuntimes = new Set<string>();
  private inFlight: Promise<CheckOutcome[]> | null = null;
  private lastRunAt: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: AuthMonitorDeps) {
    this.exec = deps.exec ?? noExec;
    this.runtimes = deps.runtimes ?? noRuntimes;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => {});
  }

  /** Connects the runtime manager (milestone M2) after construction. */
  attach(access: { exec?: RuntimeExec; runtimes?: RuntimeSource }): void {
    if (access.exec) this.exec = access.exec;
    if (access.runtimes) this.runtimes = access.runtimes;
  }

  /** The dedupe key of the Google sign-in alert for a runtime (spec section 6.8, item 4). */
  gcloudKeyFor(runtimeId: string | null | undefined): string {
    if (!runtimeId) return UNKNOWN_GCLOUD_KEY;
    const rt = this.known.get(runtimeId);
    return rt ? gcloudKey(rt) : `signin:gcloud:runtime:${runtimeId}`;
  }

  /** A runtime that the monitor has seen, by ID. */
  knownRuntime(runtimeId: string): MonitoredRuntime | null {
    return this.known.get(runtimeId) ?? null;
  }

  /** Runs every check in every running runtime. Calls that overlap share one run. */
  runAll(): Promise<CheckOutcome[]> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const list = await this.runtimes.list();
        for (const rt of list) this.known.set(rt.id, rt);
        const results = (await Promise.all(list.map((rt) => this.runChecks(rt)))).flat();
        this.apply(results);
        this.lastRunAt = this.clock.now().toISOString();
        return results;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  /** Runs every check in one runtime now. */
  async checkRuntime(runtime: MonitoredRuntime): Promise<CheckOutcome[]> {
    this.known.set(runtime.id, runtime);
    const results = await this.runChecks(runtime);
    this.apply(results);
    this.checkedRuntimes.add(runtime.id);
    return results;
  }

  /**
   * Runs the checks before the first conversation in a runtime (spec section
   * 6.8, item 2). Later calls for the same runtime return the last results
   * without running the checks again, until forgetRuntime() is called.
   */
  async beforeFirstConversation(runtime: MonitoredRuntime): Promise<CheckOutcome[]> {
    if (this.checkedRuntimes.has(runtime.id)) {
      return [...this.outcomes.values()].filter((o) => o.runtimeId === runtime.id);
    }
    return this.checkRuntime(runtime);
  }

  /** Forgets that a runtime was checked, for example after it restarts. */
  forgetRuntime(runtimeId: string): void {
    this.checkedRuntimes.delete(runtimeId);
  }

  status(): MonitorStatus {
    return { running: this.inFlight !== null, lastRunAt: this.lastRunAt, outcomes: [...this.outcomes.values()] };
  }

  /** Runs now and then every `intervalMinutes()` minutes. */
  start(intervalMinutes: () => number): void {
    if (this.timer) return;
    const loop = () => {
      this.runAll()
        .catch((err: unknown) => this.log('auth monitor run failed', { error: String(err) }))
        .finally(() => {
          if (this.timer === null) return;
          this.timer = setTimeout(loop, Math.max(1, intervalMinutes()) * 60_000);
          this.timer.unref?.();
        });
    };
    this.timer = setTimeout(loop, 0);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async run(
    runtime: MonitoredRuntime,
    argv: string[],
    cwd?: string,
    env?: Record<string, string>,
  ): Promise<{ result?: ExecResult; error?: string }> {
    try {
      const result = await this.exec.exec(runtime, argv, { cwd, env, timeoutMs: this.deps.timeoutMs ?? 60_000 });
      return { result };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private outcome(
    runtime: MonitoredRuntime,
    check: AuthCheckName,
    key: string,
    fixCommand: string | null,
    ran: { result?: ExecResult; error?: string },
    failed: (r: ExecResult) => boolean,
    extra: { target?: string | null; projectId?: number | null } = {},
  ): CheckOutcome {
    let status: CheckStatus;
    let detail: string;
    if (ran.error !== undefined || !ran.result) {
      status = 'error';
      detail = ran.error ?? 'The command did not run';
    } else if (isMissingCommand(ran.result)) {
      status = 'absent';
      detail = 'The command is not installed in this runtime';
    } else if (failed(ran.result)) {
      status = 'fail';
      detail = tail(ran.result.stderr || ran.result.stdout);
    } else {
      status = 'pass';
      detail = '';
    }
    return {
      runtimeId: runtime.id,
      check,
      target: extra.target ?? null,
      projectId: extra.projectId ?? null,
      key,
      status,
      detail,
      fixCommand,
      at: this.clock.now().toISOString(),
    };
  }

  /** Runs the checks for one runtime and returns their outcomes. Raises nothing. */
  private async runChecks(rt: MonitoredRuntime): Promise<CheckOutcome[]> {
    const out: CheckOutcome[] = [];
    const cwd = rt.projects[0]?.cwd;
    const nonZero = (r: ExecResult) => r.exitCode !== 0;

    // 1. Google sign-in (spec section 6.8, item 2).
    const google = this.outcome(rt, 'gcloud', gcloudKey(rt), GOOGLE_FIX_COMMAND, await this.run(rt, GCLOUD_ARGV, cwd), nonZero);
    if (google.status === 'pass') {
      const stat = await this.run(rt, ADC_MTIME_ARGV, cwd);
      const seconds = stat.result?.exitCode === 0 ? Number(stat.result.stdout.trim()) : NaN;
      if (Number.isFinite(seconds) && seconds > 0) google.credentialsWrittenAt = new Date(seconds * 1000).toISOString();
    }
    out.push(google);

    // 2. GitHub sign-in.
    // A runtime whose projects use no GitHub account needs no GitHub login, so
    // a missing login is no fault there (Phase 8 spec section 5.4, item 3).
    const infos = rt.projects.map((p) => this.deps.project?.(p.projectId));
    if (infos.length > 0 && infos.every((i) => i?.usesGitHub === false)) {
      this.deps.alerts.resolveByKey(`signin:gh:runtime:${rt.id}`);
      this.outcomes.delete(`${rt.id}|gh|`);
    } else {
      out.push(
        this.outcome(rt, 'gh', `signin:gh:${shareKey(rt, rt.volumes?.gh)}`, GH_FIX_COMMAND, await this.run(rt, GH_ARGV, cwd), nonZero),
      );
    }

    // 3. Salesforce orgs named by each project's .sf/config.json.
    let sfMissing = false;
    for (const p of rt.projects) {
      if (sfMissing) break;
      const info = this.deps.project?.(p.projectId);
      if (!info) continue;
      for (const alias of readSfOrgs(info.containerPath)) {
        const ran = await this.run(rt, ['sf', 'org', 'display', '--target-org', alias, '--json'], p.cwd);
        const o = this.outcome(
          rt,
          'sf',
          `signin:sf:${shareKey(rt, rt.volumes?.sf)}:${alias}`,
          `sf org login web --alias ${alias}`,
          ran,
          sfFailed,
          { target: alias, projectId: p.projectId },
        );
        out.push(o);
        if (o.status === 'absent') {
          sfMissing = true;
          break;
        }
      }
    }

    // 4. Bitbucket access (spec section 6.10, item 6).
    for (const p of rt.projects) {
      const info = this.deps.project?.(p.projectId);
      if (!info || !isBitbucketRemote(info.gitRemote)) continue;
      const ran = await this.run(rt, ['git', 'ls-remote', 'origin'], p.cwd, { GIT_TERMINAL_PROMPT: '0' });
      out.push(
        this.outcome(rt, 'bitbucket', `signin:bitbucket:${shareKey(rt, rt.volumes?.bitbucket)}`, null, ran, nonZero, {
          target: String(p.projectId),
          projectId: p.projectId,
        }),
      );
    }

    return out;
  }

  /** Raises or resolves alerts from a set of outcomes. */
  private apply(results: CheckOutcome[]): void {
    for (const o of results) this.outcomes.set(`${o.runtimeId}|${o.check}|${o.target ?? ''}`, o);

    const byKey = new Map<string, CheckOutcome[]>();
    for (const o of results) {
      const list = byKey.get(o.key) ?? [];
      list.push(o);
      byKey.set(o.key, list);
    }

    for (const [key, group] of byKey) {
      const fails = group.filter((o) => o.status === 'fail');
      const passes = group.filter((o) => o.status === 'pass');
      if (fails.length > 0) {
        this.raiseFailure(key, fails);
        this.keyState.set(key, 'fail');
        continue;
      }
      if (passes.length === 0) continue;
      const open = this.deps.alerts.findOpen(key);
      const wasFailing = open !== null || this.keyState.get(key) === 'fail';
      if (open) this.deps.alerts.resolve(open.id);
      this.keyState.set(key, 'pass');
      if (group[0]!.check === 'gcloud') {
        this.deps.alerts.resolveByKey(UNKNOWN_GCLOUD_KEY);
        this.noteGoogleSignIn(passes, wasFailing);
      }
    }
  }

  /**
   * Reports a newer Google sign-in time. The ADC file's time wins when it is
   * known. Otherwise a change from failing to passing counts as a sign-in now.
   */
  private noteGoogleSignIn(passes: CheckOutcome[], wasFailing: boolean): void {
    const now = this.clock.now();
    const written = passes
      .map((o) => (o.credentialsWrittenAt ? Date.parse(o.credentialsWrittenAt) : NaN))
      .filter((t) => Number.isFinite(t) && t <= now.getTime() + 60_000);
    let at: Date | null = written.length ? new Date(Math.min(Math.max(...written), now.getTime())) : null;
    if (!at && wasFailing) at = now;
    if (!at) return;
    const last = this.deps.lastGoogleSignIn?.() ?? null;
    if (last && at.getTime() <= last.getTime()) return;
    this.deps.onGoogleSignIn?.(at);
  }

  private label(runtimeId: string): string {
    return this.known.get(runtimeId)?.label ?? runtimeId;
  }

  private raiseFailure(key: string, fails: CheckOutcome[]): void {
    const first = fails[0]!;
    const runtimes = [...new Set(fails.map((o) => o.runtimeId))];
    const names = runtimes.map((id) => this.label(id)).join(', ');
    const rt = this.known.get(first.runtimeId);
    const detail = first.detail ? ` The command said: ${first.detail}` : '';
    let title: string;
    let body: string;
    switch (first.check) {
      case 'gcloud': {
        const volume = rt?.volumes?.gcloud;
        title = 'Sign in to Google Cloud';
        body =
          `The Google sign-in check failed in ${names}. Run the fix command in a terminal for ${this.label(first.runtimeId)}.` +
          (volume ? ` One sign-in fixes every runtime that shares the ${volume} volume.` : '') +
          detail;
        break;
      }
      case 'gh':
        title = 'Sign in to GitHub';
        body = `The GitHub sign-in check failed in ${names}. Run the fix command in a terminal for ${this.label(first.runtimeId)}.${detail}`;
        break;
      case 'sf':
        title = `Sign in to Salesforce org ${first.target}`;
        body = `The Salesforce check for org ${first.target} failed in ${names}. Run the fix command in a terminal for ${this.label(first.runtimeId)}.${detail}`;
        break;
      case 'bitbucket':
        title = 'Bitbucket access failed';
        body =
          `The command git ls-remote origin failed in ${names}. ` +
          "For an ACC container, paste a new API token into the project's Bitbucket account on the Settings page and fill its login. " +
          `For a repo dev container, fix the Bitbucket credentials inside that container.${detail}`;
        break;
    }
    this.deps.alerts.raise({
      kind: 'signin',
      title,
      body,
      fixCommand: first.fixCommand,
      runtimeId: first.runtimeId,
      projectId: first.projectId,
      dedupeKey: key,
      meta: { runtimes, check: first.check, error: first.detail || undefined },
    });
  }
}
