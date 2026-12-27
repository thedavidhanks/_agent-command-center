// The Claude Code hook that refuses a merge into main without a version bump.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HOOK = path.join(import.meta.dirname, '../.claude/hooks/require-version-bump.mjs');

describe('version bump hook', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  const commit = (version: string, lock = version) => {
    writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version }));
    writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ version: lock, packages: { '': { version: lock } } }));
    git('add', '.');
    git('commit', '-q', '--allow-empty', '-m', version);
  };
  const branch = (name: string, version: string, lock?: string) => {
    git('checkout', '-q', '-b', name, 'main');
    commit(version, lock);
    git('checkout', '-q', 'main');
  };
  const hook = (command: string, cwd = repo) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8' });
    return { code: r.status, err: r.stderr };
  };

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'acc-bump-'));
    git('init', '-q', '-b', 'main');
    commit('0.9.0');
    git('branch', 'old');
    git('remote', 'add', 'origin', '/nonexistent');
    branch('same', '0.9.0');
    branch('lower', '0.8.9');
    branch('higher', '0.10.0');
    branch('patch', '0.9.1');
    branch('major', '1.0.0');
    branch('skips-patch', '0.9.2');
    branch('skips-minor', '0.11.0');
    branch('minor-no-reset', '0.10.1');
    branch('major-no-reset', '1.9.0');
    branch('prerelease', '0.10.0-beta.1');
    branch('two-parts', '0.10');
    branch('leading-zero', '0.09.1');
    branch('badlock', '0.10.0', '0.9.0');
    git('update-ref', 'refs/remotes/origin/same', 'same');
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it.each([
    'git merge same',
    'git merge --no-ff -m "Merge it" same',
    'git merge lower',
    'git merge skips-patch',
    'git merge skips-minor',
    'git merge minor-no-reset',
    'git merge major-no-reset',
    'git merge prerelease',
    'git merge two-parts',
    'git merge leading-zero',
    'git merge badlock',
    'git merge higher same',
    'git checkout same && git checkout main && git merge same',
    'git pull origin same',
    'git merge "$BRANCH"',
    "bash -c 'git merge same'",
    'git status\ngit merge same 2>&1 | tail -3',
    "git merge --no-ff same -F - <<'EOF'\nMerge it\nEOF",
  ])('refuses: %s', (command) => {
    expect(hook(command).code).toBe(2);
  });

  it.each([
    'git merge higher',
    'git merge patch',
    'git merge major',
    'git merge --no-ff -m "git merge same" higher',
    'git merge old',
    'git merge --abort',
    'git pull',
    'git pull origin main',
    'git merge origin/main',
    'git checkout same && git merge main',
    'git switch -c new && git merge same',
    'git merge-base main same',
    'echo "git merge same"',
    "git commit -F - <<'EOF'\ngit merge same\nEOF",
  ])('allows: %s', (command) => {
    expect(hook(command)).toEqual({ code: 0, err: '' });
  });

  it('follows cd and git -C to the repo', () => {
    expect(hook(`git -C ${repo} merge same`, tmpdir()).code).toBe(2);
    expect(hook(`cd ${repo} && git merge same`, tmpdir()).code).toBe(2);
  });

  it('tells the agent both versions and how to raise them', () => {
    const { err } = hook('git merge same');
    expect(err).toContain('main is at 0.9.0');
    expect(err).toContain('0.9.1 (patch), 0.10.0 (minor), or 1.0.0 (major)');
    expect(err).toContain('npm version <patch|minor|major> --no-git-tag-version');
  });
});
