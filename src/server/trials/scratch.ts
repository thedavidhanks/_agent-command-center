// Scratch checkouts for trial runs (spec section 6.20, items 23, 23a, and 30).
//
// Spec item 23 asks for a scratch worktree at the case's commit. A git
// worktree's `.git` file points into the main repo's `.git` folder. The
// disposable container mounts only the scratch folder (item 23a), so git
// inside it could not read that link. ACC therefore makes a self-contained
// copy instead:
//   1. `git archive <commit>` in ACC's own container reads the tree of the
//      commit. It writes nothing to the project's repo.
//   2. tar extracts the tree into the scratch folder.
//   3. ACC deletes every symlink whose target lies outside the checkout, so
//      no link in the repo leads a trial run out of its folder.
//   4. ACC runs `git init`, `git add -A`, and one commit inside the scratch
//      folder, so the agent can use `git status` and `git diff` there.
// The scratch repo has no remote and no credentials. Every scratch folder
// lives under one root that ACC owns, so a sweep can delete what a crash or a
// restart left behind.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { GitRunner } from '../git/exec.js';
import type { GitService } from '../git/service.js';

const COMMIT = /^[0-9a-f]{7,64}$/;

export class ScratchArea {
  constructor(
    /** The root folder, such as <ACC repo>/.claude/worktrees/acc-trials/dev. */
    readonly root: string,
    private readonly git: GitService,
    private readonly runner: GitRunner,
  ) {}

  /** The scratch folder of one run. */
  dirFor(trialId: number, runId: number): string {
    return path.posix.join(this.root, `trial-${trialId}`, `run-${runId}`);
  }

  private assertInside(dir: string): void {
    const rel = path.posix.relative(this.root, path.posix.resolve(dir));
    if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) throw new Error(`ACC refuses to touch ${dir}, because it is not inside the trial scratch folder.`);
  }

  /** Creates the scratch checkout of `commit` from the repo at `repoDir`. */
  async create(repoDir: string, commit: string, dir: string): Promise<void> {
    this.assertInside(dir);
    if (!COMMIT.test(commit)) throw new Error(`"${commit}" is not a commit ID.`);
    const sha = await this.git.resolveCommit(repoDir, commit);
    if (!sha) throw new Error(`The repo no longer has the commit ${commit.slice(0, 12)}.`);
    if (existsSync(dir) && readdirSync(dir).length) throw new Error(`The scratch folder ${dir} is not empty.`);
    mkdirSync(dir, { recursive: true });
    const overrides = await this.git.filterOverrides(repoDir);
    const tar = await this.runner.run(['archive', '--format=tar', sha], { cwd: repoDir, config: overrides, maxBuffer: 1024 * 1024 * 1024, timeoutMs: 10 * 60_000 });
    await extractTar(tar.stdout, dir);
    removeEscapingLinks(dir, dir);
    const identity = ['user.name=ACC trial', 'user.email=acc-trial@localhost.invalid', 'commit.gpgsign=false', 'init.defaultBranch=trial'];
    await this.runner.run(['init', '-q'], { cwd: dir, config: identity });
    await this.runner.run(['add', '-A'], { cwd: dir, config: identity, timeoutMs: 10 * 60_000 });
    await this.runner.run(['commit', '-q', '--no-verify', '--allow-empty', '-m', `Trial base at ${sha}`], { cwd: dir, config: identity, timeoutMs: 5 * 60_000 });
  }

  /** The files that the run changed, and the diff, cut to `maxDiff` characters. */
  async changes(dir: string, maxDiff = 15_000): Promise<{ files: string[]; diff: string }> {
    this.assertInside(dir);
    const status = await this.runner.run(['status', '--porcelain', '--untracked-files=all'], { cwd: dir });
    const files = status.stdout
      .toString()
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .slice(0, 500);
    let diff = '';
    if (files.length) {
      await this.runner.run(['add', '-A'], { cwd: dir });
      diff = (await this.runner.run(['diff', '--cached', '--no-ext-diff', '--no-textconv'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })).stdout.toString();
      if (diff.length > maxDiff) diff = `${diff.slice(0, maxDiff)}\n[... ${diff.length - maxDiff} more characters cut ...]`;
    }
    return { files, diff };
  }

  /** Deletes one scratch folder. */
  remove(dir: string): void {
    this.assertInside(dir);
    rmSync(dir, { recursive: true, force: true });
  }

  /** Deletes one trial's folder. */
  removeTrial(trialId: number): void {
    const dir = path.posix.join(this.root, `trial-${trialId}`);
    this.assertInside(dir);
    rmSync(dir, { recursive: true, force: true });
  }

  /** Deletes every trial folder except those of the given trials. Returns the folders it deleted. */
  sweep(keepTrialIds: Set<number> = new Set()): string[] {
    if (!existsSync(this.root)) return [];
    const gone: string[] = [];
    for (const name of readdirSync(this.root)) {
      const m = /^trial-(\d+)$/.exec(name);
      if (m && keepTrialIds.has(Number(m[1]))) continue;
      const dir = path.posix.join(this.root, name);
      rmSync(dir, { recursive: true, force: true });
      gone.push(dir);
    }
    return gone;
  }
}

/** Deletes symlinks under `dir` whose target lies outside `root`. Returns how many it deleted. */
export function removeEscapingLinks(dir: string, root: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = path.posix.join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      const target = path.posix.resolve(path.posix.dirname(p), readlinkSync(p));
      if (target !== root && !target.startsWith(`${root}/`)) {
        unlinkSync(p);
        n++;
      }
    } else if (st.isDirectory()) {
      n += removeEscapingLinks(p, root);
    }
  }
  return n;
}

function extractTar(data: Buffer, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-x', '-f', '-', '-C', dir, '--no-same-owner', '--no-same-permissions'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar failed: ${err.trim().split('\n')[0] || `exit ${code}`}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(data);
  });
}
