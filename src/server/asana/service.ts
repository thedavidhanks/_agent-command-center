// The Asana service (spec sections 6.10, items 8 to 10, and 6.13, item 1.2,
// and Phase 8 spec sections 5.1, item 2.4, and 5.3, item 4).
//
// 1. Each Asana account has one personal access token. The version 2 token
//    file in the data volume keeps them, keyed by account ID. The workspace is
//    not secret and lives in the accounts table.
// 2. Each project uses the workspace of its own Asana account. A project
//    without an Asana account has no Asana tasks.
// 3. ACC only reads Asana. The client refuses every request other than GET.
//
// Status codes that the routes send:
//   1. 400 means bad input, or a project without an Asana account.
//   2. 404 means a missing project or account, or an Asana task that the token
//      can't see.
//   3. 409 means the account has no token or no workspace yet, or Asana
//      refused the token. Dave fixes each of these on the Settings page.
//   4. 503 means ACC could not reach Asana, or Asana failed.
//
// No log line, error message, or response ever holds a token. Log lines name
// only the account ID and status codes.
import path from 'node:path';
import type { AsanaTask, AsanaTaskList, AsanaWorkspace } from '../../shared/asana.js';
import type { Project } from '../../shared/types.js';
import { displayNameOf, type AccountsStore, type AsanaAccount } from '../accounts/store.js';
import { ASANA_TOKEN_FILE, TokenFile, cleanToken } from '../accounts/token-file.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import type { AsanaTaskSource } from '../tasks/asana-source.js';
import { AsanaApiError, AsanaClient, AsanaTokenRefusedError, isAsanaGid, type FetchLike } from './client.js';

export interface AsanaServiceOptions {
  dataDir: string;
  fetch: FetchLike;
  projects: Pick<ProjectsStore, 'get'>;
  accounts: AccountsStore;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Replaces the Asana API address, for tests. */
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => Date;
}

/** Checks a token loosely. The message never quotes the token. */
export function validateAsanaToken(token: unknown): string {
  const t = cleanToken(token, 'Asana', 500);
  if (typeof t !== 'string') throw new InvalidInputError(t.problem);
  return t;
}

export function cleanGid(v: unknown, what: string): string {
  const t = typeof v === 'string' ? v.trim() : v;
  if (!isAsanaGid(t)) throw new InvalidInputError(`The ${what} must contain only digits.`);
  return t;
}

/** Turns a client error into an error that the routes map to a status code. */
function mapError(err: unknown): Error {
  if (err instanceof AsanaTokenRefusedError) return new ConflictError(err.message);
  if (err instanceof AsanaApiError) {
    if (err.status === 404) return new NotFoundError(err.message);
    if (err.status === 400) return new InvalidInputError(err.message);
    return new UnavailableError(err.message);
  }
  return err instanceof Error ? err : new Error('The Asana request failed.');
}

export class AsanaService implements AsanaTaskSource {
  readonly tokens: TokenFile;

  constructor(private readonly opts: AsanaServiceOptions) {
    this.tokens = new TokenFile(path.join(opts.dataDir, ASANA_TOKEN_FILE), opts.now);
  }

  private client(token: string): AsanaClient {
    return new AsanaClient({ token, fetch: this.opts.fetch, baseUrl: this.opts.baseUrl, timeoutMs: this.opts.timeoutMs });
  }

  /**
   * Calls /users/me with a token and lists its workspaces. It saves nothing.
   * The accounts service passes a new token here before it saves it.
   */
  async check(token: string): Promise<{ ok: boolean; message: string; workspaces: AsanaWorkspace[] }> {
    try {
      const me = await this.client(token).me();
      return { ok: true, message: me.name ? `Asana accepted the token for ${me.name}.` : 'Asana accepted the token.', workspaces: me.workspaces };
    } catch (err) {
      this.opts.log?.('Asana token check failed', { status: err instanceof AsanaApiError ? err.status : null });
      return { ok: false, message: err instanceof AsanaApiError ? err.message : 'The Asana token check failed.', workspaces: [] };
    }
  }

  private account(id: unknown): AsanaAccount {
    const a = typeof id === 'string' && id ? this.opts.accounts.get(id) : null;
    if (a?.kind !== 'asana') throw new NotFoundError('ACC has no Asana account with that ID.');
    return a;
  }

  private accountOf(project: Project): AsanaAccount {
    if (!project.asanaAccountId) {
      throw new InvalidInputError(`The project "${project.name}" has no Asana account. Pick one on the project's settings page first.`);
    }
    return this.account(project.asanaAccountId);
  }

  private access(account: AsanaAccount): { client: AsanaClient; workspace: AsanaWorkspace } {
    const token = this.tokens.get(account.id);
    if (!token) throw new ConflictError(`ACC has no token for the Asana account "${displayNameOf(account)}". Paste one on the Settings page, under Accounts.`);
    const { workspaceGid, workspaceName } = account.settings;
    if (!workspaceGid) throw new ConflictError(`The Asana account "${displayNameOf(account)}" has no workspace yet. Pick one on the Settings page, under Accounts.`);
    return { client: this.client(token), workspace: { gid: workspaceGid, name: workspaceName ?? '' } };
  }

  /** Runs one Asana call and logs only the account and the status code of a failure. */
  private async call<T>(account: AsanaAccount, what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.opts.log?.(`Asana ${what} failed`, { account: account.id, status: err instanceof AsanaApiError ? err.status : null });
      throw mapError(err);
    }
  }

  /** Dave's open tasks in one account's workspace. */
  async listTasks(accountId: unknown): Promise<AsanaTaskList> {
    const account = this.account(accountId);
    const { client, workspace } = this.access(account);
    const tasks = await this.call(account, 'task list', () => client.openTasks(workspace.gid));
    // Asana filters by workspace already. This check guards against a surprise.
    return { tasks: tasks.filter((t) => t.workspaceGid === null || t.workspaceGid === workspace.gid), workspace };
  }

  /** Dave's open tasks in the workspace of the project's Asana account (spec 6.10, item 8). */
  async listTasksForProject(projectId: number): Promise<AsanaTaskList> {
    const project = this.opts.projects.get(projectId);
    if (!project) throw new NotFoundError('Project not found.');
    return this.listTasks(this.accountOf(project).id);
  }

  /** One task for the task start form. It refuses a task from another workspace. */
  async getTaskForProject(project: Project, gid: string): Promise<AsanaTask> {
    const taskGid = cleanGid(gid, 'Asana task ID');
    const account = this.accountOf(project);
    const { client, workspace } = this.access(account);
    const task = await this.call(account, 'task lookup', () => client.task(taskGid));
    if (task.workspaceGid !== workspace.gid) {
      throw new InvalidInputError(
        `The Asana task belongs to a workspace other than the one of the account "${displayNameOf(account)}", so the project "${project.name}" can't use it.`,
      );
    }
    return task;
  }
}
