// Runs git through "docker exec" into a project's own container, for a
// volume project (spec section 6.13; Dave's 2026-12-23 decision that volume
// projects get per-task branches, milestone M22).
//
// A volume project's files live only inside its own container's volume, so
// ACC's own container can never run plain execFile git against them
// (exec.ts's ExecGitRunner). This runner sends the same git command to the
// project's own runtime instead, through the CommandExecutor that already
// runs `gh` there for the task service (src/server/tasks/issues.ts,
// src/server/runtime/adapters.ts's RuntimeTaskAdapter). GitService itself
// stays exactly the same for both kinds of project; only the runner differs.
import type { Project } from '../../shared/types.js';
import type { CommandExecutor } from '../tasks/issues.js';
import { configPair, GitError, SAFE_CONFIG, type GitResult, type GitRunner, type GitRunOptions } from './exec.js';

/**
 * Settings that run.ts's local ExecGitRunner carries as environment
 * variables instead of "-c" settings. A container exec can't set the git
 * process's environment directly (docker only forwards a named variable from
 * the exec client's own environment), so this runner sets the same
 * protections with "-c" instead: a disabled editor and a quiet, scriptable
 * failure instead of a hang on a terminal prompt.
 */
const SAFE_ENV_AS_CONFIG: readonly string[] = ['core.editor=true'];

export class ContainerGitRunner implements GitRunner {
  constructor(
    private readonly executor: CommandExecutor,
    private readonly project: Project,
  ) {}

  async run(args: string[], opts: GitRunOptions): Promise<GitResult> {
    const config = [...SAFE_CONFIG, ...SAFE_ENV_AS_CONFIG, 'safe.directory=*', ...(opts.config ?? []).map((c) => configPair(c).join('='))];
    const argv = ['git', ...config.flatMap((c) => ['-c', c]), ...args];
    const r = await this.executor.run(this.project, argv, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    });
    const okCodes = opts.okCodes ?? [0];
    if (!okCodes.includes(r.exitCode)) {
      const first = r.stderr.trim().split('\n')[0] || `exit code ${r.exitCode}`;
      throw new GitError(`git ${args[0]} failed: ${first}`, args, r.exitCode, r.stderr);
    }
    // The executor returns text decoded as UTF-8. A blob that is really binary
    // never reaches a caller: GitService checks looksBinary first and refuses
    // it before anything reads this buffer as content.
    return { stdout: Buffer.from(r.stdout, 'utf8'), stderr: r.stderr, code: r.exitCode };
  }
}
