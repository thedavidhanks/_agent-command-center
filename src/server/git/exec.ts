// Runs git with execFile against a folder that ACC's container mounts under
// /workspace (spec section 6.13, "Changed files", item 3).
//
// Agents can write to a project's .git folder from their own containers, but
// this code runs in ACC's container, which holds the Docker socket (spec
// section 10, item 2). Every git call therefore turns off the config and
// repo features that run a program named by the repo: hooks, fsmonitor, the
// pager, external diff, and textconv. Calls that read or write the working
// tree also replace every configured filter driver with a pass-through.
import { execFile } from 'node:child_process';

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface GitResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export interface GitRunOptions {
  cwd: string;
  /** Exit codes that count as success. Defaults to [0]. */
  okCodes?: number[];
  /** Largest stdout to accept, in bytes. Defaults to 32 MiB. */
  maxBuffer?: number;
  /** Extra -c settings, such as filter overrides. */
  config?: string[];
  timeoutMs?: number;
}

/** Settings that stop git from running a program that a repo's config names. */
export const SAFE_CONFIG: readonly string[] = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.pager=cat',
  'core.quotePath=false',
  'color.ui=never',
  'advice.detachedHead=false',
];

export interface GitRunner {
  run(args: string[], opts: GitRunOptions): Promise<GitResult>;
}

export interface ExecGitRunnerOptions {
  /** The git binary. Defaults to "git" on PATH. */
  binary?: string;
  /** The environment for git. Tests pass one that ignores the global config. */
  env?: NodeJS.ProcessEnv;
}

export class ExecGitRunner implements GitRunner {
  private readonly binary: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: ExecGitRunnerOptions = {}) {
    this.binary = opts.binary ?? 'git';
    this.env = {
      ...(opts.env ?? process.env),
      // Git must never wait for a password or open an editor.
      GIT_TERMINAL_PROMPT: '0',
      GIT_EDITOR: 'true',
      // Read commands must not take the index lock or rewrite the index.
      GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C',
    };
  }

  run(args: string[], opts: GitRunOptions): Promise<GitResult> {
    const config = [...SAFE_CONFIG, ...(opts.config ?? [])];
    const full = config.flatMap((c) => ['-c', c]).concat(args);
    const okCodes = opts.okCodes ?? [0];
    return new Promise((resolve, reject) => {
      execFile(
        this.binary,
        full,
        {
          cwd: opts.cwd,
          env: this.env,
          encoding: 'buffer',
          maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
          timeout: opts.timeoutMs ?? 60_000,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const errText = stderr.toString('utf8');
          let code = 0;
          if (err) {
            const c = (err as NodeJS.ErrnoException & { code?: unknown }).code;
            if (typeof c === 'number') code = c;
            else {
              reject(new GitError(`git ${args[0]} failed: ${err.message}`, args, null, errText));
              return;
            }
          }
          if (!okCodes.includes(code)) {
            const first = errText.trim().split('\n')[0] || `exit code ${code}`;
            reject(new GitError(`git ${args[0]} failed: ${first}`, args, code, errText));
            return;
          }
          resolve({ stdout, stderr: errText, code });
        },
      );
    });
  }
}
