// Path translation between the app container and the host.
//
// Docker Desktop resolves bind-mount sources on the host, so every path that
// the app gives to Docker must be a host path (spec section 6.5, item 2).
// HOST_WORKSPACE_DIR holds the host path of ~/workspace. In ACC's dev
// container its value ends in "/..", so the app normalizes it first
// (spec section 7.4).
import path from 'node:path';

export type HostFlavor = 'win32' | 'posix';

export interface HostRoot {
  flavor: HostFlavor;
  /** The normalized host path, without a trailing separator. */
  root: string;
}

const DRIVE_LETTER = /^[A-Za-z]:([\\/]|$)/;

/** A Windows path starts with a drive letter, such as "c:\" or "C:/". */
export function hostFlavorOf(p: string): HostFlavor {
  return DRIVE_LETTER.test(p) ? 'win32' : 'posix';
}

function pathLib(flavor: HostFlavor): path.PlatformPath {
  return flavor === 'win32' ? path.win32 : path.posix;
}

/**
 * Normalizes a host path. It resolves "." and "..", joins mixed separators,
 * and removes a trailing separator unless the path is a root such as "C:\".
 */
export function normalizeHostPath(raw: string): string {
  const trimmed = raw.trim();
  const flavor = hostFlavorOf(trimmed);
  const lib = pathLib(flavor);
  let normalized = lib.normalize(trimmed);
  const root = lib.parse(normalized).root;
  while (normalized.length > root.length && (normalized.endsWith(lib.sep) || normalized.endsWith('/'))) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Normalizes HOST_WORKSPACE_DIR. A value such as
 * "c:\Users\example\workspace\_agent-command-center/.." becomes
 * "c:\Users\example\workspace".
 */
export function normalizeHostWorkspaceDir(raw: string): HostRoot {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('HOST_WORKSPACE_DIR is empty');
  const flavor = hostFlavorOf(trimmed);
  if (flavor === 'posix' && !trimmed.startsWith('/')) {
    throw new Error(`HOST_WORKSPACE_DIR must be an absolute path, not "${raw}"`);
  }
  return { flavor, root: normalizeHostPath(trimmed) };
}

/**
 * Compares two host paths. Windows paths compare without regard to case,
 * because Windows drive letters and folder names are case-insensitive.
 */
export function hostPathsEqual(a: string, b: string): boolean {
  const fa = hostFlavorOf(a.trim());
  const fb = hostFlavorOf(b.trim());
  if (fa !== fb) return false;
  const na = normalizeHostPath(a);
  const nb = normalizeHostPath(b);
  return fa === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export class PathTranslator {
  readonly containerRoot: string;
  private hostRoot: HostRoot | null = null;

  /**
   * @param containerRoot The workspace inside the app container, such as /workspace.
   * @param hostWorkspaceDir The raw HOST_WORKSPACE_DIR value, or null when unset.
   */
  constructor(containerRoot: string, hostWorkspaceDir: string | null) {
    this.containerRoot = path.posix.resolve(containerRoot);
    this.setHost(hostWorkspaceDir);
  }

  /** The workspace on the host, or null while ACC does not know it. */
  get host(): HostRoot | null {
    return this.hostRoot;
  }

  /**
   * Changes the host path of the workspace. Every service shares one
   * translator, so a path that the setup check detects works at once, without
   * a restart (Phase 8 spec section 4.3, step 0, item 2).
   */
  setHost(hostWorkspaceDir: string | null): void {
    this.hostRoot = hostWorkspaceDir ? normalizeHostWorkspaceDir(hostWorkspaceDir) : null;
  }

  /** Path relative to the workspace, with forward slashes, or null when outside it. */
  relativeFromContainer(containerPath: string): string | null {
    if (!containerPath.startsWith('/')) return null;
    const rel = path.posix.relative(this.containerRoot, path.posix.resolve(containerPath));
    if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) return null;
    return rel;
  }

  /** Translates a container path under the workspace to its host path. */
  containerToHost(containerPath: string): string | null {
    if (!this.host) return null;
    const rel = this.relativeFromContainer(containerPath);
    if (rel === null) return null;
    if (rel === '') return this.host.root;
    const lib = pathLib(this.host.flavor);
    return lib.join(this.host.root, ...rel.split('/'));
  }

  /** Translates a host path under the workspace to its container path. */
  hostToContainer(hostPath: string): string | null {
    const rel = this.relativeFromHost(hostPath);
    if (rel === null) return null;
    return rel === '' ? this.containerRoot : path.posix.join(this.containerRoot, rel);
  }

  /** Path relative to the workspace, with forward slashes, from a host path. */
  relativeFromHost(hostPath: string): string | null {
    if (!this.host) return null;
    const trimmed = hostPath.trim();
    if (hostFlavorOf(trimmed) !== this.host.flavor) return null;
    if (this.host.flavor === 'posix' && !trimmed.startsWith('/')) return null;
    const lib = pathLib(this.host.flavor);
    const normalized = normalizeHostPath(trimmed);
    // path.win32.relative compares without regard to case.
    const rel = lib.relative(this.host.root, normalized);
    if (rel === '') return '';
    if (rel === '..' || rel.startsWith('..' + lib.sep) || lib.isAbsolute(rel)) return null;
    return rel.split(lib.sep).join('/');
  }
}
