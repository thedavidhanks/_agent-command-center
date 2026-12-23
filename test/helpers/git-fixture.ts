// Builds throwaway git repos under the system temp folder. Every git call
// uses a private global config, so Dave's own git settings never apply and
// no test touches a real repo.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ExecGitRunner } from '../../src/server/git/exec.js';

/** An environment that ignores the system and user git config. */
export function isolatedGitEnv(root: string): NodeJS.ProcessEnv {
  const configFile = path.join(root, '.test-gitconfig');
  writeFileSync(
    configFile,
    [
      '[user]',
      '\tname = ACC Test',
      '\temail = acc-test@example.invalid',
      '[init]',
      '\tdefaultBranch = main',
      '[commit]',
      '\tgpgsign = false',
      '[tag]',
      '\tgpgsign = false',
      '',
    ].join('\n'),
  );
  return {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: configFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: '2026-12-23T10:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-23T10:00:00Z',
  };
}

export interface GitFixture {
  env: NodeJS.ProcessEnv;
  runner: ExecGitRunner;
  /** Runs git and returns its trimmed stdout. */
  git(cwd: string, ...args: string[]): string;
  /** Writes files relative to dir, creating folders as needed. */
  write(dir: string, files: Record<string, string | Buffer>): void;
  /** Creates a repo on branch main with one commit that holds the files. */
  initRepo(dir: string, files: Record<string, string | Buffer>): void;
  /** Writes files and commits them in dir. */
  commit(dir: string, message: string, files: Record<string, string | Buffer>): string;
  /** Creates a bare repo, adds it as origin, pushes main, and sets origin/HEAD. */
  addBareOrigin(dir: string, bareDir: string): void;
}

export function makeGitFixture(root: string): GitFixture {
  const env = isolatedGitEnv(root);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (dir: string, files: Record<string, string | Buffer>) => {
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, content);
    }
  };
  const commit = (dir: string, message: string, files: Record<string, string | Buffer>) => {
    write(dir, files);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  return {
    env,
    runner: new ExecGitRunner({ env }),
    git,
    write,
    initRepo(dir, files) {
      mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
      commit(dir, 'Initial commit', files);
    },
    commit,
    addBareOrigin(dir, bareDir) {
      mkdirSync(bareDir, { recursive: true });
      git(bareDir, 'init', '-q', '--bare', '-b', 'main');
      git(dir, 'remote', 'add', 'origin', bareDir);
      git(dir, 'push', '-q', '-u', 'origin', 'main');
      git(dir, 'remote', 'set-head', 'origin', 'main');
    },
  };
}
