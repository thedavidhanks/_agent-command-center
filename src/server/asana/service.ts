// The Asana service (spec sections 6.10, items 8 to 10, and 6.13, item 1.2).
//
// 1. Dave saves one personal access token for each account, work and
//    personal. The token store keeps them in a file in the data volume.
// 2. Each project uses the Asana workspace that matches its account. A project
//    with the account "none" has no Asana workspace.
// 3. ACC only reads Asana. The client refuses every request other than GET.
//
// Status codes that the routes send:
//   1. 400 means bad input, or a project whose account is "none".
//   2. 404 means a missing project, or an Asana task that the token can't see.
//   3. 409 means the account has no token or no workspace yet, or Asana
//      refused the token. Dave fixes each of these on the settings page.
//   4. 503 means ACC could not reach Asana, or Asana failed.
//
// No log line, error message, or response ever holds a token. Log lines name
// only the account and status codes.
import {
  ASANA_ACCOUNTS,
  type AsanaAccount,
  type AsanaAccountStatus,
  type AsanaSaveResult,
  type AsanaTask,
  type AsanaTaskList,
  type AsanaTestResult,
  type AsanaWorkspace,
} from '../../shared/asana.js';
import type { Project } from '../../shared/types.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import type { AsanaTaskSource } from '../tasks/asana-source.js';
import { AsanaApiError, AsanaClient, AsanaTokenRefusedError, isAsanaGid, type AsanaMe, type FetchLike } from './client.js';
import { AsanaTokenStore, type AsanaTokenRecord } from './tokens.js';

export interface AsanaServiceOptions {
  dataDir: string;
  fetch: FetchLike;
  projects: Pick<ProjectsStore, 'get'>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Replaces the Asana API address, for tests. */
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => Date;
}

/** Checks an account name from a request. */
export function parseAsanaAccount(v: unknown): AsanaAccount {
  if (typeof v === 'string' && (ASANA_ACCOUNTS as readonly string[]).includes(v)) return v as AsanaAccount;
  if (v === 'none') {
    throw new InvalidInputError('The account "none" has no Asana workspace. Use "work" or "personal".');
  }
  throw new InvalidInputError('The account must be "work" or "personal".');
}

function cleanGid(v: unknown, what: string): string {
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
  private readonly tokens: AsanaTokenStore;
  private readonly now: () => Date;

  constructor(private readonly opts: AsanaServiceOptions) {
    this.now = opts.now ?? (() => new Date());
    this.tokens = new AsanaTokenStore(opts.dataDir, this.now);
  }

  /** The token file's path, for tests and for the docs. */
  get tokenFile(): string {
    return this.tokens.file;
  }

  private log(msg: string, extra?: Record<string, unknown>): void {
    this.opts.log?.(msg, extra);
  }

  private client(token: string): AsanaClient {
    return new AsanaClient({ token, fetch: this.opts.fetch, baseUrl: this.opts.baseUrl, timeoutMs: this.opts.timeoutMs });
  }

  /** Runs one Asana call and logs only the account and the status code of a failure. */
  private async call<T>(account: AsanaAccount, what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const status = err instanceof AsanaApiError ? err.status : null;
      this.log(`Asana ${what} failed`, { account, status });
      throw mapError(err);
    }
  }

  // ---- Settings ---------------------------------------------------------------

  /** Every account's settings. It never returns a token. */
  status(): AsanaAccountStatus[] {
    return this.tokens.status();
  }

  private accountStatus(account: AsanaAccount): AsanaAccountStatus {
    return this.status().find((s) => s.account === account)!;
  }

  /** Calls /users/me and records the result as the account's last test. */
  private async runTest(account: AsanaAccount, token: string): Promise<{ me: AsanaMe | null; message: string }> {
    let me: AsanaMe | null = null;
    let message: string;
    try {
      me = await this.client(token).me();
      message = me.name ? `Asana accepted the token for ${me.name}.` : 'Asana accepted the token.';
      this.log('Asana token test passed', { account });
    } catch (err) {
      const status = err instanceof AsanaApiError ? err.status : null;
      this.log('Asana token test failed', { account, status });
      message = err instanceof AsanaApiError ? err.message : 'The Asana token test failed.';
    }
    this.tokens.setLastTest(account, { ok: me !== null, at: this.now().toISOString(), message });
    return { me, message };
  }

  /**
   * Saves the account's token and then tests it. Without a workspace ID, a
   * user with exactly one workspace gets that workspace. A user with several
   * gets the list back, so that Dave can pick one.
   */
  async saveToken(account: AsanaAccount, token: string, workspaceGid?: string | null): Promise<AsanaSaveResult> {
    const wanted = workspaceGid === undefined || workspaceGid === null || workspaceGid === '' ? null : cleanGid(workspaceGid, 'workspace ID');
    const previous = this.tokens.get(account);
    const rec = this.tokens.save(account, { token, workspaceGid: wanted });
    this.log('Asana token saved', { account });

    const { me } = await this.runTest(account, rec.token);
    const workspaces = me?.workspaces ?? [];
    if (me) {
      if (wanted) {
        const ws = workspaces.find((w) => w.gid === wanted);
        if (!ws) {
          this.tokens.setWorkspace(account, null, null);
          throw new InvalidInputError(
            `The token's Asana user has no workspace with the ID ${wanted}. ACC saved the token. Pick one of the user's workspaces.`,
          );
        }
        this.tokens.setWorkspace(account, ws.gid, ws.name);
      } else if (workspaces.length === 1) {
        this.tokens.setWorkspace(account, workspaces[0]!.gid, workspaces[0]!.name);
      } else {
        // Keep the earlier workspace when the new token's user still has it.
        const keep = previous?.workspaceGid ? workspaces.find((w) => w.gid === previous.workspaceGid) : undefined;
        if (keep) this.tokens.setWorkspace(account, keep.gid, keep.name);
      }
    } else if (!wanted && previous?.workspaceGid) {
      // The test failed, so ACC can't check the workspaces. It keeps the earlier
      // workspace, which suits a new token for the same user while Asana is down.
      this.tokens.setWorkspace(account, previous.workspaceGid, previous.workspaceName);
    }
    return { account: this.accountStatus(account), workspaces };
  }

  /** Sets the account's workspace after checking that the token's user has it. */
  async setWorkspace(account: AsanaAccount, workspaceGid: string): Promise<AsanaSaveResult> {
    const gid = cleanGid(workspaceGid, 'workspace ID');
    const rec = this.requireToken(account);
    const { me, message } = await this.runTest(account, rec.token);
    if (!me) throw new UnavailableError(`ACC could not check the workspace. ${message}`);
    const ws = me.workspaces.find((w) => w.gid === gid);
    if (!ws) throw new InvalidInputError(`The token's Asana user has no workspace with the ID ${gid}.`);
    this.tokens.setWorkspace(account, ws.gid, ws.name);
    this.log('Asana workspace set', { account });
    return { account: this.accountStatus(account), workspaces: me.workspaces };
  }

  /** Tests the saved token. A missing token is a failed test, not an error. */
  async test(account: AsanaAccount): Promise<AsanaTestResult> {
    const rec = this.tokens.get(account);
    if (!rec) {
      return { ok: false, userName: null, workspaces: [], message: `No Asana token is saved for the ${account} account.` };
    }
    const { me, message } = await this.runTest(account, rec.token);
    if (!me) return { ok: false, userName: null, workspaces: [], message };
    let full = message;
    if (rec.workspaceGid && !me.workspaces.some((w) => w.gid === rec.workspaceGid)) {
      full += ` The token's user no longer has the workspace "${rec.workspaceName ?? rec.workspaceGid}". Pick another one.`;
    } else if (!rec.workspaceGid) {
      full += ' Pick a workspace for this account.';
    }
    return { ok: true, userName: me.name || null, workspaces: me.workspaces, message: full };
  }

  /** Removes the account's token. It returns false when there was none. */
  removeToken(account: AsanaAccount): boolean {
    const removed = this.tokens.remove(account);
    if (removed) this.log('Asana token removed', { account });
    return removed;
  }

  // ---- Reading tasks ----------------------------------------------------------

  private requireToken(account: AsanaAccount): AsanaTokenRecord {
    const rec = this.tokens.get(account);
    if (!rec) {
      throw new ConflictError(`No Asana token is saved for the ${account} account. Save one on the settings page.`);
    }
    return rec;
  }

  private requireWorkspace(account: AsanaAccount): { rec: AsanaTokenRecord; workspace: AsanaWorkspace } {
    const rec = this.requireToken(account);
    if (!rec.workspaceGid) {
      throw new ConflictError(`The ${account} account has no Asana workspace yet. Pick one on the settings page.`);
    }
    return { rec, workspace: { gid: rec.workspaceGid, name: rec.workspaceName ?? '' } };
  }

  private accountOf(project: Project): AsanaAccount {
    if (project.account === 'none') {
      throw new InvalidInputError(
        `The project "${project.name}" has the account "none", so it has no Asana workspace. Set its account to work or personal first.`,
      );
    }
    return parseAsanaAccount(project.account);
  }

  /** Dave's open tasks in the account's workspace. */
  async listTasks(account: AsanaAccount): Promise<AsanaTaskList> {
    const { rec, workspace } = this.requireWorkspace(account);
    const tasks = await this.call(account, 'task list', () => this.client(rec.token).openTasks(workspace.gid));
    // Asana filters by workspace already. This check guards against a surprise.
    return { tasks: tasks.filter((t) => t.workspaceGid === null || t.workspaceGid === workspace.gid), workspace };
  }

  /** Dave's open tasks in the workspace that matches the project's account (spec 6.10, item 8). */
  async listTasksForProject(projectId: number): Promise<AsanaTaskList> {
    const project = this.opts.projects.get(projectId);
    if (!project) throw new NotFoundError('Project not found.');
    return this.listTasks(this.accountOf(project));
  }

  /** One task for the task start form. It refuses a task from another workspace. */
  async getTaskForProject(project: Project, gid: string): Promise<AsanaTask> {
    const taskGid = cleanGid(gid, 'Asana task ID');
    const account = this.accountOf(project);
    const { rec, workspace } = this.requireWorkspace(account);
    const task = await this.call(account, 'task lookup', () => this.client(rec.token).task(taskGid));
    if (task.workspaceGid !== workspace.gid) {
      throw new InvalidInputError(
        `The Asana task belongs to a workspace other than the ${account} workspace, so the project "${project.name}" can't use it.`,
      );
    }
    return task;
  }
}
