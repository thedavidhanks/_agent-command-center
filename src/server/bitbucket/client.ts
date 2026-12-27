// A small Bitbucket Cloud REST client (milestone M19, spec section 6.10).
//
// ACC uses Bitbucket for three things only. The account check tests the token,
// project creation creates one private repo after Dave confirms its exact
// name, and Add project lists the repos of the account's workspace. The client signs in with HTTP Basic auth, which Bitbucket's API tokens
// use with the Atlassian account email as the user name.
//
// No error message and no log line ever includes the token or the
// Authorization header. Under Vitest the context gives the client a fetch
// that refuses every call, unless a test injects a recording fake. A real
// call needs ACC_BITBUCKET_LIVE=1 on top of that.
import type { FetchLike } from '../asana/client.js';

export const BITBUCKET_API_URL = 'https://api.bitbucket.org/2.0';
/** The git user name that goes with a Bitbucket API token over https. */
export const BITBUCKET_GIT_USER = 'x-bitbucket-api-token-auth';
const TIMEOUT_MS = 20_000;
export const BITBUCKET_MAX_PAGES = 10;
const SLUG = /^[a-z0-9][a-z0-9_.-]{0,61}$/i;

/** A failed Bitbucket request. The message never includes the token. */
export class BitbucketApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or 0 when ACC got no answer. */
    readonly status: number,
  ) {
    super(message);
    this.name = 'BitbucketApiError';
  }
}

export interface BitbucketAuth {
  email: string;
  token: string;
}

export interface CreateRepoRequest {
  workspace: string;
  slug: string;
  projectKey: string | null;
  description: string;
}

/** The JSON body that creates a private git repo. The preview shows the same body. */
export function createRepoBody(req: Pick<CreateRepoRequest, 'projectKey' | 'description'>): Record<string, unknown> {
  const body: Record<string, unknown> = { scm: 'git', is_private: true };
  const description = req.description.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (description) body.description = description;
  if (req.projectKey) body.project = { key: req.projectKey };
  return body;
}

export function createRepoUrl(workspace: string, slug: string): string {
  if (!SLUG.test(workspace) || !SLUG.test(slug)) throw new BitbucketApiError('The workspace and the repo name may hold only letters, digits, ".", "-", and "_".', 400);
  return `${BITBUCKET_API_URL}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`;
}

export class BitbucketClient {
  constructor(
    private readonly fetchFn: FetchLike,
    private readonly auth: BitbucketAuth,
  ) {}

  private headers(): Record<string, string> {
    const basic = Buffer.from(`${this.auth.email}:${this.auth.token}`, 'utf8').toString('base64');
    return { Authorization: `Basic ${basic}`, Accept: 'application/json' };
  }

  private async request(method: 'GET' | 'POST', url: string, body?: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: body === undefined ? this.headers() : { ...this.headers(), 'Content-Type': 'application/json' },
        body: body === undefined ? null : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const what = (err as Error).name === 'AbortError' ? 'did not answer in time' : 'could not be reached';
      throw new BitbucketApiError(`Bitbucket ${what}.`, 0);
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) {
      throw new BitbucketApiError('Bitbucket refused the token. Check the token, its scopes, and the email of the account on the Settings page.', res.status);
    }
    if (!res.ok) {
      const msg = (data as { error?: { message?: unknown } } | null)?.error?.message;
      const detail = typeof msg === 'string' ? ` ${msg.slice(0, 300)}` : '';
      throw new BitbucketApiError(`Bitbucket answered ${res.status}.${detail}`, res.status);
    }
    return data;
  }

  /** The token's owner. The account check uses it. The username is null when Bitbucket leaves it out. */
  async me(): Promise<{ displayName: string; username: string | null }> {
    const data = (await this.request('GET', `${BITBUCKET_API_URL}/user`)) as { display_name?: unknown; nickname?: unknown; username?: unknown } | null;
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const username = text(data?.username) ?? text(data?.nickname);
    return { displayName: text(data?.display_name) ?? username ?? 'unknown', username };
  }

  /** Checks that the token can see the workspace. */
  async workspace(workspace: string): Promise<void> {
    if (!SLUG.test(workspace)) throw new BitbucketApiError('The workspace name is not valid.', 400);
    await this.request('GET', `${BITBUCKET_API_URL}/workspaces/${encodeURIComponent(workspace)}`);
  }

  /** The workspace's repos that the token can read, with the latest change first. */
  async repos(workspace: string): Promise<{ repos: { fullName: string; isPrivate: boolean }[]; truncated: boolean }> {
    if (!SLUG.test(workspace)) throw new BitbucketApiError('The workspace name is not valid.', 400);
    const repos: { fullName: string; isPrivate: boolean }[] = [];
    // ACC counts the pages itself, so the answer's "next" URL never decides where the token goes.
    for (let page = 1; page <= BITBUCKET_MAX_PAGES; page++) {
      const query = `pagelen=100&page=${page}&sort=-updated_on&fields=next,values.full_name,values.is_private`;
      const data = (await this.request('GET', `${BITBUCKET_API_URL}/repositories/${encodeURIComponent(workspace)}?${query}`)) as { values?: unknown; next?: unknown } | null;
      for (const v of Array.isArray(data?.values) ? (data.values as { full_name?: unknown; is_private?: unknown }[]) : []) {
        if (typeof v?.full_name === 'string') repos.push({ fullName: v.full_name, isPrivate: v.is_private !== false });
      }
      if (!data?.next) return { repos, truncated: false };
    }
    return { repos, truncated: true };
  }

  /** Creates one private repo. Bitbucket answers 400 when the repo exists. */
  async createRepo(req: CreateRepoRequest): Promise<{ fullName: string }> {
    const data = (await this.request('POST', createRepoUrl(req.workspace, req.slug), createRepoBody(req))) as { full_name?: unknown } | null;
    return { fullName: typeof data?.full_name === 'string' ? data.full_name : `${req.workspace}/${req.slug}` };
  }
}
