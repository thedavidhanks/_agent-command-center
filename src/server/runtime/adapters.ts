// Adapters that let the runtime manager serve the interfaces of other
// milestones (spec sections 6.8, 6.10, 6.13, and 6.20).
//
//   1. RuntimeSource and RuntimeExec for the auth monitor (M4).
//   2. RuntimeGitProbe and CommandExecutor for the task service (M5).
//   3. connectRuntimeEvents starts a task's container when the task is
//      created (spec section 12, item 39), and runs the sign-in checks when
//      a container becomes ready (spec section 6.8, item 2).
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import '../../shared/tasks.js';
import type { Project } from '../../shared/types.js';
import { displayNameOf, type VcAccount } from '../accounts/store.js';
import type { AuthModule } from '../auth/index.js';
import type { ExecOptions, ExecResult, MonitoredRuntime, RuntimeExec, RuntimeSource } from '../auth/runtime-exec.js';
import { UnavailableError } from '../git/errors.js';
import type { CommandExecutor, CommandExecutorOptions as TaskCommandExecutorOptions, CommandResult as TaskCommandResult } from '../tasks/issues.js';
import type { RuntimeGitProbe } from '../tasks/runtime-git.js';
import { TARGETS, VSCODE_HOME } from './constants.js';
import type { ContainerInfo, MountInfo } from './docker.js';
import type { RuntimeManager } from './manager.js';
import type { RuntimeRecord } from './store.js';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/** The named volume mounted at `target`, if any. */
function volumeAt(mounts: MountInfo[], target: string): string | undefined {
  const t = path.posix.normalize(target).replace(/\/+$/, '');
  const m = mounts.find((x) => x.type === 'volume' && path.posix.normalize(x.destination).replace(/\/+$/, '') === t);
  return m?.name ?? undefined;
}

/** The shared login volumes that a container mounts, so runtimes that share one share one alert (spec 6.8, item 4). */
export function loginVolumes(info: ContainerInfo, home: string): MonitoredRuntime['volumes'] {
  const rel = (p: string) => path.posix.join(home, path.posix.relative(VSCODE_HOME, p));
  const out: NonNullable<MonitoredRuntime['volumes']> = {};
  const gcloud = volumeAt(info.mounts, info.env.CLOUDSDK_CONFIG || rel(TARGETS.gcloud));
  const gh = volumeAt(info.mounts, info.env.GH_CONFIG_DIR || rel(TARGETS.gh));
  const sf = volumeAt(info.mounts, rel(TARGETS.sf));
  const bitbucket = volumeAt(info.mounts, rel(TARGETS.bitbucket));
  if (gcloud) out.gcloud = gcloud;
  if (gh) out.gh = gh;
  if (sf) out.sf = sf;
  if (bitbucket) out.bitbucket = bitbucket;
  return out;
}

/** Thrown when a command could not run at all, such as a missing container. */
class ExecUnavailable extends Error {}

/**
 * Serves the auth monitor (milestone M4). It lists the running containers
 * that ACC knows and runs the monitor's checks in them as the remote user.
 */
export class RuntimeMonitorAdapter implements RuntimeSource, RuntimeExec {
  constructor(private readonly runtime: RuntimeManager) {}

  async list(): Promise<MonitoredRuntime[]> {
    const records = this.runtime.store.list().filter((r) => r.state === 'running' && r.containerId);
    if (records.length === 0) return [];
    const infos = await this.runtime.docker.inspectMany([...new Set(records.map((r) => r.containerId!))]);
    const out: MonitoredRuntime[] = [];
    for (const info of infos) {
      if (!info.running) continue;
      const recs = records.filter((r) => r.containerId === info.id);
      out.push(this.toMonitored(info, recs));
    }
    return out;
  }

  /** The monitored form of one project's running container, or null when it does not run. */
  async forProject(projectId: number): Promise<MonitoredRuntime | null> {
    const rec = this.runtime.store.get(projectId);
    if (!rec?.containerId || rec.state !== 'running') return null;
    const info = await this.runtime.docker.inspect(rec.containerId);
    if (!info?.running) return null;
    const recs = this.runtime.store.list().filter((r) => r.containerId === info.id && r.state === 'running');
    return this.toMonitored(info, recs);
  }

  private toMonitored(info: ContainerInfo, recs: RuntimeRecord[]): MonitoredRuntime {
    const home = recs[0]?.remoteHome ?? VSCODE_HOME;
    return {
      id: info.name,
      label: info.name,
      projects: recs.map((r) => ({ projectId: r.projectId, cwd: r.projectFolder ?? r.workspaceFolder ?? '/' })),
      volumes: loginVolumes(info, home),
    };
  }

  async exec(runtime: MonitoredRuntime, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const rec = this.runtime.store.list().find((r) => r.containerName === runtime.id && r.containerId);
    const r = await this.runtime.docker.exec(rec?.containerId ?? runtime.id, argv, {
      user: rec?.remoteUser ?? undefined,
      workdir: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
    if (r.timedOut) throw new ExecUnavailable(`The command timed out in ${runtime.id}.`);
    if (r.code !== 0 && /No such container|is not running|command not found: docker|docker: command not found/i.test(r.stderr)) {
      throw new ExecUnavailable(r.stderr.trim().split('\n')[0] ?? `docker exec failed in ${runtime.id}`);
    }
    return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
  }
}

/**
 * Wraps a gh command so it runs as one GitHub account. The token never leaves
 * the container: the shell reads it with `gh auth token --user` and hands it
 * to the command as GH_TOKEN (spec section 6.10, item 3).
 */
export const GH_AS_ACCOUNT_SCRIPT =
  'tok=$(gh auth token --hostname github.com --user "$1" 2>/dev/null) || { echo "gh has no login for $1 in this container." >&2; exit 4; }; shift; GH_TOKEN="$tok" exec "$@"';

export function ghAsAccount(account: VcAccount | null, argv: string[], problem: string | null = null): string[] {
  if (account?.kind !== 'github') {
    if (problem) throw new UnavailableError(problem);
    const why = account ? `The account "${displayNameOf(account)}" is not a GitHub account` : 'This project has no version control account';
    throw new UnavailableError(`${why}, so ACC does not run gh for it. A project with a GitHub remote can get a GitHub account on its settings page.`);
  }
  return ['sh', '-c', GH_AS_ACCOUNT_SCRIPT, 'acc-gh', account.identifier, ...argv];
}

/**
 * Serves the task service (milestone M5). Commands run in the project's own
 * container, and gh runs as the project's account (spec 6.13, item 1.3).
 */
export class RuntimeTaskAdapter implements RuntimeGitProbe, CommandExecutor {
  constructor(
    private readonly runtime: RuntimeManager,
    private readonly opts: { gitProbeTimeoutMs?: number; commandTimeoutMs?: number } = {},
  ) {}

  /**
   * The runtime's git version. A stored version from the chosen container
   * answers at once. Otherwise ACC starts the container and waits a short
   * while. An unknown version makes the task service pick absolute paths.
   */
  async gitVersion(project: Project): Promise<string | null> {
    const rec = this.runtime.store.get(project.id);
    if (rec?.gitVersion && rec.kind === this.runtime.choiceFor(project)) return `git version ${rec.gitVersion}`;
    const started = this.runtime.ensureRunning(project.id);
    started.catch(() => {
      // The manager stores and publishes the failure.
    });
    const timeout = new Promise<null>((resolve) => {
      const t = setTimeout(() => resolve(null), this.opts.gitProbeTimeoutMs ?? 20_000);
      t.unref();
    });
    try {
      const handle = await Promise.race([started, timeout]);
      return handle?.gitVersion ? `git version ${handle.gitVersion}` : null;
    } catch {
      return null;
    }
  }

  async run(project: Project, argv: string[], opts: TaskCommandExecutorOptions = {}): Promise<TaskCommandResult> {
    const command = () => {
      const { account, problem } = this.runtime.currentAccount(project.id);
      return argv[0] === 'gh' ? ghAsAccount(account, argv, problem) : argv;
    };
    // A project without a GitHub account needs no container to learn that.
    command();
    let handle;
    try {
      handle = await this.runtime.ensureRunning(project.id);
    } catch (err) {
      throw new UnavailableError(`The project's container is not ready: ${(err as Error).message}`);
    }
    const r = await this.runtime.exec(handle, command(), {
      cwd: opts.cwd,
      env: opts.env,
      input: opts.input,
      timeoutMs: opts.timeoutMs ?? this.opts.commandTimeoutMs ?? 120_000,
    });
    if (r.timedOut) throw new UnavailableError(`${argv[0]} timed out in the project's container.`);
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.code };
  }
}

/**
 * Subscribes the runtime manager to other modules' events. Returns a function
 * that unsubscribes.
 *   1. task.created starts the task's container in the background (spec 12, item 39).
 *   2. runtime.ready runs the sign-in checks in the new container (spec 6.8, item 2).
 */
export function connectRuntimeEvents(deps: {
  bus: EventBus;
  runtime: RuntimeManager;
  monitor: RuntimeMonitorAdapter;
  auth?: AuthModule;
  startOnTaskCreated: boolean;
  log?: Log;
}): () => void {
  const log = deps.log ?? (() => {});
  return deps.bus.subscribe((event) => {
    if (event.type === 'task.created' && deps.startOnTaskCreated) {
      const { projectId, taskId } = event.data;
      deps.runtime.ensureRunning(projectId).catch((err: unknown) => log('could not start the container for a new task', { projectId, taskId, error: String(err) }));
    } else if (event.type === 'runtime.ready' && deps.auth && event.data.projectId != null) {
      const projectId = event.data.projectId;
      void deps.monitor
        .forProject(projectId)
        .then((rt) => (rt ? deps.auth!.monitor.beforeFirstConversation(rt) : null))
        .catch((err: unknown) => log('sign-in checks failed for a new container', { projectId, error: String(err) }));
    }
  });
}

