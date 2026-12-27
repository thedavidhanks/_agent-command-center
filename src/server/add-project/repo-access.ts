// What an account can clone (Phase 8 spec section 2, items 17 and 18).
//
//   1. list() names the repos in the account's own space: the repos that a
//      GitHub login owns, the repos of a Bitbucket account's workspace, or the
//      bare repos in a NAS account's base path.
//   2. check() asks the git host whether the clone would be allowed to read
//      the repo. For GitHub and Bitbucket it sends the first request of a git
//      clone and stops at the status code. For a NAS it looks for the bare
//      repo over SSH.
//
// Both only read. A token goes only to its own service, in a header. No
// message and no log line includes it. A redirect to another host drops the
// header, because fetch removes it.
import type { AccountRepoList } from '../../shared/add-project.js';
import { KIND_NAMES } from '../../shared/account-model.js';
import type { TokenReader } from '../accounts/gh-volumes.js';
import { displayNameOf, type GitHubAccount, type VcAccount } from '../accounts/store.js';
import type { FetchLike } from '../asana/client.js';
import { BitbucketApiError } from '../bitbucket/client.js';
import type { BitbucketService } from '../bitbucket/service.js';
import type { NasService } from '../creation/nas.js';
import { ConflictError, UnavailableError } from '../git/errors.js';
import type { ParsedCloneUrl } from './clone-url.js';
import type { CloneSecret } from './volumes.js';

export const GITHUB_API_URL = 'https://api.github.com';
const GITHUB_MAX_PAGES = 10;
const TIMEOUT_MS = 15_000;

/** Refuses every call. Under Vitest the context uses it unless a test injects a fake. */
export const refusingRepoFetch: FetchLike = async () => {
  throw new Error('Tests must inject repoFetch. ACC never calls a git host from a test.');
};

export interface RepoAccessDeps {
  fetch: FetchLike;
  bitbucket: BitbucketService;
  nas: NasService;
  ghToken: TokenReader;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** A problem stops the clone. A warning means that ACC could not find out. */
export interface AccessResult {
  problem: string | null;
  warning: string | null;
}

const FINE: AccessResult = { problem: null, warning: null };

export class RepoAccess {
  constructor(private readonly d: RepoAccessDeps) {}

  /** Sends one GET and stops after the status, unless `body` asks for the JSON. */
  private async get(url: string, headers: Record<string, string>, body = false): Promise<{ status: number; data: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await this.d.fetch(url, { method: 'GET', headers, signal: controller.signal });
      return { status: res.status, data: body ? await res.json().catch(() => null) : null };
    } finally {
      clearTimeout(timer);
      // An unread body would keep the connection busy.
      if (!body) controller.abort();
    }
  }

  // ---- The list ------------------------------------------------------------------

  async list(account: VcAccount): Promise<AccountRepoList> {
    if (account.kind === 'github') return this.githubRepos(account);
    if (account.kind === 'bitbucket') {
      try {
        const { repos, truncated } = await this.d.bitbucket.repos(account);
        return {
          repos: repos.map((r) => ({ name: r.fullName, url: `https://bitbucket.org/${r.fullName}.git`, isPrivate: r.isPrivate })),
          place: `the Bitbucket workspace ${account.settings.workspace}`,
          truncated,
        };
      } catch (err) {
        if (err instanceof BitbucketApiError) throw new UnavailableError(`ACC could not list the repos. ${err.message}`);
        throw err;
      }
    }
    const nas = this.d.nas.for(account);
    let names: string[];
    try {
      names = await nas.listRepos();
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      throw new UnavailableError(`ACC could not list the repos on ${account.settings.host}. ${(err as Error).message}`);
    }
    return {
      repos: names.map((n) => ({ name: n.replace(/\.git$/i, ''), url: nas.repoUrl(n), isPrivate: null })),
      place: `the folder ${account.settings.basePath} on ${account.settings.host}`,
      truncated: false,
    };
  }

  private async githubRepos(account: GitHubAccount): Promise<AccountRepoList> {
    const token = await this.d.ghToken(account.identifier).catch((err: unknown) => {
      throw new UnavailableError((err as Error).message);
    });
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'agent-command-center' };
    const out: AccountRepoList = { repos: [], place: `the GitHub login ${account.identifier}`, truncated: false };
    for (let page = 1; page <= GITHUB_MAX_PAGES; page++) {
      let res: { status: number; data: unknown };
      try {
        res = await this.get(`${GITHUB_API_URL}/user/repos?affiliation=owner&sort=pushed&per_page=100&page=${page}`, headers, true);
      } catch (err) {
        this.d.log?.('add: listing GitHub repos failed', { error: (err as Error).message });
        throw new UnavailableError('ACC could not list the repos, because GitHub could not be reached.');
      }
      if (res.status !== 200 || !Array.isArray(res.data)) {
        const why = res.status === 401 ? 'GitHub refused the token. Check the account on the Settings page.' : `GitHub answered ${res.status}.`;
        throw new UnavailableError(`ACC could not list the repos. ${why}`);
      }
      for (const r of res.data as { full_name?: unknown; private?: unknown }[]) {
        if (typeof r?.full_name === 'string') out.repos.push({ name: r.full_name, url: `https://github.com/${r.full_name}.git`, isPrivate: r.private !== false });
      }
      if (res.data.length < 100) return out;
    }
    return { ...out, truncated: true };
  }

  // ---- The check -----------------------------------------------------------------

  /** Whether the clone can read the repo. It asks only GitHub, Bitbucket, and the account's own NAS. */
  async check(p: ParsedCloneUrl, account: VcAccount | null, secret: () => Promise<CloneSecret>): Promise<AccessResult> {
    if (p.provider === 'nas' && account?.kind === 'nas') return this.checkNas(p, account);
    if (p.provider !== 'github' && p.provider !== 'bitbucket') return FINE;

    const host = KIND_NAMES[p.provider];
    const headers: Record<string, string> = { 'User-Agent': 'git/2.0 (agent-command-center)', 'Git-Protocol': 'version=2' };
    try {
      const s = await secret();
      if (s.kind === 'token') headers.Authorization = `Basic ${Buffer.from(`${s.username}:${s.token}`, 'utf8').toString('base64')}`;
    } catch (err) {
      return { problem: (err as Error).message, warning: null };
    }
    let status: number;
    try {
      ({ status } = await this.get(`${p.url.replace(/\/+$/, '')}/info/refs?service=git-upload-pack`, headers));
    } catch (err) {
      this.d.log?.('add: the access check failed', { host: p.host, error: (err as Error).message });
      return { problem: null, warning: `ACC could not reach ${host} to check that it can read this repo. The clone may fail.` };
    }
    if (status === 200) return FINE;
    if (status === 401 || status === 403 || status === 404) {
      const repo = p.path.replace(/\.git\/*$/i, '');
      return {
        problem: account
          ? `The account "${displayNameOf(account)}" can't read ${repo} on ${host}. Check the repo's name, that this account has access to it, and that the account's token may read repos. Otherwise, pick another account.`
          : `${host} has no public repo named ${repo}. If the repo is private, pick an account that can read it.`,
        warning: null,
      };
    }
    return { problem: null, warning: `${host} answered ${status} when ACC checked that it can read this repo. The clone may fail.` };
  }

  private async checkNas(p: ParsedCloneUrl, account: Extract<VcAccount, { kind: 'nas' }>): Promise<AccessResult> {
    // ssh://host/path is absolute. In the short host:path form, a path without a leading slash starts in the home folder.
    const absolute = p.url.startsWith('ssh://') || p.url.includes(':/');
    const repoPath = `${absolute ? '/' : ''}${p.path}`;
    try {
      const found = await this.d.nas.for(account).hasRepo(repoPath);
      if (found === false) return { problem: `The NAS account "${displayNameOf(account)}" found no git repo at ${repoPath} on ${p.host}.`, warning: null };
      if (found) return FINE;
    } catch (err) {
      // The clone checks the host key again and refuses a wrong one.
      if (err instanceof ConflictError) return { problem: err.message, warning: null };
      this.d.log?.('add: the access check failed', { host: p.host, error: (err as Error).message });
    }
    return { problem: null, warning: `ACC could not check that ${p.host} has this repo. The clone may fail.` };
  }
}
