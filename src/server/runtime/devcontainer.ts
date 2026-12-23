// Finding and reading repo dev containers (spec section 6.4, first list).
import path from 'node:path';
import { hostFlavorOf, hostPathsEqual, normalizeHostPath } from '../paths.js';
import type { ContainerInfo, MountInfo } from './docker.js';

export const LOCAL_FOLDER_LABEL = 'devcontainer.local_folder';
export const CONFIG_FILE_LABEL = 'devcontainer.config_file';
export const METADATA_LABEL = 'devcontainer.metadata';

/**
 * The path of `child` relative to `parent`, with forward slashes, when both
 * are host paths and `child` lies inside `parent`. Returns "" when they are
 * equal and null when `child` lies outside. Windows paths compare without
 * regard to case or slash direction.
 */
export function hostRelative(parent: string, child: string): string | null {
  const fp = hostFlavorOf(parent.trim());
  if (fp !== hostFlavorOf(child.trim())) return null;
  if (hostPathsEqual(parent, child)) return '';
  const lib = fp === 'win32' ? path.win32 : path.posix;
  const rel = lib.relative(normalizeHostPath(parent), normalizeHostPath(child));
  if (!rel || rel === '..' || rel.startsWith('..' + lib.sep) || lib.isAbsolute(rel)) return null;
  return rel.split(lib.sep).join('/');
}

/**
 * Picks the repo dev container for a project from a list of containers. The
 * `devcontainer.local_folder` label must equal the project's host path. VS
 * Code writes a lowercase drive letter (spike 1), so the comparison ignores
 * case and slash direction for Windows paths. A running container wins, and
 * then the newest one.
 */
export function pickDevcontainer(containers: ContainerInfo[], projectHostPath: string): ContainerInfo | null {
  const matches = containers.filter((c) => {
    const label = c.labels[LOCAL_FOLDER_LABEL];
    return typeof label === 'string' && label.trim() !== '' && hostPathsEqual(label, projectHostPath);
  });
  matches.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return b.created.localeCompare(a.created);
  });
  return matches[0] ?? null;
}

export interface DevcontainerMetadata {
  remoteUser: string | null;
  containerUser: string | null;
  workspaceFolder: string | null;
  remoteEnv: Record<string, string>;
  containerEnv: Record<string, string>;
}

/**
 * Reads the `devcontainer.metadata` label. The label holds a JSON array of
 * entries, one per feature and one for the config. A later entry overrides an
 * earlier one, as in the devcontainer CLI. A label that is a single object is
 * also accepted.
 */
export function parseDevcontainerMetadata(label: string | undefined): DevcontainerMetadata {
  const out: DevcontainerMetadata = {
    remoteUser: null,
    containerUser: null,
    workspaceFolder: null,
    remoteEnv: {},
    containerEnv: {},
  };
  if (!label) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(label);
  } catch {
    return out;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const entry = e as Record<string, unknown>;
    if (typeof entry.remoteUser === 'string' && entry.remoteUser) out.remoteUser = entry.remoteUser;
    if (typeof entry.containerUser === 'string' && entry.containerUser) out.containerUser = entry.containerUser;
    if (typeof entry.workspaceFolder === 'string' && entry.workspaceFolder) out.workspaceFolder = entry.workspaceFolder;
    for (const key of ['remoteEnv', 'containerEnv'] as const) {
      const env = entry[key];
      if (env && typeof env === 'object') {
        for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
          if (typeof v === 'string') out[key][k] = v;
        }
      }
    }
  }
  return out;
}

/** The user that agents run as: remoteUser, then containerUser, then the image's user, then root. */
export function resolveRemoteUser(meta: DevcontainerMetadata, info: ContainerInfo): string {
  return meta.remoteUser ?? meta.containerUser ?? (info.user ? info.user.split(':')[0]! : null) ?? 'root';
}

export interface ResolvedFolders {
  /** The folder that a session opens by default. */
  workspaceFolder: string;
  /** The project folder inside the container. */
  projectFolder: string;
}

/**
 * Finds the project folder inside a container from its bind mounts. A bind
 * whose source is the project's host path gives the folder directly. A bind
 * of a parent folder gives the folder below its target. The metadata's
 * workspaceFolder and then /workspaces/<name> are the fallbacks.
 */
export function resolveFolders(mounts: MountInfo[], projectHostPath: string, meta: DevcontainerMetadata): ResolvedFolders {
  let best: { mount: MountInfo; rel: string } | null = null;
  for (const m of mounts) {
    if (m.type !== 'bind') continue;
    const rel = hostRelative(m.source, projectHostPath);
    if (rel === null) continue;
    // The deepest source wins, because it is the most specific mount.
    if (!best || rel.length < best.rel.length) best = { mount: m, rel };
  }
  if (best) {
    const projectFolder = best.rel ? path.posix.join(best.mount.destination, best.rel) : best.mount.destination;
    return { workspaceFolder: meta.workspaceFolder ?? projectFolder, projectFolder };
  }
  const lib = hostFlavorOf(projectHostPath) === 'win32' ? path.win32 : path.posix;
  const fallback = meta.workspaceFolder ?? `/workspaces/${lib.basename(normalizeHostPath(projectHostPath))}`;
  return { workspaceFolder: fallback, projectFolder: fallback };
}
