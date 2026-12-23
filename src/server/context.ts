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
import { Settings } from './settings.js';
import { PromptBroker } from './prompts/broker.js';
import { SessionManager, type SessionManagerOptions } from './sessions/manager.js';
import { UnavailableRuntimeProvider, type RuntimeProvider } from './sessions/runtime-port.js';
import { ExecGitRunner, type GitRunner } from './git/exec.js';
import { GitService } from './git/service.js';
import { GhIssueSource, UnavailableExecutor, type CommandExecutor } from './tasks/issues.js';
import { UnknownRuntimeGit, type RuntimeGitProbe } from './tasks/runtime-git.js';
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
  broker: PromptBroker;
  sessions: SessionManager;
  git: GitService;
  tasks: TaskService;
  /** The "needs you" list (milestone M4). */
  alerts: AlertService;
  /** Sign-in settings, the auth monitor, and reminders (milestone M4). */
  auth: AuthModule;
  clock: Clock;
  /** Ends live sessions, then closes the database. */
  close(): Promise<void>;
}

export interface ContextOptions {
  /** Replaces the Vertex describer, for tests. */
  describer?: ProjectDescriber;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** The runtime manager (milestone M2). Until it is merged, sessions refuse to start. */
  runtime?: RuntimeProvider;
  /** Replaces parts of the session manager, for tests. */
  sessions?: Partial<Omit<SessionManagerOptions, 'db' | 'bus' | 'settings' | 'broker' | 'runtime'>>;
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

  const git = new GitService(opts.gitRunner ?? new ExecGitRunner());
  const tasks = new TaskService({
    store,
    tasks: new TaskStore(db),
    git,
    bus,
    runtimeGit: opts.runtimeGit ?? new UnknownRuntimeGit(),
    issues: new GhIssueSource(opts.commandExecutor ?? new UnavailableExecutor()),
  });
  const clock = opts.clock ?? systemClock;
  const alerts = new AlertService({ db, bus, clock, log: opts.log });
  const auth = createAuthModule({
    db,
    bus,
    alerts,
    store,
    clock,
    exec: opts.runtimeExec,
    runtimes: opts.runtimeSource,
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
  const broker = new PromptBroker(db, bus);
  const sessions = new SessionManager({
    db,
    bus,
    settings,
    broker,
    runtime: opts.runtime ?? new UnavailableRuntimeProvider(),
    claudeBinariesDir: config.claudeBinariesDir,
    tasks,
    log: opts.log,
    ...opts.sessions,
  });
  sessions.init();

  return {
    config,
    db,
    bus,
    settings,
    store,
    translator,
    indexer,
    broker,
    sessions,
    git,
    tasks,
    alerts,
    auth,
    clock,
    async close() {
      indexer.stop();
      auth.stop();
      disconnectAlerts();
      await sessions.shutdown();
      db.close();
    },
  };
}
