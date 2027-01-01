// The git service (spec section 6.13). It runs git in ACC's own container
// against the project folders mounted under /workspace.
//
// Rules that every function follows:
//   1. It never changes the checked-out branch of any folder ("Changed files", item 3).
//   2. Each ref passes assertRef, and each path passes normalizeRepoPath.
//   3. User values come after "--", after "--end-of-options", or inside a
//      "<commit>:<path>" argument that starts with a commit ID.
//   4. Only worktreeAdd, worktreeRemove, worktreeRepair, and
//      deleteBranchAt write to a repo. The task service calls the first three
//      after Dave approves a preview. It also removes an empty worktree and
//      its branch, and recreates them (spec section 6.13, items 13 to 18).
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type {
  BranchList,
  BranchRef,
  ChangeStatus,
  ChangedFile,
  ChangesResult,
  DiffResult,
  FileContent,
  TreeEntry,
  TreeResult,
  UnpushedReport,
} from '../../shared/tasks.js';
import { LocalFileProbe, type FileProbe } from '../tasks/container-files.js';
import { ConflictError, InvalidInputError, NotFoundError } from './errors.js';
import { ExecGitRunner, GitError, type GitRunner, type ConfigEntry, type GitRunOptions } from './exec.js';
import { assertRef, normalizeRepoPath } from './validate.js';

export interface GitVersion {
  raw: string;
  major: number;
  minor: number;
  patch: number;
}

/** Parses "git version 2.56.1", "2.40.0.windows.1", or "2.48". */
export function parseGitVersion(text: string | null | undefined): GitVersion | null {
  if (!text) return null;
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  return { raw: m[0], major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) };
}

export function versionAtLeast(v: GitVersion | null, major: number, minor: number): boolean {
  if (!v) return false;
  return v.major > major || (v.major === major && v.minor >= minor);
}

/** Git 2.48 added "git worktree add --relative-paths" (spec section 6.13, item 8). */
export function supportsRelativeWorktrees(v: GitVersion | null): boolean {
  return versionAtLeast(v, 2, 48);
}

/** A worktree as "git worktree list --porcelain" reports it. */
export interface RawWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
}

export interface WorktreeAddOptions {
  /** Absolute path of the new worktree folder. */
  folder: string;
  branch: string;
  /** True creates the branch from base. False checks out an existing branch. */
  createBranch: boolean;
  base: string | null;
  relative: boolean;
  /** Replaces git's entry of a worktree whose folder is gone. The caller checks both. */
  replaceMissing?: boolean;
}

export interface ChangeOptions {
  /** The head ref. Defaults to HEAD of the folder. */
  head?: string;
  /** True compares the base with the folder's working tree, including untracked files. */
  workingTree?: boolean;
}

export interface DiffOptions extends ChangeOptions {
  path?: string;
  maxBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 2 * 1024 * 1024;

/** Git treats a file as binary when its first 8000 bytes hold a NUL byte. */
export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

function splitNul(buf: Buffer): string[] {
  const parts = buf.toString('utf8').split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function statusFromLetter(letter: string): ChangeStatus {
  switch (letter[0]) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type_changed';
    case 'U':
      return 'unmerged';
    default:
      return 'unknown';
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

export class GitService {
  private versionCache: Promise<GitVersion | null> | null = null;

  constructor(
    private readonly runner: GitRunner = new ExecGitRunner(),
    /**
     * Reads an untracked working-tree file (milestone M22). Defaults to
     * ACC's own filesystem. TaskService.gitFor gives a volume project's
     * GitService a ContainerFileProbe instead, so this read runs inside the
     * project's own container, the same as every other call this runner makes.
     */
    private readonly files: FileProbe = new LocalFileProbe(),
  ) {}

  private run(cwd: string, args: string[], opts: Omit<GitRunOptions, 'cwd'> = {}) {
    return this.runner.run(args, { ...opts, cwd });
  }

  private async text(cwd: string, args: string[], opts: Omit<GitRunOptions, 'cwd'> = {}): Promise<string> {
    return (await this.run(cwd, args, opts)).stdout.toString('utf8');
  }

  /**
   * The version of the git that this service runs. For a workspace project
   * this is ACC's own git. For a volume project (milestone M22) the runner
   * is a ContainerGitRunner, so this is the git inside the project's own
   * container. "/" always exists on both sides, and "--version" ignores it.
   */
  version(): Promise<GitVersion | null> {
    this.versionCache ??= this.text('/', ['--version']).then(parseGitVersion, () => null);
    return this.versionCache;
  }

  /** The top folder of the repo that holds dir, or null when dir is not in a repo. */
  async repoRoot(dir: string): Promise<string | null> {
    try {
      const r = await this.run(dir, ['rev-parse', '--show-toplevel'], { okCodes: [0, 128] });
      if (r.code !== 0) return null;
      return r.stdout.toString('utf8').trim() || null;
    } catch {
      return null;
    }
  }

  /** True when dir is the top folder of its own repo or worktree. */
  async isRepoRoot(dir: string): Promise<boolean> {
    const root = await this.repoRoot(dir);
    if (!root) return false;
    try {
      return (await realpath(root)) === (await realpath(dir));
    } catch {
      // A volume project's dir exists only inside its own container, never
      // in ACC's own filesystem, so realpath always fails here. Both root
      // and dir already name the same container path with no symlink to
      // resolve, so compare them as plain, already-canonical paths instead.
      return path.resolve(root) === path.resolve(dir);
    }
  }

  /** The absolute path of the repo's shared .git folder, which holds info/exclude. */
  async commonDir(dir: string): Promise<string> {
    return (await this.text(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  }

  /** Resolves a ref to a commit ID, or returns null when it names no commit. */
  async resolveCommit(dir: string, ref: string): Promise<string | null> {
    assertRef(ref);
    const r = await this.run(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], {
      okCodes: [0, 1, 128],
    });
    return r.code === 0 ? r.stdout.toString('utf8').trim() || null : null;
  }

  private async requireCommit(dir: string, ref: string): Promise<string> {
    const sha = await this.resolveCommit(dir, ref);
    if (!sha) throw new NotFoundError(`Git can't find "${ref}".`);
    return sha;
  }

  async localBranchExists(dir: string, branch: string): Promise<boolean> {
    assertRef(branch, 'branch');
    const r = await this.run(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { okCodes: [0, 1, 128] });
    return r.code === 0;
  }

  /**
   * The repo's default branch (spec section 6.13, item 3). It prefers the
   * branch that origin/HEAD points to. It then tries main, then master, then
   * the checked-out branch.
   */
  async defaultBranch(dir: string): Promise<string | null> {
    const r = await this.run(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
      okCodes: [0, 1, 128],
    });
    if (r.code === 0) {
      const name = r.stdout.toString('utf8').trim().replace(/^origin\//, '');
      if (name && (await this.localBranchExists(dir, name))) return name;
      if (name) return `origin/${name}`;
    }
    for (const name of ['main', 'master']) {
      if (await this.localBranchExists(dir, name)) return name;
    }
    return (await this.currentBranch(dir)).branch;
  }

  /** The checked-out branch, its upstream, and the HEAD commit. Branch is null when HEAD is detached. */
  async currentBranch(dir: string): Promise<{ branch: string | null; upstream: string | null; head: string | null }> {
    const b = await this.run(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [0, 1, 128] });
    const branch = b.code === 0 ? b.stdout.toString('utf8').trim() || null : null;
    const h = await this.run(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], { okCodes: [0, 1, 128] });
    const head = h.code === 0 ? h.stdout.toString('utf8').trim() || null : null;
    let upstream: string | null = null;
    if (branch) {
      const u = await this.run(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
        okCodes: [0, 128],
      });
      upstream = u.code === 0 ? u.stdout.toString('utf8').trim() || null : null;
    }
    return { branch, upstream, head };
  }

  async branches(dir: string): Promise<BranchList> {
    const out = await this.run(dir, [
      'for-each-ref',
      '--format=%(refname)%00%(refname:short)%00%(objectname)%00%(upstream:short)%00',
      'refs/heads',
      'refs/remotes',
    ]);
    const local: BranchRef[] = [];
    const remote: BranchRef[] = [];
    const fields = splitNul(out.stdout).map((f) => f.replace(/^\n/, ''));
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [full, short, sha, upstream] = [fields[i]!, fields[i + 1]!, fields[i + 2]!, fields[i + 3]!];
      if (full.endsWith('/HEAD')) continue;
      const ref: BranchRef = { name: short, sha, upstream: upstream || null };
      if (full.startsWith('refs/heads/')) local.push(ref);
      else remote.push(ref);
    }
    return {
      defaultBranch: await this.defaultBranch(dir),
      current: await this.currentBranch(dir),
      local,
      remote,
    };
  }

  async mergeBase(dir: string, a: string, b: string): Promise<string> {
    const shaA = await this.requireCommit(dir, a);
    const shaB = await this.requireCommit(dir, b);
    const r = await this.run(dir, ['merge-base', shaA, shaB], { okCodes: [0, 1] });
    const mb = r.stdout.toString('utf8').trim();
    if (r.code !== 0 || !mb) throw new ConflictError(`"${a}" and "${b}" share no history.`);
    return mb;
  }

  /**
   * Settings that replace every configured filter driver with a pass-through
   * and turn off every hook that the config names.
   * Commands that read or write the working tree use them, so a filter that an
   * agent adds to .git/config can't run a program in ACC's container.
   */
  async filterOverrides(dir: string): Promise<ConfigEntry[]> {
    const r = await this.run(dir, ['config', '--null', '--get-regexp', '^(filter|hook)\\.'], { okCodes: [0, 1] });
    const drivers = new Set<string>();
    const hooks = new Set<string>();
    for (const entry of splitNul(r.stdout)) {
      const key = entry.split('\n')[0]!;
      const m = /^filter\.(.+)\.[^.]+$/i.exec(key);
      if (m) drivers.add(m[1]!);
      const h = /^hook\.(.+)\.[^.]+$/i.exec(key);
      if (h) hooks.add(h[1]!);
    }
    const off = [...hooks].map((h): ConfigEntry => [`hook.${h}.enabled`, 'false']);
    return [...drivers].flatMap((d): ConfigEntry[] => [
      [`filter.${d}.process`, ''],
      [`filter.${d}.smudge`, 'cat'],
      [`filter.${d}.clean`, 'cat'],
      [`filter.${d}.required`, 'false'],
    ]).concat(off);
  }

  /**
   * Lists the files that differ between the merge base of base and head, and
   * head (spec section 6.13, "Changed files", item 1). With workingTree, the
   * list compares against the folder's working tree and adds untracked files.
   */
  async changedFiles(dir: string, base: string, opts: ChangeOptions = {}): Promise<ChangesResult> {
    const headRef = opts.head ?? 'HEAD';
    const head = await this.requireCommit(dir, headRef);
    const mb = await this.mergeBase(dir, base, head);
    const config = opts.workingTree ? await this.filterOverrides(dir) : [];
    const range = opts.workingTree ? [mb] : [mb, head];
    const common = ['--no-ext-diff', '--no-textconv', '--no-color', '-M', '-z'];

    const ns = await this.run(dir, ['diff', '--name-status', ...common, ...range, '--'], { config });
    const files = new Map<string, ChangedFile>();
    const nsParts = splitNul(ns.stdout);
    for (let i = 0; i < nsParts.length; ) {
      const letter = nsParts[i++]!;
      const status = statusFromLetter(letter);
      if (status === 'renamed' || status === 'copied') {
        const oldPath = nsParts[i++]!;
        const p = nsParts[i++]!;
        files.set(p, { path: p, oldPath, status, additions: 0, deletions: 0, binary: false });
      } else {
        const p = nsParts[i++]!;
        files.set(p, { path: p, oldPath: null, status, additions: 0, deletions: 0, binary: false });
      }
    }

    const num = await this.run(dir, ['diff', '--numstat', ...common, ...range, '--'], { config });
    const numParts = splitNul(num.stdout);
    for (let i = 0; i < numParts.length; ) {
      const [add, del, rest] = numParts[i++]!.split('\t') as [string, string, string];
      let p = rest;
      if (rest === '') {
        i++; // the old path of a rename
        p = numParts[i++]!;
      }
      const f = files.get(p);
      if (!f) continue;
      if (add === '-' && del === '-') {
        f.binary = true;
        f.additions = null;
        f.deletions = null;
      } else {
        f.additions = Number(add);
        f.deletions = Number(del);
      }
    }

    if (opts.workingTree) {
      for (const p of await this.untrackedFiles(dir)) {
        const info = await this.readWorkingFile(dir, p).catch(() => null);
        const binary = info === null || info.binary;
        files.set(p, {
          path: p,
          oldPath: null,
          status: 'untracked',
          additions: binary ? null : countLines(info.text),
          deletions: binary ? null : 0,
          binary,
        });
      }
    }

    return {
      base,
      head: headRef,
      mergeBase: mb,
      includesWorkingTree: Boolean(opts.workingTree),
      files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  private async untrackedFiles(dir: string): Promise<string[]> {
    const r = await this.run(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
    // A nested repo or worktree shows up as a folder with a trailing slash. It is not a file.
    return splitNul(r.stdout).filter((p) => !p.endsWith('/'));
  }

  /** Reads an untracked file from a working tree. It refuses links that leave the folder. */
  private async readWorkingFile(dir: string, relPath: string): Promise<{ text: string; binary: boolean; size: number }> {
    const rel = normalizeRepoPath(relPath);
    const { data, size } = await this.files.readWorkingFile(dir, rel, DEFAULT_MAX_FILE_BYTES);
    if (size > DEFAULT_MAX_FILE_BYTES) return { text: '', binary: true, size };
    if (looksBinary(data)) return { text: '', binary: true, size };
    return { text: data.toString('utf8'), binary: false, size };
  }

  /**
   * A unified diff between the merge base and head, for one file or for all
   * files. A diff larger than maxBytes is cut and marked truncated.
   */
  async diff(dir: string, base: string, opts: DiffOptions = {}): Promise<DiffResult> {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
    const headRef = opts.head ?? 'HEAD';
    const head = await this.requireCommit(dir, headRef);
    const mb = await this.mergeBase(dir, base, head);
    const filePath = opts.path === undefined ? undefined : normalizeRepoPath(opts.path);
    if (filePath === '') throw new InvalidInputError('The path is empty.');
    const config = opts.workingTree ? await this.filterOverrides(dir) : [];
    const range = opts.workingTree ? [mb] : [mb, head];

    // A renamed file needs its old path too, or git shows it as a new file.
    const paths: string[] = [];
    let untracked: string[] = [];
    if (filePath !== undefined) {
      const changes = await this.changedFiles(dir, base, opts);
      const match = changes.files.find((f) => f.path === filePath || f.oldPath === filePath);
      if (match?.status === 'untracked') untracked = [match.path];
      else {
        if (match?.oldPath) paths.push(match.oldPath);
        paths.push(match?.path ?? filePath);
      }
    } else if (opts.workingTree) {
      untracked = await this.untrackedFiles(dir);
    }

    let text = '';
    if (filePath === undefined || paths.length > 0) {
      const r = await this.run(
        dir,
        ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', ...range, '--', ...paths],
        { config, maxBuffer: 256 * 1024 * 1024 },
      );
      text = r.stdout.toString('utf8');
    }
    for (const p of untracked) {
      if (text.length > maxBytes) break;
      text += await this.untrackedDiff(dir, p);
    }
    if (Buffer.byteLength(text) > maxBytes) {
      return { diff: Buffer.from(text).subarray(0, maxBytes).toString('utf8'), truncated: true };
    }
    return { diff: text, truncated: false };
  }

  private async untrackedDiff(dir: string, p: string): Promise<string> {
    const header = `diff --git a/${p} b/${p}\nnew file mode 100644\n`;
    let info: { text: string; binary: boolean; size: number };
    try {
      info = await this.readWorkingFile(dir, p);
    } catch {
      return '';
    }
    if (info.binary) return `${header}Binary files /dev/null and b/${p} differ\n`;
    if (info.text === '') return header;
    const lines = info.text.split('\n');
    const endsWithNewline = info.text.endsWith('\n');
    if (endsWithNewline) lines.pop();
    let body = lines.map((l) => `+${l}\n`).join('');
    if (!endsWithNewline) body += '\\ No newline at end of file\n';
    return `${header}--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
  }

  /** Lists one folder of the file tree at a ref (spec section 6.13, "Changed files", item 2). */
  async tree(dir: string, ref: string, treePath?: string): Promise<TreeResult> {
    const sha = await this.requireCommit(dir, ref);
    const p = normalizeRepoPath(treePath);
    const spec = p === '' ? `${sha}^{tree}` : `${sha}:${p}`;
    const type = await this.run(dir, ['cat-file', '-t', spec], { okCodes: [0, 128] });
    if (type.code !== 0) throw new NotFoundError(`"${p}" does not exist at "${ref}".`);
    if (type.stdout.toString('utf8').trim() !== 'tree') throw new InvalidInputError(`"${p}" is not a folder.`);
    const out = await this.run(dir, ['ls-tree', '-z', '-l', spec]);
    const entries: TreeEntry[] = [];
    for (const line of splitNul(out.stdout)) {
      const tab = line.indexOf('\t');
      const [mode, objType, , size] = line.slice(0, tab).split(/ +/) as [string, string, string, string];
      const name = line.slice(tab + 1);
      let kind: TreeEntry['type'] = 'file';
      if (objType === 'tree') kind = 'dir';
      else if (objType === 'commit') kind = 'submodule';
      else if (mode === '120000') kind = 'symlink';
      entries.push({
        name,
        path: p === '' ? name : `${p}/${name}`,
        type: kind,
        size: kind === 'file' || kind === 'symlink' ? Number(size) : null,
      });
    }
    entries.sort((a, b) => (a.type === 'dir') === (b.type === 'dir') ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);
    return { ref, path: p, entries };
  }

  /** Reads a text file at a ref. It refuses binary files and files over maxBytes. */
  async readFile(dir: string, ref: string, filePath: string, maxBytes = DEFAULT_MAX_FILE_BYTES): Promise<FileContent> {
    const sha = await this.requireCommit(dir, ref);
    const p = normalizeRepoPath(filePath);
    if (p === '') throw new InvalidInputError('The path is empty.');
    const spec = `${sha}:${p}`;
    const type = await this.run(dir, ['cat-file', '-t', spec], { okCodes: [0, 128] });
    if (type.code !== 0) throw new NotFoundError(`"${p}" does not exist at "${ref}".`);
    if (type.stdout.toString('utf8').trim() !== 'blob') throw new InvalidInputError(`"${p}" is not a file.`);
    const size = Number((await this.text(dir, ['cat-file', '-s', spec])).trim());
    if (size > maxBytes) {
      throw new ConflictError(`"${p}" is ${size} bytes. ACC shows files up to ${maxBytes} bytes.`);
    }
    const blob = await this.run(dir, ['cat-file', 'blob', spec]);
    if (looksBinary(blob.stdout)) throw new ConflictError(`"${p}" is a binary file. ACC shows only text files.`);
    return { ref, path: p, size, content: blob.stdout.toString('utf8') };
  }

  /** Lists every worktree of the repo, including ones that helper agents made (spec 6.13, item 12). */
  async worktrees(dir: string): Promise<RawWorktree[]> {
    const out = await this.run(dir, ['worktree', 'list', '--porcelain', '-z']);
    const list: RawWorktree[] = [];
    let cur: RawWorktree | null = null;
    for (const field of out.stdout.toString('utf8').split('\0')) {
      if (field === '') {
        if (cur) list.push(cur);
        cur = null;
        continue;
      }
      const space = field.indexOf(' ');
      const key = space < 0 ? field : field.slice(0, space);
      const value = space < 0 ? '' : field.slice(space + 1);
      if (key === 'worktree') {
        if (cur) list.push(cur);
        cur = {
          path: value,
          head: null,
          branch: null,
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
          isMain: list.length === 0,
        };
        continue;
      }
      if (!cur) continue;
      if (key === 'HEAD') cur.head = value;
      else if (key === 'branch') cur.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'detached') cur.detached = true;
      else if (key === 'bare') cur.bare = true;
      else if (key === 'locked') cur.locked = true;
      else if (key === 'prunable') cur.prunable = true;
    }
    if (cur) list.push(cur);
    return list;
  }

  /** Commits on a local branch that no remote ref holds (spec section 6.13, item 11). */
  async unpushed(dir: string, branch: string): Promise<UnpushedReport | null> {
    assertRef(branch, 'branch');
    if (!(await this.localBranchExists(dir, branch))) return null;
    const ref = `refs/heads/${branch}`;
    const remotes = (await this.text(dir, ['remote'])).trim();
    const count = Number((await this.text(dir, ['rev-list', '--count', ref, '--not', '--remotes'])).trim());
    const log = await this.run(dir, ['log', '-n', '20', '--format=%H%x00%s%x00', ref, '--not', '--remotes']);
    const parts = splitNul(log.stdout).map((s) => s.replace(/^\n/, ''));
    const commits: { sha: string; subject: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) commits.push({ sha: parts[i]!, subject: parts[i + 1]! });
    return { branch, hasRemotes: remotes.length > 0, count, commits };
  }

  /** True when git ignores the path, by any ignore file, whether or not the path exists. */
  async isIgnored(dir: string, repoPath: string): Promise<boolean> {
    const r = await this.run(dir, ['check-ignore', '-q', '--no-index', '--', repoPath], { okCodes: [0, 1] });
    return r.code === 0;
  }

  async getConfig(dir: string, key: string): Promise<string | null> {
    const r = await this.run(dir, ['config', '--get', key], { okCodes: [0, 1] });
    return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
  }

  /** True when the folder has uncommitted changes or untracked files. */
  async isDirty(dir: string): Promise<boolean> {
    const config = await this.filterOverrides(dir);
    const r = await this.run(dir, ['status', '--porcelain', '-z', '--untracked-files=normal'], { config });
    return r.stdout.length > 0;
  }

  /** Creates a worktree. This writes to the repo. */
  async worktreeAdd(repoDir: string, opts: WorktreeAddOptions): Promise<void> {
    assertRef(opts.branch, 'branch');
    if (opts.base !== null) assertRef(opts.base, 'base');
    if (!path.isAbsolute(opts.folder)) throw new InvalidInputError('The worktree folder must be absolute.');
    const ownGitKnowsFlag = supportsRelativeWorktrees(await this.version());
    if (opts.relative && !ownGitKnowsFlag) {
      throw new ConflictError('ACC\'s own git is older than 2.48, so it can\'t create a relative-path worktree.');
    }
    const args = ['worktree', 'add'];
    if (opts.replaceMissing) args.push('--force');
    // The explicit flag overrides a worktree.useRelativePaths setting in any config.
    if (ownGitKnowsFlag) args.push(opts.relative ? '--relative-paths' : '--no-relative-paths');
    if (opts.createBranch) {
      if (!opts.base) throw new InvalidInputError('A new branch needs a base.');
      // --no-track keeps the new branch from tracking the base, so a plain
      // "git push" can never send it to the base branch (spec section 10, item 4).
      const baseSha = await this.requireCommit(repoDir, opts.base);
      args.push('--no-track', '-b', opts.branch, '--', opts.folder, baseSha);
    } else {
      args.push('--', opts.folder, opts.branch);
    }
    const config = await this.filterOverrides(repoDir);
    await this.run(repoDir, args, { config, timeoutMs: 10 * 60_000 });
  }

  /** Removes a clean worktree. It refuses one with uncommitted work. It never deletes the branch. */
  async worktreeRemove(repoDir: string, folder: string): Promise<void> {
    if (!path.isAbsolute(folder)) throw new InvalidInputError('The worktree folder must be absolute.');
    try {
      // git checks the worktree's status itself, so it needs the filter overrides too. A large node_modules takes a while.
      const config = await this.filterOverrides(repoDir);
      await this.run(repoDir, ['worktree', 'remove', '--', folder], { config, timeoutMs: 10 * 60_000 });
    } catch (err) {
      if (err instanceof GitError && /modified or untracked|is dirty|locked/i.test(err.stderr)) {
        throw new ConflictError(
          'The worktree has uncommitted changes, untracked files, or a lock. Commit or clean them first.',
          { stderr: err.stderr.trim() },
        );
      }
      throw err;
    }
  }

  /**
   * Deletes a local branch only while it still points at `commit`. Git compares
   * and deletes in one step (spec section 6.13, item 16). It never touches a
   * remote.
   */
  async deleteBranchAt(repoDir: string, branch: string, commit: string): Promise<void> {
    assertRef(branch, 'branch');
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new InvalidInputError('The commit ID is not valid.');
    await this.run(repoDir, ['update-ref', '-d', `refs/heads/${branch}`, commit]);
    // The branch often has no settings of its own, and leftover ones do no harm.
    await this.run(repoDir, ['config', '--local', '--remove-section', `branch.${branch}`]).catch(() => {});
  }

  /**
   * Repairs the links of worktrees that use absolute paths (spec section
   * 6.13, item 8c). Never call it on a relative-path worktree, because plain
   * repair rewrites relative links as absolute ones.
   */
  async worktreeRepair(repoDir: string, folders: string[]): Promise<void> {
    for (const f of folders) {
      if (!path.isAbsolute(f)) throw new InvalidInputError('The worktree folder must be absolute.');
    }
    const args = ['worktree', 'repair'];
    if (supportsRelativeWorktrees(await this.version())) args.push('--no-relative-paths');
    await this.run(repoDir, [...args, '--', ...folders]);
  }
}
