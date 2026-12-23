// Wires the server's services together. main.ts and the tests both use this,
// so a later module adds its service here once.
import { EventBus } from '../shared/events.js';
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

  const broker = new PromptBroker(db, bus);
  const sessions = new SessionManager({
    db,
    bus,
    settings,
    broker,
    runtime: opts.runtime ?? new UnavailableRuntimeProvider(),
    claudeBinariesDir: config.claudeBinariesDir,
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
    async close() {
      indexer.stop();
      await sessions.shutdown();
      db.close();
    },
  };
}
