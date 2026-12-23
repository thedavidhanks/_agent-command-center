// The Bitbucket settings, the connection test, and repo creation (milestone
// M19, spec sections 6.10 and 6.11).
import type { BitbucketSettingsInput, BitbucketStatus, BitbucketTestResult } from '../../shared/bitbucket.js';
import type { FetchLike } from '../asana/client.js';
import { ConflictError } from '../git/errors.js';
import { BITBUCKET_GIT_USER, BitbucketApiError, BitbucketClient, type CreateRepoRequest } from './client.js';
import { BitbucketStore } from './store.js';

export interface BitbucketServiceDeps {
  dataDir: string;
  fetch: FetchLike;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Refuses every call. Under Vitest the context uses it unless a test injects a fake or ACC_BITBUCKET_LIVE=1 is set. */
export const refusingBitbucketFetch: FetchLike = async () => {
  throw new Error('Tests must inject bitbucketFetch. ACC never calls Bitbucket from a test without ACC_BITBUCKET_LIVE=1.');
};

export class BitbucketService {
  readonly store: BitbucketStore;

  constructor(private readonly deps: BitbucketServiceDeps) {
    this.store = new BitbucketStore(deps.dataDir, deps.now);
  }

  status(): BitbucketStatus {
    return this.store.status();
  }

  save(input: BitbucketSettingsInput): BitbucketStatus {
    this.store.save(input);
    return this.status();
  }

  remove(): boolean {
    return this.store.remove();
  }

  private client(): BitbucketClient {
    const rec = this.store.get();
    if (!rec) throw new ConflictError('ACC has no Bitbucket token yet. Save one on the settings page first.');
    return new BitbucketClient(this.deps.fetch, { email: rec.email, token: rec.token });
  }

  /** Signs in with the token and checks the workspace. It changes nothing on Bitbucket. */
  async test(): Promise<BitbucketTestResult> {
    const rec = this.store.get();
    if (!rec) throw new ConflictError('ACC has no Bitbucket token yet. Save one on the settings page first.');
    const at = (this.deps.now?.() ?? new Date()).toISOString();
    try {
      const client = this.client();
      const me = await client.me();
      await client.workspace(rec.workspace);
      const message = `The token works for ${me.displayName}, and it can see the workspace ${rec.workspace}.`;
      this.store.setLastTest({ ok: true, at, message });
      return { ok: true, message, userName: me.displayName };
    } catch (err) {
      const message = err instanceof BitbucketApiError ? err.message : 'The Bitbucket test failed inside ACC.';
      this.store.setLastTest({ ok: false, at, message });
      this.deps.log?.('bitbucket: test failed', { status: err instanceof BitbucketApiError ? err.status : null });
      return { ok: false, message, userName: null };
    }
  }

  /** Creates one private repo. Creation calls it only after Dave typed the exact workspace/repo. */
  createRepo(req: CreateRepoRequest): Promise<{ fullName: string }> {
    return this.client().createRepo(req);
  }

  /**
   * The credentials for git over https. Only the clone and push executors
   * read them, and they pass the token through the environment.
   */
  gitCredentials(): { username: string; token: string } | null {
    const rec = this.store.get();
    return rec ? { username: BITBUCKET_GIT_USER, token: rec.token } : null;
  }
}
