// Executors for the outside actions of project creation (spec section 6.11,
// items 5 and 6).
//
// Creation reaches three outside systems: the NAS over SSH, GitHub through
// gh, and a remote through git push. Each one sits behind a small interface,
// so tests inject fakes and record the exact commands. Under Vitest the
// context uses refusing executors unless a test injects its own, so a test
// can never create a repo or push by accident.
//
// ACC's own container runs these commands. For GitHub it reads only the
// chosen account's token with `gh auth token --user <login>` and passes it as
// GH_TOKEN, so the other account is never used (anti-goal 1). The token never
// appears on a command line or in a log.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { gitAuthConfig, type GitAuth } from './git-auth.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SshTarget {
  host: string;
  user: string;
  port: number;
  /** The private key file. */
  keyPath: string;
}

export interface SshExecutor {
  /** Runs one shell command on the NAS. The remote shell parses `command`, so callers must quote every value. */
  run(target: SshTarget, command: string, opts?: { timeoutMs?: number }): Promise<ExecResult>;
}

export interface GitHubExecutor {
  /** Runs a gh command (argv[0] is "gh") as the given GitHub login. */
  run(login: string, argv: string[]): Promise<ExecResult>;
}

export interface PushRequest {
  projectDir: string;
  remoteKind: 'nas' | 'github' | 'bitbucket';
  branch: string;
  /** The GitHub login for a GitHub remote. */
  githubLogin: string | null;
  /** The Bitbucket account whose credentials the push uses, for a Bitbucket remote. */
  bitbucketAccountId?: string | null;
  /** The key for a NAS remote. */
  sshKeyPath: string | null;
}

export interface PushExecutor {
  /** Pushes a created project's first commit to origin and sets its upstream (spec 6.11, item 6). Later NAS pushes use NasGitExecutor. */
  push(req: PushRequest): Promise<ExecResult & { argv: string[] }>;
}

export interface NasGitExecutor {
  /** Runs one git command that reaches the NAS. `gitDir` is ACC's own clean repo, never a project's (nas-projects/clean-repo.ts). */
  run(req: { gitDir: string; keyPath: string; args: string[]; timeoutMs: number }): Promise<ExecResult>;
}

export class ExecutorRefusedError extends Error {
  constructor(what: string) {
    super(`${what} is turned off in tests. A test must inject a fake executor.`);
    this.name = 'ExecutorRefusedError';
  }
}

/** Refuses every command. Under Vitest the context uses these unless a test injects fakes. */
export const refusingSsh: SshExecutor = {
  run: async () => {
    throw new ExecutorRefusedError('SSH to the NAS');
  },
};
export const refusingGitHub: GitHubExecutor = {
  run: async () => {
    throw new ExecutorRefusedError('The GitHub CLI');
  },
};
export const refusingPush: PushExecutor = {
  push: async () => {
    throw new ExecutorRefusedError('git push');
  },
};

export const refusingNasGit: NasGitExecutor = {
  run: async () => {
    throw new ExecutorRefusedError('Git access to the NAS');
  },
};

/** Quotes one word for a POSIX shell. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export function run(
  file: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        const code = e ? (typeof e.code === 'number' ? e.code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (e ? e.message : '')) });
      },
    );
  });
}

/** The name ACC gives its own known-hosts file, kept next to the NAS key (milestone M23). */
export const NAS_KNOWN_HOSTS_NAME = 'acc_known_hosts';

/** The known-hosts file ACC keeps next to a given key file. */
export function knownHostsPathFor(keyPath: string): string {
  return path.join(path.dirname(keyPath), NAS_KNOWN_HOSTS_NAME);
}

/**
 * SSH options that never prompt and that trust only the host key Dave pinned
 * in Settings (milestone M23, spec section 12, item 73). `StrictHostKeyChecking=yes`
 * refuses any host key that is not already in that file, including the first
 * one ever seen, so a changed or unpinned key fails instead of being
 * accepted silently.
 */
export function sshOptions(keyPath: string): string[] {
  return [
    '-i',
    keyPath,
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${knownHostsPathFor(keyPath)}`,
    '-o',
    'ConnectTimeout=10',
  ];
}

/** Runs ssh with ACC's key. */
export class OpenSshExecutor implements SshExecutor {
  run(target: SshTarget, command: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    const args = [...sshOptions(target.keyPath), '-p', String(target.port), `${target.user}@${target.host}`, '--', command];
    return run('ssh', args, { timeoutMs: opts.timeoutMs ?? 30_000 });
  }
}

/** Reads one account's token from ACC's gh-config volume. The token stays in memory. */
export async function ghToken(login: string): Promise<string> {
  const res = await run('gh', ['auth', 'token', '--user', login], { timeoutMs: 15_000 });
  const token = res.stdout.trim();
  if (res.code !== 0 || !token) {
    throw new Error(`ACC could not read the GitHub token for ${login}. Sign in to that account with gh in ACC's container.`);
  }
  return token;
}

/** Runs gh as one account, with that account's token in GH_TOKEN. */
export class GhCliExecutor implements GitHubExecutor {
  async run(login: string, argv: string[]): Promise<ExecResult> {
    if (argv[0] !== 'gh') throw new Error('The GitHub executor runs only gh.');
    const token = await ghToken(login);
    return run('gh', argv.slice(1), { env: { ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: '1' }, timeoutMs: 60_000 });
  }
}

/** Pushes with ACC's own git. A Bitbucket push reads the token of the project's own account (milestone M19). */
export class GitPushExecutor implements PushExecutor {
  constructor(private readonly bitbucket: (accountId: string) => { username: string; token: string } | null = () => null) {}

  async push(req: PushRequest): Promise<ExecResult & { argv: string[] }> {
    const argv = ['git', 'push', '-u', 'origin', req.branch];
    let auth: GitAuth;
    if (req.remoteKind === 'nas') {
      if (!req.sshKeyPath) throw new Error('A NAS push needs ACC\'s SSH key.');
      auth = { kind: 'nas', keyPath: req.sshKeyPath };
    } else if (req.remoteKind === 'bitbucket') {
      const creds = req.bitbucketAccountId ? this.bitbucket(req.bitbucketAccountId) : null;
      if (!creds) throw new Error('A Bitbucket push needs the token of the project\'s Bitbucket account.');
      auth = { kind: 'bitbucket', username: creds.username, token: creds.token };
    } else {
      if (!req.githubLogin) throw new Error('A GitHub push needs the account login.');
      auth = { kind: 'github', token: await ghToken(req.githubLogin) };
    }
    const { config, env } = gitAuthConfig(auth);
    const res = await run('git', [...config, ...argv.slice(1)], { env, cwd: req.projectDir, timeoutMs: 120_000 });
    return { ...res, argv };
  }
}

/** Runs git against the NAS with ACC's key and the host key that Dave trusted. */
export class SshNasGitExecutor implements NasGitExecutor {
  constructor(private readonly baseEnv: NodeJS.ProcessEnv = process.env) {}

  run(req: { gitDir: string; keyPath: string; args: string[]; timeoutMs: number }): Promise<ExecResult> {
    const { config, env } = gitAuthConfig({ kind: 'nas', keyPath: req.keyPath }, this.baseEnv);
    return run('git', [...config, ...req.args], { env, cwd: req.gitDir, timeoutMs: req.timeoutMs });
  }
}
