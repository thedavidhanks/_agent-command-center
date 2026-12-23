// Server configuration from the environment. Spec sections 6.17 and 7.4.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { detectContainer, resolveListenHost, type ListenDecision } from './listen-host.js';

export type Instance = 'daily' | 'dev';

export interface Config {
  instance: Instance;
  /** Always 127.0.0.1. Spec section 10, item 1. */
  host: '127.0.0.1';
  port: number;
  dataDir: string;
  dbPath: string;
  /** The workspace as the app container sees it. */
  workspaceDir: string;
  /** ACC's own repo inside the workspace. */
  accRepoDir: string;
  /** The host's ~/.claude/projects, mounted read-only (spec section 6.15). */
  hostClaudeProjectsDir: string;
  /**
   * The projects folder of the shared claude-code-config volume, as ACC's own
   * container sees it. ACC only reads it (spec section 6.15, item 3a).
   */
  claudeConfigProjectsDir: string;
  /** Raw value of HOST_WORKSPACE_DIR, or null when unset. */
  hostWorkspaceDir: string | null;
  hostUserProfile: string | null;
  vertexProjectId: string | null;
  vertexRegion: string;
  /** Folder that holds the built front end. */
  webDistDir: string;
  /**
   * The address the server binds to. It is 127.0.0.1 unless the container rule
   * in listen-host.ts allows 0.0.0.0 (spec sections 6.17 and 10).
   */
  listen: ListenDecision;
  /**
   * Folder with one Claude binary per Linux platform, laid out as
   * `<dir>/<platform>/claude` (spec section 6.6, item 3). Null when unset.
   */
  claudeBinDir: string | null;
}

const DEFAULT_PORTS: Record<Instance, number> = { daily: 4317, dev: 4318 };

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  deps: { inContainer?: () => boolean } = {},
): Config {
  const rawInstance = (env.ACC_INSTANCE ?? 'dev').trim();
  if (rawInstance !== 'daily' && rawInstance !== 'dev') {
    throw new Error(`ACC_INSTANCE must be "daily" or "dev", not "${rawInstance}"`);
  }
  const instance: Instance = rawInstance;

  let port = DEFAULT_PORTS[instance];
  if (env.ACC_PORT) {
    port = Number(env.ACC_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`ACC_PORT must be a port number, not "${env.ACC_PORT}"`);
    }
  }

  const dataDir = env.ACC_DATA_DIR || '/home/vscode/.local/share/agent-command-center';
  const workspaceDir = path.posix.resolve(env.ACC_WORKSPACE_DIR || '/workspace');

  return {
    instance,
    host: '127.0.0.1',
    port,
    dataDir,
    // Each instance keeps its own file, so a daily run inside the dev
    // container can't touch the development database.
    dbPath: path.join(dataDir, `acc-${instance}.db`),
    workspaceDir,
    accRepoDir: path.posix.resolve(env.ACC_REPO_DIR || path.posix.join(workspaceDir, '_agent-command-center')),
    hostClaudeProjectsDir: env.ACC_HOST_CLAUDE_PROJECTS || '/host/claude-projects',
    claudeConfigProjectsDir:
      env.ACC_CLAUDE_CONFIG_PROJECTS || path.posix.join(env.CLAUDE_CONFIG_DIR?.trim() || '/home/vscode/.claude', 'projects'),
    hostWorkspaceDir: env.HOST_WORKSPACE_DIR?.trim() || null,
    hostUserProfile: env.HOST_USERPROFILE?.trim() || null,
    vertexProjectId: env.ANTHROPIC_VERTEX_PROJECT_ID?.trim() || null,
    vertexRegion: env.CLOUD_ML_REGION?.trim() || 'global',
    webDistDir: env.ACC_WEB_DIST_DIR || path.join(findPackageRoot(import.meta.dirname), 'dist', 'web'),
    listen: resolveListenHost(env, deps.inContainer ?? (() => detectContainer())),
    claudeBinDir: env.ACC_CLAUDE_BIN_DIR?.trim() || null,
  };
}

/** Walks up from a folder to the nearest folder that holds package.json. */
function findPackageRoot(start: string): string {
  let dir = start;
  while (!existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
  return dir;
}
