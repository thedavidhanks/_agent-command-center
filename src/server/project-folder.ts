// Reads the facts of one project folder that Dave added (milestone M19).
//
// Dave decided on 2026-12-23 that ACC never scans the workspace for projects.
// He adds each project by pointing at its folder or its git origin. This
// module therefore reads exactly one folder at a time. It never lists the
// workspace, and it never writes.
//
// It also resolves the folder path that Dave types. ACC accepts a host path
// under HOST_WORKSPACE_DIR, a path under the workspace mount, or a path
// relative to the workspace. ACC refuses any path that leaves the workspace,
// through ".." or through a symbolic link, because ACC can't reach it.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import path from 'node:path';
import type { ProjectKind } from '../shared/types.js';
import type { RecordFolderIndex } from './claude-records.js';
import { hostFlavorOf, type PathTranslator } from './paths.js';

/** What ACC reads from one project folder. */
export interface ProjectFacts {
  relPath: string;
  name: string;
  kind: ProjectKind;
  containerPath: string;
  hostPath: string | null;
  hasClaudeFiles: boolean;
  hasDevcontainer: boolean;
  hasGit: boolean;
  gitRemote: string | null;
  /** Record folders in the host's ~/.claude/projects, confirmed by cwd. */
  recordFolders: string[];
}

export interface InspectOptions {
  translator: PathTranslator;
  records: RecordFolderIndex;
  /** ACC's own repo. A folder in its projects/ folder is a created project. */
  accRepoDir: string;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}


/** Removes a user name or token from a remote URL. */
export function sanitizeRemote(url: string): string {
  const trimmed = url.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      u.username = '';
      u.password = '';
      return u.toString();
    } catch {
      return trimmed.replace(/\/\/[^@/]*@/, '//');
    }
  }
  return trimmed;
}

/** Reads the origin URL from .git/config without running git. */
export function readOriginRemote(projectDir: string): string | null {
  const configPath = path.join(projectDir, '.git', 'config');
  if (!isFile(configPath)) return null;
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inOrigin = /^\[remote\s+"origin"\]$/.test(line);
      continue;
    }
    if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(line);
      if (m) return sanitizeRemote(m[1]!);
    }
  }
  return null;
}


/** Lists a folder. A folder that can't be read counts as empty. */
function readEntries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Whether a folder is a direct child of ACC's projects/ folder. */
export function isCreatedProjectFolder(containerPath: string, accRepoDir: string): boolean {
  const projectsDir = path.posix.join(path.posix.resolve(accRepoDir), 'projects');
  return path.posix.dirname(path.posix.resolve(containerPath)) === projectsDir;
}

/**
 * Reads the facts of one folder. The folder must already be resolved inside
 * the workspace. The function reads one directory listing, the dev container
 * file, and .git/config. It never lists any other folder.
 */
export function inspectProjectFolder(containerPath: string, opts: InspectOptions): ProjectFacts {
  const dir = path.posix.resolve(containerPath);
  const relPath = opts.translator.relativeFromContainer(dir);
  if (relPath === null || relPath === '') throw new Error(`The folder ${dir} is not inside the workspace.`);
  const entries = readEntries(dir);
  const has = (name: string, test: (d: Dirent) => boolean) => entries.some((d) => d.name === name && test(d));
  const hasClaudeFiles = has('CLAUDE.md', (d) => d.isFile() || d.isSymbolicLink()) || has('.claude', (d) => d.isDirectory());
  const hasGit = has('.git', () => true);
  const hasDevcontainer = has('.devcontainer', (d) => d.isDirectory()) && isFile(path.posix.join(dir, '.devcontainer', 'devcontainer.json'));
  const hostPath = opts.translator.containerToHost(dir);
  const recordFolders = hostPath ? opts.records.confirmedFolders(hostPath) : [];
  let kind: ProjectKind = 'repo';
  if (isCreatedProjectFolder(dir, opts.accRepoDir)) kind = 'created';
  else if (!hasClaudeFiles && !hasGit) kind = 'topic';
  return {
    relPath,
    name: path.posix.basename(relPath),
    kind,
    containerPath: dir,
    hostPath,
    hasClaudeFiles,
    hasDevcontainer,
    hasGit,
    gitRemote: hasGit ? readOriginRemote(dir) : null,
    recordFolders,
  };
}

export type ResolvedPath = { ok: true; containerPath: string; relPath: string } | { ok: false; problem: string };

export interface ResolveOptions {
  translator: PathTranslator;
  /** True for a folder to add. False for a clone target, which must not exist yet. */
  mustExist: boolean;
}

const fail = (problem: string): ResolvedPath => ({ ok: false, problem });

/** Folder names that never hold a project of their own. */
function forbiddenSegment(rel: string): string | null {
  const parts = rel.split('/');
  if (parts.includes('.git')) return 'ACC refuses a folder inside a .git folder.';
  for (let i = 0; i < parts.length - 1; i++) {
    // Task worktrees are copies of their project, not projects (spec section 6.13).
    if (parts[i] === '.claude' && parts[i + 1] === 'worktrees') return 'ACC refuses a task worktree. Add the project folder that owns it instead.';
  }
  return null;
}

/** Maps what Dave typed to a path under the workspace mount, without touching the disk. */
function toContainerPath(raw: string, translator: PathTranslator): ResolvedPath {
  const root = translator.containerRoot;
  const where = translator.host ? `${translator.host.root} on the host or ${root} in ACC's container` : root;
  const segments = raw.split(/[\\/]+/);
  if (segments.includes('..')) return fail('The path may not contain "..". Type the folder\'s full path instead.');
  const isWindows = hostFlavorOf(raw) === 'win32' || raw.startsWith('\\\\');
  if (isWindows) {
    if (!translator.host) return fail("ACC can't translate a host path, because HOST_WORKSPACE_DIR is not set. Use a path under " + root + '.');
    const c = translator.hostToContainer(raw);
    if (c === null) return fail(`The path is outside the workspace. ACC can reach only folders under ${where}.`);
    return { ok: true, containerPath: c, relPath: translator.relativeFromContainer(c) ?? '' };
  }
  if (raw.startsWith('/')) {
    const rel = translator.relativeFromContainer(raw);
    if (rel !== null) return { ok: true, containerPath: rel === '' ? root : path.posix.join(root, rel), relPath: rel };
    if (translator.host?.flavor === 'posix') {
      const c = translator.hostToContainer(raw);
      if (c !== null) return { ok: true, containerPath: c, relPath: translator.relativeFromContainer(c) ?? '' };
    }
    return fail(`The path is outside the workspace. ACC can reach only folders under ${where}.`);
  }
  // A relative path counts from the workspace.
  const rel = segments.filter((s) => s !== '' && s !== '.').join('/');
  return { ok: true, containerPath: rel ? path.posix.join(root, rel) : root, relPath: rel };
}

/** The path of an existing file or folder after links, or null when it does not exist. */
function realOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Resolves the folder that Dave typed. The result is a path under the
 * workspace mount. A folder to add must exist, and a clone target must not.
 * Every link along the path must stay inside the workspace.
 */
export function resolveWorkspacePath(input: string, opts: ResolveOptions): ResolvedPath {
  const raw = input.trim();
  if (!raw) return fail('Type the folder path.');
  if (raw.length > 1000) return fail('The path is longer than 1,000 characters.');
  if (/\p{C}/u.test(raw)) return fail('The path has a control character in it.');
  const mapped = toContainerPath(raw, opts.translator);
  if (!mapped.ok) return mapped;
  const root = opts.translator.containerRoot;
  const realRoot = realOrNull(root);
  if (realRoot === null) return fail(`ACC can't read the workspace mount at ${root}.`);

  const inside = (real: string): string | null => {
    const rel = path.relative(realRoot, real);
    if (rel === '') return '';
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  };

  let relPath: string;
  if (opts.mustExist) {
    if (!existsSync(mapped.containerPath) && !isLink(mapped.containerPath)) {
      return fail(`The folder ${mapped.containerPath} does not exist.`);
    }
    const real = realOrNull(mapped.containerPath);
    const rel = real === null ? null : inside(real);
    if (rel === null) return fail('The folder is a link that leads outside the workspace. ACC refuses it.');
    if (!statSync(mapped.containerPath).isDirectory()) return fail(`${mapped.containerPath} is a file, not a folder.`);
    // A link inside the workspace resolves to its real folder, so one folder never becomes two projects.
    relPath = rel;
  } else {
    if (existsSync(mapped.containerPath) || isLink(mapped.containerPath)) {
      return fail(`The folder ${mapped.containerPath} already exists. Pick a folder that does not exist yet.`);
    }
    // The nearest folder that exists must stay inside the workspace after links.
    let ancestor = path.posix.dirname(mapped.containerPath);
    const rest: string[] = [path.posix.basename(mapped.containerPath)];
    while (!existsSync(ancestor) && ancestor !== path.posix.dirname(ancestor)) {
      rest.unshift(path.posix.basename(ancestor));
      ancestor = path.posix.dirname(ancestor);
    }
    const real = realOrNull(ancestor);
    const rel = real === null ? null : inside(real);
    if (rel === null) return fail('The folder sits under a link that leads outside the workspace. ACC refuses it.');
    if (!statSync(ancestor).isDirectory()) return fail(`${ancestor} is a file, not a folder.`);
    relPath = [rel, ...rest].filter(Boolean).join('/');
  }
  if (relPath === '') return fail("ACC can't add the whole workspace as one project. Pick one folder inside it.");
  const forbidden = forbiddenSegment(relPath);
  if (forbidden) return fail(forbidden);
  return { ok: true, containerPath: path.posix.join(root, relPath), relPath };
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
