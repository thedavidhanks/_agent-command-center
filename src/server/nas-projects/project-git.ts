// What ACC reads from and writes to the .git folder of a project that it puts
// on the NAS or pushes there.
//
// An agent can write to that folder. ACC therefore runs only git commands
// that read there, and it makes its few changes itself through SafeDir. No
// git command that writes ever runs in the project's own repo, so no hook, no
// garbage collection, and no linked folder can come into play.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigEntry, GitRunner } from '../git/exec.js';
import { GitService } from '../git/service.js';
import { ALWAYS_LEFT_OUT } from './leave-out.js';
import { SafeDir } from './safe-dir.js';

/** A first commit can hold gigabytes. */
const LONG_MS = 10 * 60_000;
const HEADS = 'refs/heads/';

/** What a project folder holds: no repo, a repo without commits, or a repo with commits. */
export type Local =
  | { state: 'no-git' }
  | { state: 'empty'; origin: string | null }
  | { state: 'commits'; branch: string | null; origin: string | null; head: string };

function links(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isSymbolicLink()).map((e) => e.name);
}

/** Why ACC won't use a .git folder, or null. A folder that borrows from elsewhere could lead ACC into another project. */
export function gitFolderProblem(dir: string, relPath: string): string | null {
  const gitDir = path.join(dir, '.git');
  if (!lstatSync(gitDir).isDirectory()) return `The .git in ${relPath} is a file or a link, not a folder. ACC can put only a whole repo on the NAS.`;
  const objects = path.join(gitDir, 'objects');
  for (const d of [gitDir, objects, path.join(objects, 'info'), path.join(objects, 'pack')]) {
    const found = links(d);
    if (found.length > 0) return `The .git folder in ${relPath} holds a link, ${path.relative(dir, path.join(d, found[0]!))}. ACC uses only a repo that keeps all its parts in its own folder.`;
  }
  if (existsSync(path.join(gitDir, 'commondir'))) return `The .git folder in ${relPath} is part of another repo. ACC can put only a whole repo on the NAS.`;
  const alternates = path.join(objects, 'info', 'alternates');
  if (existsSync(alternates) && readFileSync(alternates, 'utf8').trim()) {
    return `The repo in ${relPath} borrows commits from another repo. Run "git repack -a -d" in it, delete .git/objects/info/alternates, and try again.`;
  }
  return null;
}

/** Whether the disk treats "Notes.md" and "notes.md" as one file, as a Windows or Mac disk does. */
export function ignoresCase(dir: string): boolean {
  const names = readdirSync(dir);
  const known = new Set(names);
  for (const n of names) {
    const other = n === n.toUpperCase() ? n.toLowerCase() : n.toUpperCase();
    if (other !== n && !known.has(other)) return lstatSync(path.join(dir, other), { throwIfNoEntry: false }) !== undefined;
  }
  return false;
}

export class ProjectGit {
  private readonly git: GitService;

  constructor(private readonly runner: GitRunner) {
    this.git = new GitService(runner);
  }

  async text(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
    return (await this.runner.run(args, { cwd, timeoutMs })).stdout.toString('utf8');
  }

  // ---- Reading -----------------------------------------------------------------

  async read(dir: string, relPath: string): Promise<Local | { problem: string }> {
    if (!existsSync(dir)) return { problem: `The folder ${relPath} is missing.` };
    if (!lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return { state: 'no-git' };
    const problem = gitFolderProblem(dir, relPath);
    if (problem) return { problem };
    if (!(await this.git.isRepoRoot(dir))) return { problem: `Git can't read the repo in ${relPath}.` };
    if ((await this.text(dir, ['rev-parse', '--show-object-format'])).trim() !== 'sha1') return { problem: `The repo in ${relPath} uses SHA-256 commit IDs, which ACC can't put on the NAS yet.` };
    const origin = await this.git.getConfig(dir, 'remote.origin.url');
    const { head } = await this.git.currentBranch(dir);
    if (!head) return { state: 'empty', origin };
    // Git's short name of a branch changes when a tag has the same name, so ACC reads full names.
    const ref = (await this.runner.run(['symbolic-ref', '--quiet', 'HEAD'], { cwd: dir, okCodes: [0, 1] })).stdout.toString('utf8').trim();
    return { state: 'commits', branch: ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null, origin, head };
  }

  async branches(dir: string): Promise<string[]> {
    return (await this.text(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean).map((r) => r.slice(HEADS.length));
  }

  /** The commit of a local branch, or null when the branch is missing. */
  async branchCommit(dir: string, branch: string): Promise<string | null> {
    return (await this.git.localBranchExists(dir, branch)) ? this.git.resolveCommit(dir, `${HEADS}${branch}`) : null;
  }

  /** Whether the folder has changes that no commit holds. It skips submodules, because git would run their own filters. */
  async isDirty(dir: string): Promise<boolean> {
    const config = await this.git.filterOverrides(dir);
    const r = await this.runner.run(['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=all'], { cwd: dir, config });
    return r.stdout.length > 0;
  }

  /** The repo that holds a folder without its own .git, or null. */
  parentRepo(dir: string): Promise<string | null> {
    return this.git.repoRoot(dir);
  }

  // ---- The first commit --------------------------------------------------------

  /** Runs `fn` with a new repo of ACC's own outside the project. Its work tree is the project folder. */
  private async withOwnRepo<T>(dir: string, config: readonly (readonly [string, string])[], fn: (gitDir: string, own: string[]) => Promise<T>): Promise<T> {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'acc-nas-new-'));
    try {
      await this.runner.run(['init', '--quiet', '--template=', '-b', 'main', '.'], { cwd: tmp });
      for (const [k, v] of [['core.ignorecase', String(ignoresCase(dir))] as const, ...config]) await this.runner.run(['config', k, v], { cwd: tmp });
      const gitDir = path.join(tmp, '.git');
      return await fn(gitDir, [`--git-dir=${gitDir}`, `--work-tree=${dir}`]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Every file that a first commit would hold. Git itself applies the folder's own .gitignore files. */
  candidateFiles(dir: string): Promise<string[]> {
    const args = ['ls-files', '--others', '--exclude-standard', ...ALWAYS_LEFT_OUT.map((p) => `--exclude=${p}`), '-z'];
    return this.withOwnRepo(dir, [], async (_gitDir, own) => (await this.text(dir, [...own, ...args], 120_000)).split('\0').filter(Boolean).sort());
  }

  /**
   * Commits exactly `files` in a folder without a repo, and returns the
   * commit. ACC builds the whole repo outside the folder. It then copies the
   * repo in under another name and renames it to .git. The rename fails when
   * a repo appeared there in the meantime, so ACC never touches that repo.
   */
  async firstCommit(dir: string, opts: { files: string[]; ignoreLines: string[]; name: string; email: string; message: string }): Promise<string> {
    const root = await SafeDir.open(dir);
    const staging = `.git-acc-${randomBytes(6).toString('hex')}`;
    try {
      const target = await root.makeNew(staging);
      try {
        const config = [
          ['core.filemode', String(await target.keepsExecuteBit())],
          ['user.name', opts.name],
          ['user.email', opts.email],
        ] as const;
        const sha = await this.withOwnRepo(dir, config, async (gitDir, own) => {
          const list = path.join(path.dirname(gitDir), 'files');
          await writeFile(list, opts.files.join('\0'));
          const safe: ConfigEntry[] = [['commit.gpgsign', 'false'], ...(await this.git.filterOverrides(gitDir))];
          await this.runner.run([...own, '--literal-pathspecs', 'add', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], { cwd: dir, config: safe, timeoutMs: LONG_MS });
          await this.runner.run([...own, 'commit', '--quiet', '-m', opts.message], { cwd: dir, config: safe, timeoutMs: LONG_MS });
          // One pack copies much faster than one file per object.
          await this.runner.run(['repack', '-a', '-d', '-q'], { cwd: gitDir, timeoutMs: LONG_MS });
          const info = await SafeDir.open(gitDir).then(async (g) => g.child('info', { create: true }).finally(() => g.close()));
          try {
            await info.replace('exclude', `# Agent Command Center left these out of the first commit.\n${opts.ignoreLines.join('\n')}\n`);
          } finally {
            await info.close();
          }
          await target.copyFrom(gitDir);
          return (await this.text(gitDir, ['rev-parse', '--verify', 'refs/heads/main'])).trim();
        });
        await root.rename(staging, '.git').catch(() => {
          throw new Error('A .git appeared in the folder in the meantime, so ACC left it alone.');
        });
        return sha;
      } finally {
        await target.close();
        // After the rename nothing has this name any more.
        await root.remove(staging);
      }
    } finally {
      await root.close();
    }
  }

  // ---- Small changes to an existing repo -----------------------------------------

  private async inGitFolder<T>(dir: string, fn: (gitDir: SafeDir) => Promise<T>): Promise<T> {
    const root = await SafeDir.open(dir);
    try {
      const gitDir = await root.child('.git');
      try {
        return await fn(gitDir);
      } finally {
        await gitDir.close();
      }
    } finally {
      await root.close();
    }
  }

  private async appendConfig(gitDir: SafeDir, text: string): Promise<void> {
    await gitDir.replace('config', `${(await gitDir.readText('config')).replace(/\n*$/, '\n')}${text}`);
  }

  addOrigin(dir: string, url: string): Promise<void> {
    return this.inGitFolder(dir, (g) => this.appendConfig(g, `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`));
  }

  /** Records that origin holds this commit, as git does after a push. It also sets the branch's upstream when it has none. */
  async recordPush(dir: string, branch: string, sha: string): Promise<void> {
    const hasUpstream = (await this.git.getConfig(dir, `branch.${branch}.remote`)) !== null;
    await this.inGitFolder(dir, async (g) => {
      const parts = ['refs', 'remotes', 'origin', ...branch.split('/')];
      const file = parts.pop()!;
      let at = g;
      try {
        for (const p of parts) {
          const next = await at.child(p, { create: true });
          if (at !== g) await at.close();
          at = next;
        }
        await at.replace(file, `${sha}\n`);
      } finally {
        if (at !== g) await at.close();
      }
      if (!hasUpstream) {
        const name = branch.replace(/["\\]/g, '\\$&');
        await this.appendConfig(g, `[branch "${name}"]\n\tremote = origin\n\tmerge = ${HEADS}${branch.includes('#') || branch.includes(';') ? `"${name}"` : name}\n`);
      }
    });
  }
}
