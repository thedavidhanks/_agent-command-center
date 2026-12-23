// Tests for the git service (spec section 6.13) against fixture repos in /tmp.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictError, InvalidInputError, NotFoundError } from '../src/server/git/errors.js';
import { GitService, parseGitVersion, supportsRelativeWorktrees } from '../src/server/git/service.js';
import { assertBranchName, assertRef, normalizeRepoPath } from '../src/server/git/validate.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';

describe('git version parsing', () => {
  it('parses the common forms', () => {
    expect(parseGitVersion('git version 2.56.1')).toMatchObject({ major: 2, minor: 56, patch: 1 });
    expect(parseGitVersion('git version 2.40.0.windows.1')).toMatchObject({ major: 2, minor: 40, patch: 0 });
    expect(parseGitVersion('2.48')).toMatchObject({ major: 2, minor: 48, patch: 0 });
    expect(parseGitVersion('nonsense')).toBeNull();
    expect(parseGitVersion(null)).toBeNull();
  });

  it('allows relative worktrees from git 2.48', () => {
    expect(supportsRelativeWorktrees(parseGitVersion('2.47.9'))).toBe(false);
    expect(supportsRelativeWorktrees(parseGitVersion('2.48.0'))).toBe(true);
    expect(supportsRelativeWorktrees(parseGitVersion('3.0.0'))).toBe(true);
    expect(supportsRelativeWorktrees(null)).toBe(false);
  });
});

describe('input validation', () => {
  it('accepts ordinary refs', () => {
    for (const ref of ['main', 'origin/main', 'refs/heads/x', 'HEAD', 'issue-3-fix', 'a'.repeat(40), 'v1.2.3']) {
      expect(assertRef(ref)).toBe(ref);
    }
  });

  it('rejects refs that could become options or revision syntax', () => {
    for (const ref of [
      '',
      '-n',
      '--output=/tmp/x',
      'main..evil',
      'a b',
      '@{-1}',
      'HEAD:../x',
      'main~1',
      'main^',
      'x\\y',
      '/abs',
      'trail/',
      'dot.',
      'x.lock',
      'a//b',
      '.hidden',
      'a/.b',
      'new\nline',
      '@',
    ]) {
      expect(() => assertRef(ref), ref).toThrow(InvalidInputError);
    }
  });

  it('is stricter for new branch names', () => {
    expect(assertBranchName('feature/new-thing_2')).toBe('feature/new-thing_2');
    for (const name of ['HEAD', 'refs/heads/x', 'a/-b', 'café', 'a$b', 'x'.repeat(101)]) {
      expect(() => assertBranchName(name), name).toThrow(InvalidInputError);
    }
  });

  it('keeps paths inside the repo', () => {
    expect(normalizeRepoPath(undefined)).toBe('');
    expect(normalizeRepoPath('./src//a.ts/')).toBe('src/a.ts');
    expect(normalizeRepoPath('-weird-name')).toBe('-weird-name');
    for (const p of ['../x', 'a/../../b', '/etc/passwd', '.git/config', 'a/.GIT/x', 'x\\y', 'a\u0000b']) {
      expect(() => normalizeRepoPath(p), p).toThrow(InvalidInputError);
    }
  });
});

describe('GitService', () => {
  let root: string;
  let g: GitFixture;
  let git: GitService;
  let repo: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'acc-git-'));
    g = makeGitFixture(root);
    git = new GitService(g.runner);
    repo = path.join(root, 'repo');
    g.initRepo(repo, {
      'README.md': '# Repo\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/old-name.ts': 'export const moved = true;\n// keep the content stable for rename detection\n',
      'docs/remove-me.md': 'bye\n',
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reports its own version', async () => {
    const v = await git.version();
    expect(v).not.toBeNull();
    expect(v!.major).toBeGreaterThanOrEqual(2);
  });

  it('finds the repo root only at the top folder', async () => {
    expect(await git.isRepoRoot(repo)).toBe(true);
    expect(await git.isRepoRoot(path.join(repo, 'src'))).toBe(false);
    expect(await git.repoRoot(root)).toBeNull();
  });

  it('finds the default branch from origin/HEAD, then main, then master', async () => {
    expect(await git.defaultBranch(repo)).toBe('main');
    g.addBareOrigin(repo, path.join(root, 'origin.git'));
    expect(await git.defaultBranch(repo)).toBe('main');

    const other = path.join(root, 'other');
    g.initRepo(other, { 'x.txt': 'x' });
    g.git(other, 'branch', '-m', 'main', 'master');
    expect(await git.defaultBranch(other)).toBe('master');
  });

  it('lists branches and the current branch with its upstream', async () => {
    g.addBareOrigin(repo, path.join(root, 'origin.git'));
    g.git(repo, 'branch', 'feature');
    const list = await git.branches(repo);
    expect(list.defaultBranch).toBe('main');
    expect(list.local.map((b) => b.name).sort()).toEqual(['feature', 'main']);
    expect(list.remote.map((b) => b.name)).toEqual(['origin/main']);
    expect(list.current).toMatchObject({ branch: 'main', upstream: 'origin/main' });
    expect(list.local.find((b) => b.name === 'main')!.upstream).toBe('origin/main');
  });

  describe('changes against the base', () => {
    beforeEach(() => {
      g.git(repo, 'checkout', '-q', '-b', 'feature');
      g.git(repo, 'mv', 'src/old-name.ts', 'src/new-name.ts');
      g.git(repo, 'rm', '-q', 'docs/remove-me.md');
      g.commit(repo, 'Feature work', {
        'src/a.ts': 'export const a = 2;\nexport const b = 3;\n',
        'src/added.ts': 'new file\n',
        'img.bin': Buffer.from([0, 1, 2, 3, 0, 255]),
      });
      // main moves on after the branch point. Those changes must not show up.
      g.git(repo, 'checkout', '-q', 'main');
      g.commit(repo, 'Main moves on', { 'main-only.txt': 'main\n' });
      g.git(repo, 'checkout', '-q', 'feature');
    });

    it('lists changed files with status and line counts from the merge base', async () => {
      const r = await git.changedFiles(repo, 'main');
      const byPath = Object.fromEntries(r.files.map((f) => [f.path, f]));
      expect(Object.keys(byPath).sort()).toEqual(['docs/remove-me.md', 'img.bin', 'src/a.ts', 'src/added.ts', 'src/new-name.ts']);
      expect(byPath['src/a.ts']).toMatchObject({ status: 'modified', additions: 2, deletions: 1 });
      expect(byPath['src/added.ts']).toMatchObject({ status: 'added', additions: 1, deletions: 0 });
      expect(byPath['docs/remove-me.md']).toMatchObject({ status: 'deleted', deletions: 1 });
      expect(byPath['src/new-name.ts']).toMatchObject({ status: 'renamed', oldPath: 'src/old-name.ts' });
      expect(byPath['img.bin']).toMatchObject({ binary: true, additions: null });
      expect(r.includesWorkingTree).toBe(false);
    });

    it('compares a named head without touching the checkout', async () => {
      g.git(repo, 'checkout', '-q', 'main');
      const r = await git.changedFiles(repo, 'main', { head: 'feature' });
      expect(r.files.map((f) => f.path)).toContain('src/added.ts');
      expect(g.git(repo, 'branch', '--show-current')).toBe('main');
    });

    it('adds uncommitted and untracked work when asked', async () => {
      writeFileSync(path.join(repo, 'README.md'), '# Repo\nmore\n');
      writeFileSync(path.join(repo, 'scratch.txt'), 'one\ntwo\n');
      const r = await git.changedFiles(repo, 'main', { workingTree: true });
      const byPath = Object.fromEntries(r.files.map((f) => [f.path, f]));
      expect(byPath['README.md']).toMatchObject({ status: 'modified', additions: 1 });
      expect(byPath['scratch.txt']).toMatchObject({ status: 'untracked', additions: 2 });
      const committedOnly = await git.changedFiles(repo, 'main');
      expect(committedOnly.files.map((f) => f.path)).not.toContain('scratch.txt');
    });

    it('returns a unified diff for one file, for a rename, and for all files', async () => {
      const one = await git.diff(repo, 'main', { path: 'src/a.ts' });
      expect(one.diff).toContain('+export const b = 3;');
      expect(one.diff).not.toContain('added.ts');
      const renamed = await git.diff(repo, 'main', { path: 'src/new-name.ts' });
      expect(renamed.diff).toContain('rename from src/old-name.ts');
      const all = await git.diff(repo, 'main');
      expect(all.diff).toContain('src/added.ts');
      expect(all.diff).not.toContain('main-only.txt');
      const cut = await git.diff(repo, 'main', { maxBytes: 50 });
      expect(cut.truncated).toBe(true);
      expect(Buffer.byteLength(cut.diff)).toBeLessThanOrEqual(50);
    });

    it('builds a diff for an untracked file', async () => {
      writeFileSync(path.join(repo, 'scratch.txt'), 'one\ntwo');
      const d = await git.diff(repo, 'main', { path: 'scratch.txt', workingTree: true });
      expect(d.diff).toContain('+++ b/scratch.txt');
      expect(d.diff).toContain('@@ -0,0 +1,2 @@');
      expect(d.diff).toContain('\\ No newline at end of file');
    });
  });

  it('lists the tree and reads text files at a ref', async () => {
    g.commit(repo, 'Binary and big', { 'bin.dat': Buffer.from([1, 0, 2]), 'big.txt': 'x'.repeat(5000) });
    const top = await git.tree(repo, 'main');
    expect(top.entries[0]!.type).toBe('dir');
    expect(top.entries.map((e) => e.name)).toEqual(['docs', 'src', 'big.txt', 'bin.dat', 'README.md']);
    const src = await git.tree(repo, 'main', 'src');
    expect(src.entries.map((e) => e.path)).toEqual(['src/a.ts', 'src/old-name.ts']);
    expect(src.entries[0]!.size).toBe('export const a = 1;\n'.length);

    const f = await git.readFile(repo, 'main', 'src/a.ts');
    expect(f.content).toBe('export const a = 1;\n');
    await expect(git.readFile(repo, 'main', 'bin.dat')).rejects.toThrow(/binary/);
    await expect(git.readFile(repo, 'main', 'big.txt', 1000)).rejects.toBeInstanceOf(ConflictError);
    await expect(git.readFile(repo, 'main', 'nope.txt')).rejects.toBeInstanceOf(NotFoundError);
    await expect(git.readFile(repo, 'main', 'src')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.tree(repo, 'main', 'README.md')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.tree(repo, 'no-such-branch')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('turns injection attempts into errors and runs no option', async () => {
    const marker = path.join(root, 'injected');
    await expect(git.tree(repo, `--output=${marker}`)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.changedFiles(repo, `--output=${marker}`)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.diff(repo, 'main', { head: '-p' })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.readFile(repo, 'main', '../outside.txt')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.readFile(repo, 'main', '/etc/passwd')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.tree(repo, 'main', '.git')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.diff(repo, 'main', { path: '../../x' })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(git.unpushed(repo, '--all')).rejects.toBeInstanceOf(InvalidInputError);
    expect(existsSync(marker)).toBe(false);
    // A real file whose name starts with "-" still reads, because it follows a commit ID.
    g.commit(repo, 'dash file', { '-dash.txt': 'dash\n' });
    expect((await git.readFile(repo, 'main', '-dash.txt')).content).toBe('dash\n');
  });

  it('lists worktrees, including ones that helpers made', async () => {
    const helperWt = path.join(repo, '.claude', 'worktrees', 'helper-made');
    g.git(repo, 'worktree', 'add', '-q', '-b', 'helper-branch', helperWt);
    const list = await git.worktrees(repo);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ isMain: true, branch: 'main' });
    expect(list[1]).toMatchObject({ isMain: false, branch: 'helper-branch', path: helperWt, prunable: false });
  });

  it('finds commits that no remote holds', async () => {
    g.addBareOrigin(repo, path.join(root, 'origin.git'));
    g.git(repo, 'checkout', '-q', '-b', 'work');
    g.commit(repo, 'First', { 'w1.txt': '1' });
    g.commit(repo, 'Second', { 'w2.txt': '2' });
    let r = await git.unpushed(repo, 'work');
    expect(r).toMatchObject({ branch: 'work', hasRemotes: true, count: 2 });
    expect(r!.commits.map((c) => c.subject)).toEqual(['Second', 'First']);
    g.git(repo, 'push', '-q', 'origin', 'work');
    r = await git.unpushed(repo, 'work');
    expect(r!.count).toBe(0);
    expect(await git.unpushed(repo, 'missing-branch')).toBeNull();

    const lonely = path.join(root, 'lonely');
    g.initRepo(lonely, { 'a.txt': 'a' });
    expect(await git.unpushed(lonely, 'main')).toMatchObject({ hasRemotes: false, count: 1 });
  });

  it('checks ignore rules for a path that does not exist yet', async () => {
    expect(await git.isIgnored(repo, '.claude/worktrees/')).toBe(false);
    writeFileSync(path.join(repo, '.gitignore'), '.claude/\n');
    expect(await git.isIgnored(repo, '.claude/worktrees/')).toBe(true);
  });

  it('never runs repo hooks or filter programs from ACC\'s container', async () => {
    const hookMarker = path.join(root, 'hook-ran');
    const filterMarker = path.join(root, 'filter-ran');
    writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o755 });
    g.git(repo, 'config', 'filter.evil.smudge', `sh -c "touch '${filterMarker}'; cat"`);
    g.git(repo, 'config', 'filter.evil.clean', `sh -c "touch '${filterMarker}'; cat"`);
    g.git(repo, 'config', 'filter.evil.required', 'true');
    g.write(repo, { '.gitattributes': '*.txt filter=evil\n' });
    g.git(repo, '-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat', 'add', '.gitattributes');
    g.git(repo, '-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat', 'commit', '-q', '-m', 'attrs');
    g.write(repo, { 'f.txt': 'hello\n' });
    g.git(repo, '-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat', 'add', 'f.txt');
    g.git(repo, '-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat', 'commit', '-q', '-m', 'txt');
    // Make sure the setup itself left no marker.
    rmSync(hookMarker, { force: true });
    rmSync(filterMarker, { force: true });

    const wt = path.join(repo, '.claude', 'worktrees', 'safe');
    await git.worktreeAdd(repo, { folder: wt, branch: 'safe', createBranch: true, base: 'main', relative: false });
    expect(readFileSync(path.join(wt, 'f.txt'), 'utf8')).toBe('hello\n');
    writeFileSync(path.join(wt, 'f.txt'), 'changed\n');
    await git.changedFiles(wt, 'main', { workingTree: true });
    await git.isDirty(wt);
    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(filterMarker)).toBe(false);
  });

  it('removes only clean worktrees and keeps the branch', async () => {
    const wt = path.join(repo, '.claude', 'worktrees', 'tmp');
    await git.worktreeAdd(repo, { folder: wt, branch: 'tmp', createBranch: true, base: 'main', relative: true });
    writeFileSync(path.join(wt, 'dirty.txt'), 'x');
    await expect(git.worktreeRemove(repo, wt)).rejects.toBeInstanceOf(ConflictError);
    rmSync(path.join(wt, 'dirty.txt'));
    await git.worktreeRemove(repo, wt);
    expect(existsSync(wt)).toBe(false);
    expect(await git.localBranchExists(repo, 'tmp')).toBe(true);
  });

  it('gives a new branch no upstream, so a plain push can never target the base', async () => {
    g.addBareOrigin(repo, path.join(root, 'origin.git'));
    const wt = path.join(repo, '.claude', 'worktrees', 'nt');
    await git.worktreeAdd(repo, { folder: wt, branch: 'nt', createBranch: true, base: 'origin/main', relative: false });
    expect((await git.currentBranch(wt)).upstream).toBeNull();
  });
});
