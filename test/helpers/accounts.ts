// Puts invented accounts into a test's database (Phase 8 spec section 5.1).
// The GitHub accounts "personal" and "work" use their names as IDs, so a test
// can name one without looking its ID up. Every volume has an acc-test- name.
import type { Db } from '../../src/server/db/index.js';
import type { ProjectsStore } from '../../src/server/projects-store.js';
import type { Project } from '../../src/shared/types.js';
import {
  AccountsStore,
  type AsanaAccount,
  type BitbucketAccount,
  type GitHubAccount,
  type NasAccount,
  type NewAccount,
} from '../../src/server/accounts/store.js';

export const GH_VOLUMES = { personal: 'acc-test-gh-personal', work: 'acc-test-gh-work' } as const;
export const BITBUCKET_VOLUME = 'acc-test-bitbucket';

/** The values of a stored account that has no database behind it. */
const stored = { loginFilled: true, lastCheck: null, createdAt: '2026-01-01T00:00:00.000Z' };

export const PERSONAL: GitHubAccount = {
  ...stored,
  id: 'personal',
  kind: 'github',
  label: 'Personal',
  identifier: 'octo-personal',
  commitName: 'Jane Example',
  commitEmail: 'jane@example.invalid',
  settings: null,
  loginStore: GH_VOLUMES.personal,
};

export const WORK: GitHubAccount = {
  ...PERSONAL,
  id: 'work',
  label: 'Work',
  identifier: 'octo-work',
  commitName: 'Jane W Example',
  commitEmail: 'jane@work.invalid',
  loginStore: GH_VOLUMES.work,
};

export const BITBUCKET: BitbucketAccount = {
  ...stored,
  id: 'bb',
  kind: 'bitbucket',
  label: 'Team',
  identifier: 'octo-bucket',
  commitName: 'Jane W Example',
  commitEmail: 'jane@work.invalid',
  settings: { email: 'jane@work.invalid', workspace: 'team-ws', projectKey: null },
  loginStore: BITBUCKET_VOLUME,
};

export const NAS: NasAccount = {
  ...stored,
  loginFilled: false,
  id: 'nas',
  kind: 'nas',
  label: 'Home NAS',
  identifier: 'jane@nas.example.invalid:22',
  commitName: 'Jane Example',
  commitEmail: 'jane@example.invalid',
  settings: { host: 'nas.example.invalid', user: 'jane', port: 22, basePath: '/volume1/git' },
  loginStore: 'acc-nas-nas',
};

export const ASANA: AsanaAccount = {
  ...stored,
  loginFilled: false,
  id: 'asana',
  kind: 'asana',
  label: 'Work',
  identifier: '1200000000000001',
  commitName: null,
  commitEmail: null,
  settings: { workspaceGid: '1200000000000001', workspaceName: 'Example Co' },
  loginStore: null,
};

/** Adds each account that the database does not hold yet. */
export function seedAccounts(ctx: { db: Db }, ...accounts: NewAccount[]): AccountsStore {
  const store = new AccountsStore(ctx.db);
  for (const a of accounts) if (!store.get(a.id)) store.insert(a);
  return store;
}

/** Gives a project a version-control account directly in the database, past the service's checks. */
export function useAccount(ctx: { db: Db; store: ProjectsStore }, projectId: number, account: NewAccount | null): Project {
  if (account) seedAccounts(ctx, account);
  const p = ctx.store.get(projectId)!;
  ctx.store.setAccounts(projectId, { vcAccountId: account?.id ?? null, asanaAccountId: p.asanaAccountId });
  return ctx.store.get(projectId)!;
}
