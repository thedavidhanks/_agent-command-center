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

/**
 * One git setting, as "key=value" or as a pair. Git ends the key of a `-c`
 * setting at the first "=", so a key that an agent can name, such as
 * `filter.a=b.clean`, must be a pair.
 */
export type ConfigEntry = string | readonly [key: string, value: string];

export function configPair(entry: ConfigEntry): readonly [string, string] {
  if (typeof entry !== 'string') return entry;
  const at = entry.indexOf('=');
  return [entry.slice(0, at), entry.slice(at + 1)];
}

/** Git's own hook events. New git versions also run a hook that the config names, and core.hooksPath does not stop that kind. */
const HOOK_EVENTS = ['reference-transaction', 'post-checkout', 'post-index-change', 'pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite', 'pre-auto-gc', 'pre-push'];

export interface GitRunOptions {
  cwd: string;
  /** Exit codes that count as success. Defaults to [0]. */
  okCodes?: number[];
  /** Largest stdout to accept, in bytes. Defaults to 32 MiB. */
  maxBuffer?: number;
  /** Extra settings, such as filter overrides. */
  config?: readonly ConfigEntry[];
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
  ...HOOK_EVENTS.map((e) => `hook.${e}.enabled=false`),
  // A commit can start garbage collection, which reads more of the repo's own settings.
  'gc.auto=0',
  'maintenance.auto=false',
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
      // A missing object must never make git contact a remote that the repo's config names.
      GIT_NO_LAZY_FETCH: '1',
      LC_ALL: 'C',
    };
  }

  run(args: string[], opts: GitRunOptions): Promise<GitResult> {
    const full = SAFE_CONFIG.flatMap((c) => ['-c', c]).concat(args);
    // Git reads these as exact keys and values. They win over the repo's own config, like -c.
    const env: NodeJS.ProcessEnv = { ...this.env };
    let n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
    for (const [key, value] of (opts.config ?? []).map(configPair)) {
      env[`GIT_CONFIG_KEY_${n}`] = key;
      env[`GIT_CONFIG_VALUE_${n}`] = value;
      n += 1;
    }
    if (n > 0) env.GIT_CONFIG_COUNT = String(n);
    const okCodes = opts.okCodes ?? [0];
    return new Promise((resolve, reject) => {
      execFile(
        this.binary,
        full,
        {
          cwd: opts.cwd,
          env,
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
            const first = /lazy fetching disabled/i.test(errText)
              ? 'this repo is a partial clone that lacks a needed file, and ACC never fetches missing files on its own. Use a full clone.'
              : errText.trim().split('\n')[0] || `exit code ${code}`;
            reject(new GitError(`git ${args[0]} failed: ${first}`, args, code, errText));
            return;
          }
          resolve({ stdout, stderr: errText, code });
        },
      );
    });
  }
}
