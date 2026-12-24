// The runtime module's public entry point (milestone M2, spec section 6.4).
//
// Other modules import from here:
//   1. RuntimeManager.ensureRunning(projectId) returns a RuntimeHandle.
//   2. RuntimeManager.exec(handle, argv, opts) runs a command in the container.
//   3. Docker.execArgs(container, argv, opts) builds `docker exec` arguments
//      for a spawn function that needs a live child process.
//   4. conversationActive() and conversationIdle() feed the idle timer.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ProjectsStore } from '../projects-store.js';
import type { Settings } from '../settings.js';
import { ExecFileRunner, type CommandRunner } from './command.js';
import { Docker } from './docker.js';
import { RuntimeManager, type RuntimeManagerOptions } from './manager.js';

export { RuntimeManager, RuntimeError, type RuntimeExecOptions, type StopResult } from './manager.js';
export { Docker, type ContainerInfo, type ExecOptions } from './docker.js';
export { ExecFileRunner, type CommandRunner, type CommandResult, type CommandOptions } from './command.js';
export { DEFAULT_VOLUMES, ghVolumeFor, type VolumeNames } from './constants.js';
export { runtimeRoutes } from './routes.js';

/** Walks up from a folder to the nearest folder that holds package.json. */
function packageRoot(start: string): string {
  let dir = start;
  while (!existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
  return dir;
}

export interface CreateRuntimeOptions {
  config: Config;
  db: Db;
  projects: ProjectsStore;
  bus: EventBus;
  settings: Settings;
  /** Replaces the Docker CLI runner, for tests. */
  runner?: CommandRunner;
  /** Overrides any manager option, for tests. */
  overrides?: Partial<RuntimeManagerOptions>;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Builds the runtime manager from the server config. These environment
 * variables tune it:
 *   1. ACC_RUNNER_IMAGE names the acc-runner image. The default is acc-runner:latest.
 *   2. ACC_LOCAL_CLAUDE_DIR is ACC's view of the host's ~/.claude files. The default is /home/vscode/.claude.
 *   3. ACC_DEFINITIONS_DIR holds per-project definitions. The default is <ACC repo>/containers.
 */
export function createRuntimeManager(o: CreateRuntimeOptions): RuntimeManager {
  const env = o.env ?? process.env;
  const runner = o.runner ?? new ExecFileRunner();
  const root = packageRoot(import.meta.dirname);
  return new RuntimeManager({
    db: o.db,
    projects: o.projects,
    bus: o.bus,
    instance: o.config.instance,
    docker: new Docker(runner),
    cli: runner,
    hostUserProfile: o.config.hostUserProfile,
    localClaudeDir: env.ACC_LOCAL_CLAUDE_DIR || '/home/vscode/.claude',
    definitionsDir: env.ACC_DEFINITIONS_DIR || path.join(o.config.accRepoDir, 'containers'),
    runnerContextDir: path.join(root, 'containers', 'acc-runner'),
    baseImage: env.ACC_RUNNER_IMAGE || 'acc-runner:latest',
    // Spec sections 2 and 6.14, item 2. Settings already resolves the default
    // Vertex project ID and region in order: a saved value, the private
    // defaults file, ACC's own environment, then the placeholder, so this
    // reads only the settings value instead of ACC's environment directly.
    providerDefaults: () => {
      const env = o.settings.get('sessions.defaultProvider').env;
      return {
        CLAUDE_CODE_USE_VERTEX: '1',
        ANTHROPIC_VERTEX_PROJECT_ID: env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'your-gcp-project',
        CLOUD_ML_REGION: env.CLOUD_ML_REGION ?? 'global',
        ANTHROPIC_MODEL: o.settings.get('models.opus'),
      };
    },
    // The GitHub login and commit identity of each account (milestone M23). The repo
    // ships no real one; Dave's come from Settings, which a private defaults file
    // or a saved setting can fill in (spec section 12, item 70).
    identities: () => o.settings.get('accounts.identities'),
    log: o.log,
    ...o.overrides,
  });
}
