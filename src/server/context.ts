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

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  store: ProjectsStore;
  translator: PathTranslator;
  indexer: Indexer;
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

  return {
    config,
    db,
    bus,
    settings,
    store,
    translator,
    indexer,
    alerts,
    auth,
    clock,
    close() {
      indexer.stop();
      auth.stop();
      disconnectAlerts();
      db.close();
    },
  };
}
