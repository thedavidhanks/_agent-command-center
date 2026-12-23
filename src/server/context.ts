// Wires the server's services together. main.ts and the tests both use this,
// so a later module adds its service here once.
import { EventBus } from '../shared/events.js';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/index.js';
import { UnconfiguredDescriber, VertexDescriber, type ProjectDescriber } from './indexing/describer.js';
import { Indexer } from './indexing/indexer.js';
import { PathTranslator } from './paths.js';
import { ProjectsStore } from './projects-store.js';
import { createRuntimeManager, type CommandRunner, type RuntimeManager } from './runtime/index.js';
import type { RuntimeManagerOptions } from './runtime/manager.js';
import { Settings } from './settings.js';

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  store: ProjectsStore;
  translator: PathTranslator;
  indexer: Indexer;
  runtime: RuntimeManager;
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

  const runtime = createRuntimeManager({
    config,
    db,
    projects: store,
    bus,
    settings,
    runner: opts.dockerRunner,
    overrides: opts.runtime,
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
    close() {
      indexer.stop();
      runtime.stopTimers();
      db.close();
    },
  };
}
