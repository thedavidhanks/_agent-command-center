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

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  store: ProjectsStore;
  translator: PathTranslator;
  indexer: Indexer;
  close(): void;
}

export interface ContextOptions {
  /** Replaces the Vertex describer, for tests. */
  describer?: ProjectDescriber;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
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

  return {
    config,
    db,
    bus,
    settings,
    store,
    translator,
    indexer,
    close() {
      indexer.stop();
      db.close();
    },
  };
}
