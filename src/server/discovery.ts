// Project discovery (spec section 6.2).
//
// The walk covers the workspace to a depth of three folders. It finds repo
// projects, nested projects, topic projects, created projects, and dev
// containers. It reads files only. It never writes.
import { readFileSync, statSync, type Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectKind } from '../shared/types.js';
import type { RecordFolderIndex } from './claude-records.js';
import type { PathTranslator } from './paths.js';

export interface DiscoveredProject {
  relPath: string;
  name: string;
  kind: ProjectKind;
  containerPath: string;
  hostPath: string | null;
  parentRelPath: string | null;
  hasClaudeFiles: boolean;
  hasDevcontainer: boolean;
  hasGit: boolean;
  gitRemote: string | null;
  /** Record folders in the host's ~/.claude/projects, confirmed by cwd. */
  recordFolders: string[];
}

export interface DiscoveryOptions {
  workspaceDir: string;
  /** ACC's own repo. Folders in its projects/ folder are created projects. */
  accRepoDir: string;
  translator: PathTranslator;
  records: RecordFolderIndex;
  maxDepth?: number;
}

const SKIP_NAMES = new Set(['node_modules', '.git', '.venv']);

/** Whether the walk skips a folder (spec section 6.2, item 2). */
export function isSkippedFolder(name: string, parentName: string | null): boolean {
  if (SKIP_NAMES.has(name)) return true;
  if (name.startsWith('_DEL_')) return true;
  // Task worktrees are copies of their project, not projects (spec 6.13).
  if (name === 'worktrees' && parentName === '.claude') return true;
  return false;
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
async function readEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function isFileAsync(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** Returns a function that runs at most `n` tasks at once. */
function createLimiter(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/**
 * Walks the workspace and returns its projects, sorted by relative path.
 * Each folder costs one directory listing. Symbolic links are not followed,
 * so a link can't lead the walk outside the workspace or into a loop.
 */
export async function discoverProjects(opts: DiscoveryOptions): Promise<DiscoveredProject[]> {
  const maxDepth = opts.maxDepth ?? 3;
  const root = path.posix.resolve(opts.workspaceDir);
  const accRel = path.posix.relative(root, path.posix.resolve(opts.accRepoDir));
  const accProjectsRel = accRel && !accRel.startsWith('..') ? path.posix.join(accRel, 'projects') : null;
  const found: DiscoveredProject[] = [];
  const limit = createLimiter(16);

  const inspectFolder = async (
    dir: string,
    rel: string,
    entries: Dirent[],
    parentProject: string | null,
    forcedKind: ProjectKind | null,
  ): Promise<DiscoveredProject | null> => {
    const has = (name: string, test: (d: Dirent) => boolean) => entries.some((d) => d.name === name && test(d));
    const hasClaudeFiles =
      has('CLAUDE.md', (d) => d.isFile() || d.isSymbolicLink()) || has('.claude', (d) => d.isDirectory());
    const hostPath = opts.translator.containerToHost(dir);
    const recordFolders = hostPath ? opts.records.confirmedFolders(hostPath) : [];

    let kind: ProjectKind | null = forcedKind;
    if (!kind) {
      if (hasClaudeFiles) kind = 'repo';
      else if (recordFolders.length > 0) kind = 'topic';
    }
    if (!kind) return null;

    const hasGit = has('.git', () => true);
    const hasDevcontainer =
      has('.devcontainer', (d) => d.isDirectory()) &&
      (await isFileAsync(path.posix.join(dir, '.devcontainer', 'devcontainer.json')));
    return {
      relPath: rel,
      name: path.posix.basename(rel),
      kind,
      containerPath: dir,
      hostPath,
      parentRelPath: parentProject,
      hasClaudeFiles,
      hasDevcontainer,
      hasGit,
      gitRemote: hasGit ? readOriginRemote(dir) : null,
      recordFolders,
    };
  };

  const visitCreated = async (dir: string, rel: string, parentProject: string | null) => {
    const entries = await limit(() => readEntries(dir));
    await Promise.all(
      entries
        .filter((d) => d.isDirectory() && !isSkippedFolder(d.name, null))
        .map(async (d) => {
          const childDir = path.posix.join(dir, d.name);
          const childEntries = await limit(() => readEntries(childDir));
          const project = await inspectFolder(childDir, `${rel}/${d.name}`, childEntries, parentProject, 'created');
          if (project) found.push(project);
        }),
    );
  };

  const visit = async (
    dir: string,
    rel: string,
    entries: Dirent[],
    depth: number,
    parentProject: string | null,
    parentName: string | null,
  ): Promise<void> => {
    await Promise.all(
      entries
        .filter((d) => d.isDirectory() && !isSkippedFolder(d.name, parentName))
        .map(async (entry) => {
          const childDir = path.posix.join(dir, entry.name);
          const childRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (accProjectsRel && childRel === accProjectsRel) {
            // ACC's own projects/ folder is not a project of the outer repo.
            await visitCreated(childDir, childRel, parentProject);
            return;
          }
          const childEntries = await limit(() => readEntries(childDir));
          const project = await inspectFolder(childDir, childRel, childEntries, parentProject, null);
          if (project) found.push(project);
          if (depth + 1 < maxDepth) {
            await visit(childDir, childRel, childEntries, depth + 1, project ? project.relPath : parentProject, entry.name);
          }
        }),
    );
  };

  await visit(root, '', await readEntries(root), 0, null, null);
  return found.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}
