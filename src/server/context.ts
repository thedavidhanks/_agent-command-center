// Wires the server's services together. main.ts and the tests both use this,
// so a later module adds its service here once.
import { EventBus } from '../shared/events.js';
import { AlertService } from './alerts/alert-service.js';
import { systemClock, type Clock } from './alerts/clock.js';
import { connectAlertEvents } from './alerts/wiring.js';
import { createAuthModule, type AuthModule } from './auth/index.js';
import type { RuntimeExec, RuntimeSource } from './auth/runtime-exec.js';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/index.js';
import { UnconfiguredDescriber, VertexDescriber, type ProjectDescriber } from './indexing/describer.js';
import { Indexer } from './indexing/indexer.js';
import { PathTranslator } from './paths.js';
import { ProjectsStore } from './projects-store.js';
import { createRuntimeManager, type CommandRunner, type RuntimeManager } from './runtime/index.js';
import type { RuntimeManagerOptions } from './runtime/manager.js';
import { RuntimeMonitorAdapter, RuntimeTaskAdapter, connectRuntimeEvents } from './runtime/adapters.js';
import { disabledDockerRunner } from './runtime/command.js';
import { Settings } from './settings.js';
import { ExecGitRunner, type GitRunner } from './git/exec.js';
import { GitService } from './git/service.js';
import { GhIssueSource, type CommandExecutor } from './tasks/issues.js';
import type { RuntimeGitProbe } from './tasks/runtime-git.js';
import { TaskService } from './tasks/service.js';
import { TaskStore } from './tasks/store.js';

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  store: ProjectsStore;
  translator: PathTranslator;
  indexer: Indexer;
  runtime: RuntimeManager;
  /** The runtime manager as the auth monitor sees it. M3 can call auth.monitor.beforeFirstConversation(await runtimeMonitor.forProject(id)). */
  runtimeMonitor: RuntimeMonitorAdapter;
  git: GitService;
  tasks: TaskService;
  /** The "needs you" list (milestone M4). */
  alerts: AlertService;
  /** Sign-in settings, the auth monitor, and reminders (milestone M4). */
  auth: AuthModule;
  clock: Clock;
  close(): void;
}

export interface ContextOptions {
  /** Replaces the Vertex describer, for tests. */
  describer?: ProjectDescriber;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Replaces the Docker CLI runner, for tests (milestone M2). */
  dockerRunner?: CommandRunner;
  /** Overrides runtime manager options, for tests (milestone M2). */
  runtime?: Partial<RuntimeManagerOptions>;
  /** Replaces the git runner, for tests that need an isolated git config. */
  gitRunner?: GitRunner;
  /** Reports each runtime's git version. M2's runtime manager provides it (spec 6.13, item 8b). */
  runtimeGit?: RuntimeGitProbe;
  /** Runs gh in a project's runtime. M2's runtime manager provides it (spec 6.13, item 1.3). */
  commandExecutor?: CommandExecutor;
  /** Replaces the system clock, for tests (milestone M4). */
  clock?: Clock;
  /** Runs commands in runtimes. Milestone M2 provides the real one. */
  runtimeExec?: RuntimeExec;
  /** Lists running runtimes. Milestone M2 provides the real one. */
  runtimeSource?: RuntimeSource;
}

export function createContext(config: Config, opts: ContextOptions = {}): AppContext {
  const db = openDatabase(config.dbPath);
  const settings = new Settings(db);
  const store = new ProjectsStore(db);
  const bus = new EventBus();
  const translator = new PathTranslator(config.workspaceDir, config.hostWorkspaceDir);

  const describer =
    opts.describer ??
    (config.vertexProjectId
      ? new VertexDescriber({
          projectId: config.vertexProjectId,
          region: config.vertexRegion,
          model: () => settings.get('models.haiku'),
        })
      : new UnconfiguredDescriber());

  const indexer = new Indexer({
    db,
    store,
    settings,
    describer,
    translator,
    bus,
    workspaceDir: config.workspaceDir,
    accRepoDir: config.accRepoDir,
    hostClaudeProjectsDir: config.hostClaudeProjectsDir,
    log: opts.log,
  });

  // Tests never reach the real Docker daemon unless they inject a runner or
  // opt in with ACC_DOCKER_TESTS=1 (milestone M2).
  const dockerEnabled = opts.dockerRunner !== undefined || !process.env.VITEST || process.env.ACC_DOCKER_TESTS === '1';
  const runtime = createRuntimeManager({
    config,
    db,
    projects: store,
    bus,
    settings,
    runner: opts.dockerRunner ?? (dockerEnabled ? undefined : disabledDockerRunner),
    overrides: opts.runtime,
    log: opts.log,
  });
  const runtimeMonitor = new RuntimeMonitorAdapter(runtime);
  const runtimeTasks = new RuntimeTaskAdapter(runtime);

  const git = new GitService(opts.gitRunner ?? new ExecGitRunner());
  const tasks = new TaskService({
    store,
    tasks: new TaskStore(db),
    git,
    bus,
    runtimeGit: opts.runtimeGit ?? runtimeTasks,
    issues: new GhIssueSource(opts.commandExecutor ?? runtimeTasks),
  });
  const clock = opts.clock ?? systemClock;
  const alerts = new AlertService({ db, bus, clock, log: opts.log });
  const auth = createAuthModule({
    db,
    bus,
    alerts,
    store,
    clock,
    exec: opts.runtimeExec ?? runtimeMonitor,
    runtimes: opts.runtimeSource ?? runtimeMonitor,
    log: opts.log,
  });
  const disconnectAlerts = connectAlertEvents({
    bus,
    alerts,
    store,
    gcloudKeyFor: (id) => auth.monitor.gcloudKeyFor(id),
    onSigninNeeded: (id) => auth.checkRuntimeSoon(id),
    onRuntimeReady: (id) => auth.monitor.forgetRuntime(id),
    log: opts.log,
  });
  // Subscribed after the alert wiring, so runtime.ready first re-arms the
  // sign-in checks and then runs them (spec sections 6.8 and 12, item 39).
  const disconnectRuntime = connectRuntimeEvents({
    bus,
    runtime,
    monitor: runtimeMonitor,
    auth,
    startOnTaskCreated: dockerEnabled,
    log: opts.log,
  });

  return {
    config,
    db,
    bus,
    settings,
    store,
    translator,
    indexer,
    runtime,
    runtimeMonitor,
    git,
    tasks,
    alerts,
    auth,
    clock,
    close() {
      indexer.stop();
      runtime.stopTimers();
      disconnectRuntime();
      auth.stop();
      disconnectAlerts();
      db.close();
    },
  };
}
