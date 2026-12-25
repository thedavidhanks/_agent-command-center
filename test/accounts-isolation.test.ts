// One project never reaches another project's account (CLAUDE.md, rule 1, and
// Phase 8 spec section 5.2, item 1). The runtime manager runs against a fake
// Docker CLI that records what each container mounts.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NewAccount } from '../src/server/accounts/store.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';
import { ASANA, BITBUCKET, NAS, PERSONAL, seedAccounts, useAccount, WORK } from './helpers/accounts.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';

const VOLUNTEER: NewAccount = { ...PERSONAL, id: 'vol', label: 'Volunteer', identifier: 'octo-volunteer', loginStore: 'acc-test-gh-volunteer' };
const TEAM_TWO: NewAccount = { ...BITBUCKET, id: 'bb2', label: 'Team two', identifier: 'octo-bucket-2', loginStore: 'acc-test-bitbucket-2' };
const ALL = [PERSONAL, WORK, VOLUNTEER, BITBUCKET, TEAM_TWO, NAS, ASANA];
const LOGIN_STORES = ALL.flatMap((a) => (a.loginStore ? [a.loginStore] : []));

let f: Fixture;
let fake: FakeDocker;
let ctx: AppContext;
let app: FastifyInstance;
const NAME = 'acc-dev-sample-notes';
const pid = () => ctx.store.getByRelPath('sample-notes')!.id;

beforeEach(async () => {
  f = makeFixture();
  buildStandardWorkspace(f);
  fake = new FakeDocker();
  const claudeDir = path.join(f.root, 'host-claude');
  mkdirSync(claudeDir, { recursive: true });
  ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    dockerRunner: fake,
    runtime: { hostUserProfile: 'C:\\Users\\example', localClaudeDir: claudeDir, definitionsDir: path.join(f.root, 'containers') },
  });
  app = await buildApp(ctx);
  await addProjects(ctx, STANDARD_PROJECTS);
  seedAccounts(ctx, ...ALL);
});
afterEach(async () => {
  await app.close();
  await ctx.close();
  f.cleanup();
});

/** The login volumes that the project's container mounts, plus ACC's own shared login if it ever appears. */
const mountedLogins = () => {
  const names = fake.find(NAME)!.Mounts.map((m) => m.Name ?? m.Source);
  return names.filter((n) => LOGIN_STORES.includes(n) || n === 'gh-config' || n.includes('ssh'));
};
const put = (vcAccountId: string | null) => app.inject({ method: 'PUT', url: `/api/projects/${pid()}/accounts`, payload: { vcAccountId } });

describe('what a container mounts', () => {
  it('is only the login of its own account, for every kind', async () => {
    const want: [NewAccount | null, string[]][] = [
      [PERSONAL, [PERSONAL.loginStore]],
      [VOLUNTEER, [VOLUNTEER.loginStore!]],
      [BITBUCKET, [BITBUCKET.loginStore]],
      [TEAM_TWO, [TEAM_TWO.loginStore!]],
      [NAS, []],
      [null, []],
    ];
    for (const [account, logins] of want) {
      expect((await put(account?.id ?? null)).statusCode).toBe(200);
      await ctx.runtime.ensureRunning(pid());
      expect(mountedLogins(), account?.id ?? 'none').toEqual(logins);
      const env = fake.find(NAME)!.Config.Env.join('\n');
      expect(env.includes('credential.https://bitbucket.org.helper'), account?.id ?? 'none').toBe(account?.kind === 'bitbucket');
      // No other account's login, name, or volume shows up anywhere in the container's settings.
      const text = JSON.stringify(fake.find(NAME));
      for (const other of ALL) if (other.id !== account?.id && other.loginStore) expect(text).not.toContain(`"${other.loginStore}"`);
    }
  });

  it('never grows a second login through the older Bitbucket add-on', async () => {
    useAccount(ctx, pid(), PERSONAL);
    ctx.runtime.setDefinition(pid(), null, ['bitbucket'], true);
    await ctx.runtime.ensureRunning(pid());
    expect(mountedLogins()).toEqual([PERSONAL.loginStore]);
  });
});

describe('changing the account of a project', () => {
  it('replaces the container at once, so the old login is gone', async () => {
    await put('personal');
    const first = await ctx.runtime.ensureRunning(pid());
    expect(mountedLogins()).toEqual([PERSONAL.loginStore]);
    expect((await put('vol')).statusCode).toBe(200);
    // The old container is gone before anything starts again.
    expect(fake.find(NAME)).toBeUndefined();
    const second = await ctx.runtime.ensureRunning(pid());
    expect(second.containerId).not.toBe(first.containerId);
    expect(mountedLogins()).toEqual([VOLUNTEER.loginStore]);
  });

  it('leaves the container alone when only the Asana account or nothing changes', async () => {
    await put('personal');
    const first = await ctx.runtime.ensureRunning(pid());
    await put('personal');
    await app.inject({ method: 'PUT', url: `/api/projects/${pid()}/accounts`, payload: { asanaAccountId: 'asana' } });
    expect((await ctx.runtime.ensureRunning(pid())).containerId).toBe(first.containerId);
  });

  it('is refused while an agent works in the project', async () => {
    await put('personal');
    await ctx.runtime.ensureRunning(pid());
    ctx.runtime.conversationActive(pid(), 'conv-1');
    const res = await put('work');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/An agent works in this project/);
    expect(ctx.store.get(pid())!.vcAccountId).toBe('personal');
    expect(mountedLogins()).toEqual([PERSONAL.loginStore]);
    ctx.runtime.conversationIdle(pid(), 'conv-1');
    expect((await put('work')).statusCode).toBe(200);
  });

  it('refuses to use a running container that still holds the old login', async () => {
    useAccount(ctx, pid(), PERSONAL);
    await ctx.runtime.ensureRunning(pid());
    ctx.runtime.conversationActive(pid(), 'conv-1');
    // The change went straight to the database, past the service that waits for the agent.
    useAccount(ctx, pid(), WORK);
    await expect(ctx.runtime.ensureRunning(pid())).rejects.toThrow(/still mounts acc-test-gh-personal/);
    // Once nothing uses the container, ACC replaces it.
    ctx.runtime.conversationIdle(pid(), 'conv-1');
    await ctx.runtime.ensureRunning(pid());
    expect(mountedLogins()).toEqual([WORK.loginStore]);
  });
});
