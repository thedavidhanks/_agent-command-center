// A read-only Asana REST client (spec section 6.10, items 8 and 10, and
// CLAUDE.md rule 7, "ACC never writes to Asana").
//
// The client can't write, by construction:
//   1. readOnlyFetch wraps the fetch function. It refuses every method other
//      than GET, and any request body, before the request leaves ACC.
//   2. The class has one network primitive, the private #get. Its public
//      methods are me, openTasks, and task, and each builds its path from a
//      fixed template.
//   3. Every gid in a path must be digits only, so a gid can't change the path.
//
// No error message and no log line ever includes the token or the
// Authorization header.
import type { AsanaTask, AsanaWorkspace } from '../../shared/asana.js';

/**
 * The part of fetch that the client uses. Node's global fetch fits it. The
 * body is typed as a string only so that the global fetch fits. The
 * read-only wrapper refuses any body at all.
 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | null; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export const ASANA_BASE_URL = 'https://app.asana.com/api/1.0';
export const ASANA_NOTES_MAX = 20000;
export const ASANA_MAX_PAGES = 5;
const DEFAULT_TIMEOUT_MS = 15000;
const GID = /^[0-9]{1,30}$/;

/** A request that would write to Asana. ACC refuses it before it leaves the app. */
export class AsanaWriteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AsanaWriteRefusedError';
  }
}

/** A failed Asana request. The message never includes the token. */
export class AsanaApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or 0 when ACC got no answer. */
    readonly status: number,
  ) {
    super(message);
    this.name = 'AsanaApiError';
  }
}

/** Asana answered 401 or 403. */
export class AsanaTokenRefusedError extends AsanaApiError {
  constructor(status: number) {
    super('The Asana token was refused. Save a new token on the settings page.', status);
    this.name = 'AsanaTokenRefusedError';
  }
}

/** Returns a fetch that sends only GET requests without a body. */
export function readOnlyFetch(f: FetchLike): FetchLike {
  return async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new AsanaWriteRefusedError(`ACC only reads Asana, so it refused a ${method} request.`);
    }
    // A null body means no body. Any other value counts as a body, even "".
    if (init.body !== undefined && init.body !== null) {
      throw new AsanaWriteRefusedError('ACC only reads Asana, so it refused a request with a body.');
    }
    return f(url, { headers: init.headers, signal: init.signal, method: 'GET' });
  };
}

export function isAsanaGid(v: unknown): v is string {
  return typeof v === 'string' && GID.test(v);
}

function assertGid(v: string, what: string): void {
  if (!isAsanaGid(v)) throw new AsanaApiError(`The ${what} must contain only digits.`, 400);
}

export interface AsanaClientOptions {
  token: string;
  fetch: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface AsanaMe {
  gid: string;
  name: string;
  email: string;
  workspaces: AsanaWorkspace[];
}

type Json = Record<string, unknown>;

function asObject(v: unknown): Json | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function toTask(raw: unknown): AsanaTask | null {
  const o = asObject(raw);
  if (!o || !isAsanaGid(o.gid)) return null;
  const url = str(o.permalink_url);
  const due = str(o.due_on);
  const workspace = asObject(o.workspace);
  const assignee = asObject(o.assignee);
  const task: AsanaTask = {
    gid: o.gid,
    name: str(o.name),
    notes: str(o.notes).slice(0, ASANA_NOTES_MAX),
    url: /^https:\/\//.test(url) ? url : '',
    dueOn: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null,
    workspaceGid: workspace && isAsanaGid(workspace.gid) ? workspace.gid : null,
  };
  if ('assignee' in o) task.assigneeGid = assignee && isAsanaGid(assignee.gid) ? assignee.gid : null;
  return task;
}

const TASK_FIELDS = 'name,notes,permalink_url,due_on,completed,workspace.gid';

export class AsanaClient {
  // True private fields, so the token never shows up in JSON.stringify or in
  // the prototype's property names.
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;

  constructor(opts: AsanaClientOptions) {
    this.#token = opts.token;
    this.#fetch = readOnlyFetch(opts.fetch);
    this.#baseUrl = (opts.baseUrl ?? ASANA_BASE_URL).replace(/\/+$/, '');
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The only network primitive. It sends a GET request and returns the parsed JSON body. */
  async #get(path: string, query: Record<string, string>): Promise<Json> {
    const qs = new URLSearchParams(query).toString();
    const url = `${this.#baseUrl}${path}${qs ? `?${qs}` : ''}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.#fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.#token}`, Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof AsanaWriteRefusedError) throw err;
      // The cause's message could quote the request, so the message names only the kind of failure.
      const timedOut = controller.signal.aborted;
      throw new AsanaApiError(timedOut ? 'Asana did not answer in time.' : 'ACC could not reach Asana.', 0);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 || res.status === 403) throw new AsanaTokenRefusedError(res.status);
    if (res.status === 404) throw new AsanaApiError('Asana found nothing at that ID, or the token cannot see it.', 404);
    if (res.status === 429) throw new AsanaApiError('Asana asked ACC to slow down. Try again in a minute.', 429);
    if (!res.ok) throw new AsanaApiError(`Asana answered with status ${res.status}.`, res.status);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AsanaApiError('Asana returned an answer that is not JSON.', res.status);
    }
    const o = asObject(body);
    if (!o) throw new AsanaApiError('Asana returned an answer that ACC does not understand.', res.status);
    return o;
  }

  /** The token's user and that user's workspaces. */
  async me(): Promise<AsanaMe> {
    const body = await this.#get('/users/me', { opt_fields: 'name,email,workspaces.name' });
    const data = asObject(body.data);
    if (!data || !isAsanaGid(data.gid)) throw new AsanaApiError('Asana returned a user that ACC does not understand.', 200);
    const workspaces: AsanaWorkspace[] = [];
    for (const w of Array.isArray(data.workspaces) ? data.workspaces : []) {
      const o = asObject(w);
      if (o && isAsanaGid(o.gid)) workspaces.push({ gid: o.gid, name: str(o.name) });
    }
    return { gid: data.gid, name: str(data.name), email: str(data.email), workspaces };
  }

  /** The open tasks assigned to the token's user in one workspace. It reads at most five pages of 100. */
  async openTasks(workspaceGid: string): Promise<AsanaTask[]> {
    assertGid(workspaceGid, 'workspace ID');
    const tasks: AsanaTask[] = [];
    let offset: string | null = null;
    for (let page = 0; page < ASANA_MAX_PAGES; page++) {
      const query: Record<string, string> = {
        assignee: 'me',
        workspace: workspaceGid,
        completed_since: 'now',
        limit: '100',
        opt_fields: TASK_FIELDS,
      };
      if (offset) query.offset = offset;
      const body = await this.#get('/tasks', query);
      for (const raw of Array.isArray(body.data) ? body.data : []) {
        const t = toTask(raw);
        if (t && asObject(raw)?.completed !== true) tasks.push(t);
      }
      const next = asObject(body.next_page);
      const nextOffset = next ? str(next.offset) : '';
      if (!nextOffset || nextOffset.length > 1000) break;
      offset = nextOffset;
    }
    return tasks;
  }

  /** One task, with its workspace and assignee. */
  async task(gid: string): Promise<AsanaTask> {
    assertGid(gid, 'Asana task ID');
    const body = await this.#get(`/tasks/${gid}`, { opt_fields: `${TASK_FIELDS},assignee.gid` });
    const t = toTask(body.data);
    if (!t) throw new AsanaApiError('Asana returned a task that ACC does not understand.', 200);
    return t;
  }
}
