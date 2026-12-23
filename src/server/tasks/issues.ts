// Open GitHub issues for the task start form (spec section 6.13, item 1.3).
//
// The issue list comes from "gh issue list" in the project's runtime, under
// the project's GitHub account (spec section 6.10). The runtime manager (M2)
// runs commands in a runtime. Until it merges, the command runs through the
// small CommandExecutor interface, and the default executor reports that the
// runtime is not ready. ACC never runs gh in its own container for a project,
// because that could use the wrong GitHub account (anti-goal 1).
import type { GitHubIssue } from '../../shared/tasks.js';
import type { Project } from '../../shared/types.js';
import { UnavailableError } from '../git/errors.js';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandExecutorOptions {
  /** Overrides the project folder. Milestone M22 uses this for a task's worktree. */
  cwd?: string;
  timeoutMs?: number;
  /** Text for the command's stdin. */
  input?: string;
  /** Passed as `-e NAME` without a value, so values stay off the command line (spike 3). */
  env?: Record<string, string>;
}

export interface CommandExecutor {
  /** Runs argv in the project's runtime, in the project folder unless opts.cwd overrides it. */
  run(project: Project, argv: string[], opts?: CommandExecutorOptions): Promise<CommandResult>;
}

export class UnavailableExecutor implements CommandExecutor {
  async run(): Promise<CommandResult> {
    throw new UnavailableError("ACC lists issues with gh inside the project's runtime, and the runtime manager is not ready yet.");
  }
}

export interface IssueSource {
  listOpenIssues(project: Project): Promise<GitHubIssue[]>;
}

export const GH_ISSUE_ARGS = ['gh', 'issue', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,body,url'];

/** True when the project's remote is on GitHub. */
export function isGitHubProject(project: Project): boolean {
  return /github\.com[:/]/i.test(project.gitRemote ?? '');
}

export function parseIssues(json: string): GitHubIssue[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new UnavailableError('gh returned output that is not JSON.');
  }
  if (!Array.isArray(data)) throw new UnavailableError('gh returned something other than a list.');
  const issues: GitHubIssue[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const { number, title, body, url } = item as Record<string, unknown>;
    if (typeof number !== 'number' || !Number.isInteger(number) || typeof title !== 'string') continue;
    issues.push({
      number,
      title,
      body: typeof body === 'string' ? body : '',
      url: typeof url === 'string' && /^https:\/\//.test(url) ? url : '',
    });
  }
  return issues;
}

export class GhIssueSource implements IssueSource {
  constructor(private readonly executor: CommandExecutor) {}

  async listOpenIssues(project: Project): Promise<GitHubIssue[]> {
    if (!isGitHubProject(project)) return [];
    const r = await this.executor.run(project, GH_ISSUE_ARGS);
    if (r.exitCode !== 0) {
      const first = r.stderr.trim().split('\n')[0] || `exit code ${r.exitCode}`;
      throw new UnavailableError(`gh issue list failed: ${first}`);
    }
    return parseIssues(r.stdout);
  }
}
