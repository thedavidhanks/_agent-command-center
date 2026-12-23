// Maps the folder of an outside session to an ACC project (spec section 6.7, item 8).
//
// 1. A folder on the host maps through HOST_WORKSPACE_DIR.
// 2. A folder inside a dev container maps through the container. The hook
//    sends its hostname, which Docker sets to the container's short ID. The
//    app inspects that container:
//    1. An ACC container carries the acc.project-id label.
//    2. A dev container that VS Code built carries devcontainer.local_folder,
//       the host folder that VS Code opened. When a bind mount covers the
//       session's folder, the app follows the mount to the exact host folder,
//       so a nested project or a worktree maps to the right project.
// The deepest project whose folder holds the session's folder wins.
import path from 'node:path';
import type { Project } from '../../shared/types.js';
import { hostFlavorOf, type PathTranslator } from '../paths.js';
import type { ContainerInfo } from '../runtime/docker.js';
import { LABELS } from '../runtime/constants.js';

export const LOCAL_FOLDER_LABEL = 'devcontainer.local_folder';

export interface ProjectLookup {
  list(): Project[];
  get(id: number): Project | null;
}

export interface MapInput {
  location: 'container' | 'host';
  cwd: string | null;
  hostname: string | null;
}

export interface MapResult {
  projectId: number | null;
  /** The container's name, when the hook ran in a container that the app found. */
  container: string | null;
  /** How the folder was mapped, for the logs and the tests. */
  via: 'host-path' | 'acc-label' | 'mount' | 'local-folder' | 'none';
}

export type InspectContainer = (ref: string) => Promise<ContainerInfo | null>;

// A Docker hostname or container ID. It keeps an option-like value away from the docker CLI.
const CONTAINER_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** The deepest project that holds this workspace-relative path. */
export function deepestProject(projects: Project[], rel: string): Project | null {
  let best: Project | null = null;
  for (const p of projects) {
    const inside = p.relPath !== '' && (p.relPath === rel || rel.startsWith(`${p.relPath}/`));
    if (!inside) continue;
    if (!best || p.relPath.length > best.relPath.length) best = p;
  }
  return best;
}

/** Joins a container path's remainder below a mount onto the mount's host source. */
function hostPathBelow(source: string, remainder: string): string {
  const lib = hostFlavorOf(source) === 'win32' ? path.win32 : path.posix;
  return remainder ? lib.join(source, ...remainder.split('/').filter(Boolean)) : source;
}

export class ProjectMapper {
  constructor(
    private readonly projects: ProjectLookup,
    private readonly translator: PathTranslator,
    private readonly inspect: InspectContainer | null,
  ) {}

  async map(input: MapInput): Promise<MapResult> {
    if (input.location === 'host') {
      const p = input.cwd ? this.fromHostPath(input.cwd) : null;
      return { projectId: p?.id ?? null, container: null, via: p ? 'host-path' : 'none' };
    }
    const none: MapResult = { projectId: null, container: null, via: 'none' };
    if (!this.inspect || !input.hostname || !CONTAINER_REF.test(input.hostname)) return none;
    let info: ContainerInfo | null = null;
    try {
      info = await this.inspect(input.hostname);
    } catch {
      return none;
    }
    if (!info) return none;
    const container = info.name || null;

    const accId = Number(info.labels[LABELS.projectId]);
    if (Number.isInteger(accId) && accId > 0 && this.projects.get(accId)) {
      return { projectId: accId, container, via: 'acc-label' };
    }

    if (input.cwd && input.cwd.startsWith('/')) {
      const cwd = path.posix.normalize(input.cwd);
      let best: { source: string; destination: string } | null = null;
      for (const m of info.mounts) {
        if (m.type !== 'bind') continue;
        const dest = path.posix.normalize(m.destination);
        if (cwd !== dest && !cwd.startsWith(dest.endsWith('/') ? dest : `${dest}/`)) continue;
        if (!best || dest.length > best.destination.length) best = { source: m.source, destination: dest };
      }
      if (best) {
        const remainder = path.posix.relative(best.destination, cwd);
        const p = this.fromHostPath(hostPathBelow(best.source, remainder));
        if (p) return { projectId: p.id, container, via: 'mount' };
      }
    }

    const local = info.labels[LOCAL_FOLDER_LABEL];
    if (local) {
      const p = this.fromHostPath(local);
      if (p) return { projectId: p.id, container, via: 'local-folder' };
    }
    return { projectId: null, container, via: 'none' };
  }

  private fromHostPath(hostPath: string): Project | null {
    const rel = this.translator.relativeFromHost(hostPath);
    if (rel === null) return null;
    return deepestProject(this.projects.list(), rel);
  }
}
