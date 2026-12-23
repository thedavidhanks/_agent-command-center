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
import { PromptBroker } from './prompts/broker.js';
import { SessionManager, type SessionManagerOptions } from './sessions/manager.js';
import { adaptRuntimeManager } from './sessions/runtime-port.js';
import { CliDockerClient } from './sessions/docker.js';
import { HistoryService, type HistoryServiceOptions } from './history/service.js';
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
  /** The runtime manager as the auth monitor sees it. */
  runtimeMonitor: RuntimeMonitorAdapter;
  /** Open permission prompts and rules (milestone M3). */
  broker: PromptBroker;
  /** Agent conversations (milestone M3). */
  sessions: SessionManager;
  git: GitService;
  tasks: TaskService;
  /** The "needs you" list (milestone M4). */
  alerts: AlertService;
  /** Sign-in settings, the auth monitor, and reminders (milestone M4). */
  auth: AuthModule;
  /** Host conversations and the VS Code handoff (milestone M11). */
  history: HistoryService;
  clock: Clock;
  /** Ends live sessions, then closes the database. */
  close(): Promise<void>;
}

export interface ContextOptions {
  /** Replaces the Vertex describer, for tests. */
  describer?: ProjectDescriber;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Replaces the Docker CLI runner, for tests (milestone M2). */
  dockerRunner?: CommandRunner;
  /** Overrides runtime manager options, for tests (milestone M2). */
  runtime?: Partial<RuntimeManagerOptions>;
  /**
   * Replaces parts of the session manager, for tests (milestone M3). Its
   * `runtime` replaces M2's runtime manager as the sessions' provider.
   */
  sessions?: Partial<Omit<SessionManagerOptions, 'db' | 'bus' | 'settings' | 'broker'>>;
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
  /** Replaces parts of the history service, for tests (milestone M11). */
  history?: Partial<Omit<HistoryServiceOptions, 'db' | 'bus' | 'projects' | 'sessions'>>;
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
  const broker = new PromptBroker(db, bus);
  // Sessions and history share one runtime provider and one docker client.
  const sessionRuntime = opts.sessions?.runtime ?? adaptRuntimeManager(runtime);
  const sessionDocker = opts.sessions?.docker ?? new CliDockerClient();
  const sessions = new SessionManager({
    db,
    bus,
    settings,
    broker,
    // M2's runtime manager starts each project's container (spec 6.4).
    runtime: sessionRuntime,
    docker: sessionDocker,
    claudeBinariesDir: config.claudeBinDir,
    tasks,
    // The auth monitor checks a runtime once before its first conversation (spec 6.8, item 2).
    beforeConversation: async (projectId) => {
      const rt = await runtimeMonitor.forProject(projectId);
      if (rt) await auth.monitor.beforeFirstConversation(rt);
    },
    log: opts.log,
    ...opts.sessions,
  });
  sessions.init();
  const history = new HistoryService({
    db,
    bus,
    projects: store,
    sessions,
    runtime: sessionRuntime,
    docker: sessionDocker,
    hostRoot: config.hostClaudeProjectsDir,
    volumeRoot: config.claudeConfigProjectsDir,
    workspaceDir: config.workspaceDir,
    runtimeFolders: (projectId) => runtime.store.get(projectId),
    log: opts.log,
    ...opts.history,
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
    broker,
    sessions,
    git,
    tasks,
    alerts,
    auth,
    history,
    clock,
    async close() {
      indexer.stop();
      runtime.stopTimers();
      disconnectRuntime();
      auth.stop();
      disconnectAlerts();
      await sessions.shutdown();
      db.close();
    },
  };
}
