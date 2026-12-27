// Bitbucket for each account: the check, repo creation, and git credentials
// (milestone M19, spec sections 6.10 and 6.11, and Phase 8 spec section 5.3,
// item 2).
//
// The tokens live in the version 2 token file in the data folder, keyed by
// account ID. They never go into SQLite and never leave the server. The email,
// workspace, and project key are not secret and live in the accounts table.
import path from 'node:path';
import type { FetchLike } from '../asana/client.js';
import type { AccountsStore, BitbucketAccount } from '../accounts/store.js';
import { BITBUCKET_FILE, TokenFile, cleanToken } from '../accounts/token-file.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import { BITBUCKET_GIT_USER, BitbucketApiError, BitbucketClient, type CreateRepoRequest } from './client.js';

export interface BitbucketServiceDeps {
  dataDir: string;
  accounts: AccountsStore;
  fetch: FetchLike;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Refuses every call. Under Vitest the context uses it unless a test injects a fake or ACC_BITBUCKET_LIVE=1 is set. */
export const refusingBitbucketFetch: FetchLike = async () => {
  throw new Error('Tests must inject bitbucketFetch. ACC never calls Bitbucket from a test without ACC_BITBUCKET_LIVE=1.');
};

/** Checks a token loosely. The message never quotes the token. */
export function validateBitbucketToken(token: unknown): string {
  const t = cleanToken(token, 'Bitbucket', 1000);
  if (typeof t !== 'string') throw new InvalidInputError(t.problem);
  return t;
}

/** A workspace ID, as it appears in bitbucket.org/<workspace>/<repo>. */
export function validateWorkspace(v: unknown): string {
  const w = typeof v === 'string' ? v.trim() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,61}$/i.test(w)) {
    throw new InvalidInputError('The Bitbucket workspace may hold only letters, digits, "-", and "_", as in bitbucket.org/<workspace>.');
  }
  return w;
}

export function validateProjectKey(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const k = typeof v === 'string' ? v.trim() : '';
  if (!k) return null;
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) throw new InvalidInputError('The Bitbucket project key may hold only letters, digits, and "_", and it starts with a letter.');
  return k.toUpperCase();
}

export function validateEmail(v: unknown): string {
  const e = typeof v === 'string' ? v.trim() : '';
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new InvalidInputError('Type the email address of the Atlassian account that owns the token.');
  return e;
}

const NO_TOKEN = 'ACC has no Bitbucket token for this account. Paste one on the Settings page, under Accounts, first.';

export class BitbucketService {
  readonly tokens: TokenFile;

  constructor(private readonly deps: BitbucketServiceDeps) {
    this.tokens = new TokenFile(path.join(deps.dataDir, BITBUCKET_FILE), deps.now);
  }

  /**
   * Signs in with a token and checks the workspace. It changes nothing on
   * Bitbucket and saves nothing. The accounts service passes a new token here
   * before it saves it.
   */
  async check(email: string, token: string, workspace: string): Promise<{ ok: boolean; message: string; username: string | null }> {
    let username: string | null = null;
    try {
      const client = new BitbucketClient(this.deps.fetch, { email, token });
      const me = await client.me();
      username = me.username;
      await client.workspace(workspace);
      return { ok: true, message: `Bitbucket accepted the token for ${me.displayName}, and it can see the workspace ${workspace}.`, username };
    } catch (err) {
      this.deps.log?.('bitbucket: check failed', { status: err instanceof BitbucketApiError ? err.status : null });
      return { ok: false, message: err instanceof BitbucketApiError ? err.message : 'The Bitbucket check failed inside ACC.', username };
    }
  }

  /** Lists the repos of the account's workspace. */
  async repos(account: BitbucketAccount): Promise<{ repos: { fullName: string; isPrivate: boolean }[]; truncated: boolean }> {
    const token = this.tokens.get(account.id);
    if (!token) throw new ConflictError(NO_TOKEN);
    return new BitbucketClient(this.deps.fetch, { email: account.settings.email, token }).repos(account.settings.workspace);
  }

  /** Creates one private repo. Creation calls it only after Dave typed the exact workspace/repo. */
  async createRepo(account: BitbucketAccount, req: CreateRepoRequest): Promise<{ fullName: string }> {
    const token = this.tokens.get(account.id);
    if (!token) throw new ConflictError(NO_TOKEN);
    return new BitbucketClient(this.deps.fetch, { email: account.settings.email, token }).createRepo(req);
  }

  /**
   * One account's credentials for git over https. Only the clone and push
   * executors and the login volume's fill read them. None of them puts the
   * token on a command line.
   */
  gitCredentials(accountId: string): { username: string; token: string; savedAt: string } | null {
    if (this.deps.accounts.get(accountId)?.kind !== 'bitbucket') return null;
    const entry = this.tokens.read().accounts[accountId];
    return entry ? { username: BITBUCKET_GIT_USER, ...entry } : null;
  }
}
