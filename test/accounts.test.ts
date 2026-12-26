// The accounts of the Settings page (Phase 8 spec sections 5.1 to 5.5 and 5.7).
// Docker, Asana, Bitbucket, and SSH are fakes. Every login, token, and host is
// invented.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountInput, AccountRemovalPreview, AccountResult, AccountView, OwnerMap } from '../src/shared/account-model.js';
import type { Project } from '../src/shared/types.js';
import { loginVolumeName } from '../src/server/accounts/service.js';
import { AccountsStore } from '../src/server/accounts/store.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { parsePrivateDefaults, type PrivateDefaultsFile } from '../src/server/settings.js';
import { ASANA, BITBUCKET, NAS, PERSONAL, seedAccounts, useAccount, WORK } from './helpers/accounts.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeGhDocker } from './helpers/fake-gh-docker.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const ASANA_TOKEN = 'test-asana-token-not-real-123';
const BB_TOKEN = 'ATATT3xFakeAccountsToken0123456789';
const HOST_KEY = 'x ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZBS0VLRVlGQUtFS0VZRkFLRUtFWUZBS0VLRVlGQUtF\n';

const GITHUB_INPUT = { kind: 'github', login: 'octo-third', commitName: 'Jane Example', commitEmail: 'jane@example.invalid' } as const;
const BB_INPUT = { kind: 'bitbucket', email: 'jane@work.invalid', token: BB_TOKEN, workspace: 'team-ws', commitName: 'Jane Example', commitEmail: 'jane@work.invalid' } as const;
const NAS_INPUT = { kind: 'nas', host: 'nas-one.invalid', user: 'jane', port: 22, basePath: '/volume1/git', commitName: 'Jane Example', commitEmail: 'jane@example.invalid' } as const;

let f: Fixture;
let ctx: AppContext;
let app: FastifyInstance;
let docker: FakeGhDocker;
let bbUser: string;
/** Every response body of a test, for the check that no secret leaves the server. */
let bodies: string[];

async function open(privateDefaults: PrivateDefaultsFile | null = null) {
  ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    privateDefaults,
    // The seeded accounts own their acc-test- volumes, as if ACC had named them.
    accounts: { runner: docker, volumeName: (kind, id) => (kind === 'github' && ['personal', 'work'].includes(id) ? `acc-test-gh-${id}` : loginVolumeName(kind, id)) },
    hostKeyScanner: { scan: async () => ({ code: 0, stdout: HOST_KEY, stderr: '' }) },
    sshExecutor: { run: async () => ({ code: 0, stdout: 'git version 2.39.1\nACC_BASE_OK\n', stderr: '' }) },
    asanaFetch: async () => {
      const data = { data: { gid: '9', name: 'Jane', email: 'x@example.invalid', workspaces: [{ gid: '1001', name: 'Example Co' }, { gid: '1002', name: 'Side' }] } };
      return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
    },
    bitbucketFetch: async (url) => {
      const data = url.endsWith('/user') ? { display_name: 'Jane', username: bbUser } : { slug: 'team-ws' };
      return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
    },
  });
  app = await buildApp(ctx);
}

beforeEach(async () => {
  f = makeFixture();
  docker = new FakeGhDocker();
  bbUser = 'octo-bucket';
  bodies = [];
  await open();
});
afterEach(async () => {
  await app.close();
  await ctx.close();
  f.cleanup();
});

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  bodies.push(res.body);
  return { status: res.statusCode, body: res.json() as T & { error?: string } };
}
async function add(input: AccountInput): Promise<AccountView> {
  const r = await call<AccountResult>('POST', '/api/accounts', input);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.account;
}
const list = async () => (await call<{ accounts: AccountView[] }>('GET', '/api/accounts')).body.accounts;

function addProject(name: string, gitRemote: string | null = null): Project {
  return ctx.store.addProject(
    { relPath: name, name, kind: 'repo', containerPath: `/workspace/${name}`, hostPath: null, hasClaudeFiles: true, hasDevcontainer: false, hasGit: true, gitRemote, recordFolders: [] },
    { vcAccountId: null, asanaAccountId: null },
  );
}

describe('labels and identifiers', () => {
  it('adds several accounts of one kind, with any label or none, each with its own volume', async () => {
    const third = await add({ ...GITHUB_INPUT, label: '  Volunteer  ' });
    const fourth = await add({ ...GITHUB_INPUT, login: 'octo-fourth' });
    const fifth = await add({ ...GITHUB_INPUT, login: 'octo-fifth', label: '' });
    expect(third).toMatchObject({ label: 'Volunteer', displayName: 'Volunteer', identifier: 'octo-third', secretConfigured: false, lastCheck: null, projects: [] });
    expect(fourth).toMatchObject({ label: null, displayName: 'octo-fourth' });
    expect(fifth).toMatchObject({ label: null, displayName: 'octo-fifth' });
    expect((await list()).map((a) => a.id)).toEqual([third.id, fourth.id, fifth.id]);
    const stores = new AccountsStore(ctx.db).list().map((a) => a.loginStore);
    expect(stores).toEqual([third, fourth, fifth].map((a) => `acc-gh-${a.id}`));
  });

  it('refuses a label that the kind has, a long one, and one with a control character', async () => {
    await add({ ...GITHUB_INPUT, label: 'Work' });
    const other = { ...GITHUB_INPUT, login: 'octo-other' };
    expect((await call('POST', '/api/accounts', { ...other, label: 'wORK ' })).status).toBe(409);
    expect((await call('POST', '/api/accounts', { ...other, label: 'x'.repeat(41) })).status).toBe(400);
    expect((await call('POST', '/api/accounts', { ...other, label: 'a\nb' })).status).toBe(400);
    expect(await add({ ...other, label: `  ${'x'.repeat(40)}  ` })).toMatchObject({ label: 'x'.repeat(40) });
    // Another kind may use the same label.
    expect(await add({ ...NAS_INPUT, label: 'Work' })).toMatchObject({ label: 'Work' });
  });

  it('refuses a second account for one login, one Bitbucket user, and one NAS address', async () => {
    await add(GITHUB_INPUT);
    expect((await call('POST', '/api/accounts', { ...GITHUB_INPUT, login: 'Octo-Third' })).status).toBe(409);
    await add(BB_INPUT);
    expect((await call('POST', '/api/accounts', BB_INPUT)).status).toBe(409);
    // Another email whose token belongs to the same user is the same account.
    expect((await call('POST', '/api/accounts', { ...BB_INPUT, email: 'other@work.invalid' })).status).toBe(409);
    await add(NAS_INPUT);
    expect((await call('POST', '/api/accounts', NAS_INPUT)).status).toBe(409);
    expect(await add({ ...NAS_INPUT, port: 2222 })).toMatchObject({ identifier: 'jane@nas-one.invalid:2222' });
    expect(await list()).toHaveLength(4);
  });

  it('refuses a placeholder login, bad input, and an unknown kind', async () => {
    const bad: object[] = [
      { ...GITHUB_INPUT, login: 'your-personal-login' },
      { ...GITHUB_INPUT, login: '-dash' },
      { ...GITHUB_INPUT, login: undefined },
      { ...GITHUB_INPUT, commitName: '' },
      { ...GITHUB_INPUT, commitEmail: 'not-an-email' },
      { ...NAS_INPUT, host: 'nas; rm -rf /' },
      { ...NAS_INPUT, basePath: '/volume1/../etc' },
      { ...GITHUB_INPUT, kind: 'svn' },
      {},
    ];
    for (const payload of bad) expect((await call('POST', '/api/accounts', payload)).status, JSON.stringify(payload)).toBe(400);
    expect(await list()).toEqual([]);
  });

  it('changes a label without touching the volume, the check, or a project', async () => {
    seedAccounts(ctx, { ...PERSONAL, lastCheck: { ok: true, at: '2026-12-24T10:00:00.000Z', message: 'Fine.' } });
    const p = addProject('a');
    useAccount(ctx, p.id, PERSONAL);
    const before = new AccountsStore(ctx.db).get('personal')!;
    const r = await call<AccountResult>('PATCH', '/api/accounts/personal', { label: 'Side projects' });
    expect(r.body.account).toMatchObject({ id: 'personal', label: 'Side projects', projects: [{ id: p.id, name: 'a' }] });
    expect(new AccountsStore(ctx.db).get('personal')).toEqual({ ...before, label: 'Side projects' });
    expect((await call<AccountResult>('PATCH', '/api/accounts/personal', { label: null })).body.account.displayName).toBe('octo-personal');
    expect(docker.calls).toEqual([]);
  });
});

describe('changing an account', () => {
  it('refuses a field of another kind and an unknown account', async () => {
    seedAccounts(ctx, PERSONAL, ASANA);
    expect((await call('PATCH', '/api/accounts/personal', { token: 'x' })).status).toBe(400);
    expect((await call('PATCH', '/api/accounts/asana', { commitName: 'x' })).status).toBe(400);
    expect((await call('PATCH', '/api/accounts/nobody', { label: 'x' })).status).toBe(404);
    expect((await call('POST', '/api/accounts/nobody/check')).status).toBe(404);
  });

  it('keeps the GitHub login of a filled volume', async () => {
    seedAccounts(ctx, PERSONAL, { ...WORK, loginFilled: false });
    expect((await call('PATCH', '/api/accounts/personal', { login: 'octo-new' })).status).toBe(409);
    expect((await call<AccountResult>('PATCH', '/api/accounts/work', { login: 'octo-new' })).body.account.identifier).toBe('octo-new');
    expect((await call('PATCH', '/api/accounts/work', { login: PERSONAL.identifier })).status).toBe(409);
  });

  it('refuses a Bitbucket token of another user and keeps the old one', async () => {
    const a = await add(BB_INPUT);
    bbUser = 'someone-else';
    const r = await call('PATCH', `/api/accounts/${a.id}`, { token: `${BB_TOKEN}OTHER` });
    expect(r.status).toBe(409);
    expect(ctx.bitbucket.tokens.get(a.id)).toBe(BB_TOKEN);
  });

  it('keeps the NAS host while a project has its remote there', async () => {
    seedAccounts(ctx, NAS);
    const p = addProject('n', 'ssh://jane@nas.example.invalid/volume1/git/n.git');
    useAccount(ctx, p.id, NAS);
    expect((await call('PATCH', '/api/accounts/nas', { host: 'other.invalid' })).status).toBe(409);
    expect((await call<AccountResult>('PATCH', '/api/accounts/nas', { user: 'jane2' })).body.account.identifier).toBe('jane2@nas.example.invalid:22');
  });
});

describe('NAS keys', () => {
  it('gives each NAS account its own key folder and its own trusted host key', async () => {
    const one = await add(NAS_INPUT);
    const two = await add({ ...NAS_INPUT, host: 'nas-two.invalid' });
    const key = await call<{ exists: boolean; privateKeyPath: string; publicKey: string }>('POST', `/api/accounts/${one.id}/nas-key`, {});
    expect(key.status).toBe(201);
    expect(key.body.privateKeyPath).toBe(path.join(ctx.nas.sshDir, `acc-nas-${one.id}`, 'acc_nas_ed25519'));
    expect(statSync(key.body.privateKeyPath).mode & 0o777).toBe(0o600);
    expect((await call('POST', `/api/accounts/${one.id}/nas-key`)).status).toBe(409);
    expect((await call('GET', `/api/accounts/${two.id}/nas-key`)).body).toMatchObject({ exists: false, publicKey: null });

    const scan = await call<{ status: string; scanned: { fingerprint: string } }>('GET', `/api/accounts/${one.id}/host-key`);
    expect(scan.body.status).toBe('no-key');
    expect((await call('POST', `/api/accounts/${one.id}/host-key`, { fingerprint: scan.body.scanned.fingerprint })).body).toMatchObject({ ok: true });
    expect((await call('GET', `/api/accounts/${two.id}/host-key`)).body).toMatchObject({ status: 'no-key' });

    expect((await call<AccountResult>('POST', `/api/accounts/${one.id}/check`)).body.account).toMatchObject({ secretConfigured: true, lastCheck: { ok: true } });
    expect((await call<AccountResult>('POST', `/api/accounts/${two.id}/check`)).body.account).toMatchObject({ secretConfigured: false, lastCheck: { ok: false } });
    seedAccounts(ctx, PERSONAL);
    expect((await call('GET', '/api/accounts/personal/nas-key')).status).toBe(400);
  });

  it('forgets a trusted host key, so the last check no longer counts and ACC refuses to sign in', async () => {
    const one = await add(NAS_INPUT);
    const two = await add({ ...NAS_INPUT, host: 'nas-two.invalid' });
    const url = `/api/accounts/${one.id}`;
    for (const { id } of [one, two]) {
      await call('POST', `/api/accounts/${id}/nas-key`, {});
      const { scanned } = (await call<{ scanned: { fingerprint: string } }>('GET', `/api/accounts/${id}/host-key`)).body;
      await call('POST', `/api/accounts/${id}/host-key`, { fingerprint: scanned.fingerprint });
    }
    expect((await call<AccountResult>('POST', `${url}/check`)).body.account.lastCheck).toMatchObject({ ok: true });

    const r = await call<AccountResult>('DELETE', `${url}/host-key`);
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ id: one.id, secretConfigured: true, lastCheck: null });
    expect((await call('GET', `${url}/host-key`)).body).toMatchObject({ status: 'no-key', pinned: null });
    expect((await call<AccountResult>('POST', `${url}/check`)).body.account.lastCheck).toMatchObject({ ok: false });
    expect((await call('GET', `/api/accounts/${two.id}/host-key`)).body).toMatchObject({ status: 'match' });
    expect((await call('DELETE', '/api/accounts/missing/host-key')).status).toBe(404);
    seedAccounts(ctx, PERSONAL);
    expect((await call('DELETE', '/api/accounts/personal/host-key')).status).toBe(400);
  });

  it('keeps the key files of a migrated account, because the other ACC instance shares them', async () => {
    seedAccounts(ctx, { ...NAS, loginStore: '.' });
    await call('POST', '/api/accounts/nas/nas-key', {});
    expect(existsSync(path.join(ctx.nas.sshDir, 'acc_nas_ed25519'))).toBe(true);
    writeFileSync(path.join(ctx.nas.sshDir, 'id_ed25519'), 'someone else');
    const plan = (await call<AccountRemovalPreview>('GET', '/api/accounts/nas/removal')).body;
    expect(plan.actions.join(' ')).toMatch(/key files stay.*acc_nas_ed25519.*other ACC instance/);
    expect(plan.actions.join(' ')).not.toMatch(/deletes its key files/);
    expect((await call('DELETE', '/api/accounts/nas', { planKey: plan.planKey })).status).toBe(200);
    expect(readdirSync(ctx.nas.sshDir).sort()).toEqual(['acc_nas_ed25519', 'acc_nas_ed25519.pub', 'id_ed25519']);
    expect(await list()).toEqual([]);
  });

  it("removes the key folder that ACC made for the account", async () => {
    const nas = await add(NAS_INPUT);
    await call('POST', `/api/accounts/${nas.id}/nas-key`, {});
    const plan = (await call<AccountRemovalPreview>('GET', `/api/accounts/${nas.id}/removal`)).body;
    expect(plan.actions.join(' ')).toMatch(/deletes its key files/);
    expect((await call('DELETE', `/api/accounts/${nas.id}`, { planKey: plan.planKey })).status).toBe(200);
    expect(existsSync(path.join(ctx.nas.sshDir, `acc-nas-${nas.id}`))).toBe(false);
  });
});

describe('removing an account', () => {
  it('is refused while a project uses the account, and names the project', async () => {
    seedAccounts(ctx, PERSONAL, ASANA);
    docker.volumes.set(PERSONAL.loginStore, ['octo-personal']);
    const p = addProject('garden');
    ctx.store.setAccounts(p.id, { vcAccountId: 'personal', asanaAccountId: 'asana' });
    for (const id of ['personal', 'asana']) {
      const plan = (await call<AccountRemovalPreview>('GET', `/api/accounts/${id}/removal`)).body;
      expect(plan.problems.join(' ')).toContain('garden');
      const refused = await call<{ preview: AccountRemovalPreview }>('DELETE', `/api/accounts/${id}`, { planKey: plan.planKey });
      expect(refused.status).toBe(409);
      expect(refused.body.preview.problems.join(' ')).toContain('garden');
    }
    expect(docker.volumes.has(PERSONAL.loginStore)).toBe(true);
    expect(await list()).toHaveLength(2);
  });

  it('removes the volume, the owner map entries, and the row after a confirmed preview', async () => {
    seedAccounts(ctx, PERSONAL, WORK);
    docker.volumes.set(PERSONAL.loginStore, ['octo-personal']);
    docker.volumes.set(WORK.loginStore, ['octo-work']);
    await call('PUT', '/api/accounts/owner-map', { ownerMap: { 'octo-personal': 'personal', 'octo-work': 'work' } });
    const plan = (await call<AccountRemovalPreview>('GET', '/api/accounts/personal/removal')).body;
    expect(plan.problems).toEqual([]);
    expect(plan.actions.join(' ')).toContain(PERSONAL.loginStore);
    expect(plan.actions.join(' ')).not.toContain(WORK.loginStore);

    expect((await call('DELETE', '/api/accounts/personal', { planKey: 'stale' })).status).toBe(409);
    expect((await call('DELETE', '/api/accounts/personal', {})).status).toBe(400);
    expect(docker.volumes.has(PERSONAL.loginStore)).toBe(true);

    expect((await call('DELETE', '/api/accounts/personal', { planKey: plan.planKey })).body).toEqual({ removed: true });
    expect([...docker.volumes.keys()]).toEqual([WORK.loginStore]);
    expect(ctx.accounts.ownerMap()).toEqual({ 'octo-work': 'work' });
    expect((await list()).map((a) => a.id)).toEqual(['work']);
    expect((await call('GET', '/api/accounts/personal/removal')).status).toBe(404);
  });

  it('keeps the login volume of a migrated account, and removes its row and token', async () => {
    seedAccounts(ctx, { ...WORK, loginStore: 'gh-config-work' }, { ...BITBUCKET, loginStore: 'bitbucket-config' });
    docker.volumes.set('gh-config-work', ['octo-work']);
    docker.volumes.set('bitbucket-config', ['octo-bucket']);
    ctx.bitbucket.tokens.set('bb', BB_TOKEN);
    for (const [id, volume] of [['work', 'gh-config-work'], ['bb', 'bitbucket-config']] as const) {
      const plan = (await call<AccountRemovalPreview>('GET', `/api/accounts/${id}/removal`)).body;
      expect(plan.actions.join(' ')).toMatch(new RegExp(`${volume} stays.*other ACC instance`));
      expect(plan.actions.join(' ')).not.toContain('deletes the Docker volume');
      expect((await call('DELETE', `/api/accounts/${id}`, { planKey: plan.planKey })).body).toEqual({ removed: true });
    }
    expect([...docker.volumes.keys()].sort()).toEqual(['bitbucket-config', 'gh-config-work']);
    expect(ctx.bitbucket.tokens.has('bb')).toBe(false);
    expect(await list()).toEqual([]);
  });

  it('keeps the account when Docker does not remove the volume', async () => {
    seedAccounts(ctx, PERSONAL);
    docker.volumes.set(PERSONAL.loginStore, ['octo-personal']);
    const run = docker.run.bind(docker);
    docker.run = async (command, args, opts) => (args[1] === 'rm' ? { code: 1, stdout: '', stderr: 'Error response from daemon: volume is in use' } : run(command, args, opts));
    const plan = (await call<AccountRemovalPreview>('GET', '/api/accounts/personal/removal')).body;
    const r = await call('DELETE', '/api/accounts/personal', { planKey: plan.planKey });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/volume is in use.*kept the account/);
    expect(await list()).toHaveLength(1);
  });

  it('frees a removed project from an account that is gone', async () => {
    seedAccounts(ctx, PERSONAL);
    const p = addProject('old');
    useAccount(ctx, p.id, PERSONAL);
    ctx.store.markRemoved(p.id);
    const plan = (await call<AccountRemovalPreview>('GET', '/api/accounts/personal/removal')).body;
    expect(plan.problems).toEqual([]);
    expect(plan.actions.join(' ')).toContain('old');
    expect((await call('DELETE', '/api/accounts/personal', { planKey: plan.planKey })).status).toBe(200);
    expect(ctx.db.prepare('SELECT vc_account_id AS vc FROM projects WHERE id = ?').get(p.id)).toEqual({ vc: null });
  });
});

describe("a project's accounts", () => {
  const put = (id: number, payload: object) => call<{ project: Project }>('PUT', `/api/projects/${id}/accounts`, payload);
  const REMOTES = {
    github: 'https://github.com/octo-personal/a.git',
    bitbucket: 'git@bitbucket.org:team-ws/a.git',
    nas: 'ssh://jane@nas.example.invalid/volume1/git/a.git',
  };

  it('accepts only an account of the kind that the remote needs (Phase 8 spec section 5.4, item 2)', async () => {
    seedAccounts(ctx, PERSONAL, BITBUCKET, NAS);
    const accounts = { github: 'personal', bitbucket: 'bb', nas: 'nas' };
    for (const [kind, remote] of Object.entries(REMOTES)) {
      const p = addProject(`p-${kind}`, remote);
      for (const [other, id] of Object.entries(accounts)) {
        const r = await put(p.id, { vcAccountId: id });
        expect(r.status, `${kind} remote with the ${other} account`).toBe(other === kind ? 200 : 400);
      }
      expect(ctx.store.get(p.id)!.vcAccountId).toBe(accounts[kind as keyof typeof accounts]);
      expect((await put(p.id, { vcAccountId: null })).body.project.vcAccountId).toBeNull();
    }
    const local = addProject('local');
    for (const id of Object.values(accounts)) expect((await put(local.id, { vcAccountId: id })).status).toBe(200);
    const elsewhere = addProject('elsewhere', 'https://git.other.invalid/x/a.git');
    // ACC does not know that host, so any account fits, as for a folder without a remote.
    for (const id of [...Object.values(accounts), null]) expect((await put(elsewhere.id, { vcAccountId: id })).status).toBe(200);
    expect(ctx.accounts.remoteKind(elsewhere.gitRemote)).toEqual({ kind: null, supported: false });
  });

  it('takes the NAS account of the right host only', async () => {
    const other = { ...NAS, id: 'nas2', label: null, identifier: 'jane@nas-two.invalid:22', loginStore: 'acc-nas-nas2', settings: { ...NAS.settings, host: 'nas-two.invalid' } };
    seedAccounts(ctx, NAS, other);
    const p = addProject('n', REMOTES.nas);
    expect((await put(p.id, { vcAccountId: 'nas2' })).status).toBe(400);
    expect((await put(p.id, { vcAccountId: 'nas' })).status).toBe(200);
  });

  it('keeps a field that the request leaves out, and refuses an account of the wrong sort', async () => {
    seedAccounts(ctx, PERSONAL, ASANA);
    const p = addProject('a');
    await put(p.id, { vcAccountId: 'personal' });
    expect((await put(p.id, { asanaAccountId: 'asana' })).body.project).toMatchObject({ vcAccountId: 'personal', asanaAccountId: 'asana' });
    expect((await put(p.id, { vcAccountId: 'asana' })).status).toBe(400);
    expect((await put(p.id, { asanaAccountId: 'personal' })).status).toBe(400);
    expect((await put(p.id, { vcAccountId: 'nobody' })).status).toBe(400);
    expect((await put(9999, { vcAccountId: 'personal' })).status).toBe(404);
    expect(ctx.store.get(p.id)).toMatchObject({ vcAccountId: 'personal', asanaAccountId: 'asana' });
  });
});

describe('the owner map and suggestions', () => {
  it('saves account IDs, replaces the whole map, and refuses a bad owner or account', async () => {
    seedAccounts(ctx, PERSONAL, BITBUCKET, NAS);
    const put = (ownerMap: OwnerMap) => call<{ ownerMap: OwnerMap }>('PUT', '/api/accounts/owner-map', { ownerMap });
    expect((await put({ 'Octo-Org': 'personal', 'team-ws': 'bb' })).body.ownerMap).toEqual({ 'octo-org': 'personal', 'team-ws': 'bb' });
    expect((await put({ other: 'personal' })).body.ownerMap).toEqual({ other: 'personal' });
    const refused: OwnerMap[] = [{ 'bad owner!': 'personal' }, { x: 'nobody' }, { x: 'nas' }];
    for (const bad of refused) expect((await put(bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await call('GET', '/api/accounts/owner-map')).body).toEqual({ ownerMap: { other: 'personal' } });
  });

  it('suggests by the owner map first, then by the login, workspace, or host', () => {
    seedAccounts(ctx, PERSONAL, WORK, BITBUCKET, NAS);
    const suggest = (remote: string | null) => ctx.accounts.suggest(remote)?.id ?? null;
    expect(suggest('git@github.com:Octo-Personal/x.git')).toBe('personal');
    expect(suggest('git@github.com-work:octo-work/x.git')).toBe('work');
    expect(suggest('https://github.com/some-org/x.git')).toBeNull();
    ctx.accounts.setOwnerMap({ 'some-org': 'work', 'octo-personal': 'work' });
    expect(suggest('https://github.com/some-org/x.git')).toBe('work');
    expect(suggest('https://github.com/octo-personal/x.git')).toBe('work');
    expect(suggest('https://bitbucket.org/any-team/x.git')).toBe('bb');
    expect(suggest('ssh://jane@nas.example.invalid:22/volume1/x.git')).toBe('nas');
    // An owner on another host never picks an account of the wrong kind.
    expect(suggest('https://git.other.invalid/octo-work/x.git')).toBeNull();
    expect(suggest('https://github.com.evil.invalid/octo-work/x.git')).toBeNull();
    expect(suggest('/volume1/x.git')).toBeNull();
    expect(suggest(null)).toBeNull();
  });
});

describe('the private defaults file', () => {
  it('pre-fills forms from the list, and leaves out accounts that exist', async () => {
    await app.close();
    await ctx.close();
    await open(
      parsePrivateDefaults({
        accounts: [
          { kind: 'github', label: 'Personal', login: 'octo-personal', commitName: 'Jane Example', commitEmail: 'jane@example.invalid' },
          { kind: 'github', label: 'Placeholder', login: 'your-work-login' },
          { kind: 'bitbucket', label: 'Team', email: 'jane@work.invalid', workspace: 'team-ws' },
        ],
        ownerMap: { 'Octo-Personal': 'personal', nobody: 'Unknown label' },
      }),
    );
    expect(await list()).toEqual([]);
    expect(ctx.accounts.prefills().map((p) => [p.kind, p.label, p.fields])).toEqual([
      ['github', 'Personal', { login: 'octo-personal', commitName: 'Jane Example', commitEmail: 'jane@example.invalid' }],
      ['bitbucket', 'Team', { email: 'jane@work.invalid', workspace: 'team-ws' }],
    ]);
    expect(ctx.accounts.ownerMap()).toEqual({});
    seedAccounts(ctx, PERSONAL);
    expect(ctx.accounts.prefills().map((p) => p.label)).toEqual(['Team']);
    // The label in the file resolves to the account's ID.
    expect(ctx.accounts.ownerMap()).toEqual({ 'octo-personal': 'personal' });
    expect(ctx.accounts.vcAccounts().map((a) => a.id)).toEqual(['personal']);
  });
});

describe('secrets', () => {
  it('returns no token or private key from any route, and stores none in SQLite', async () => {
    const bb = await add(BB_INPUT);
    const asana = await add({ kind: 'asana', token: ASANA_TOKEN, workspaceGid: '1002' });
    expect(asana).toMatchObject({ displayName: 'Side', identifier: '1002' });
    const nas = await add(NAS_INPUT);
    const gh = await add(GITHUB_INPUT);
    docker.volumes.set(`acc-gh-${gh.id}`, ['octo-third']);
    await call('POST', `/api/accounts/${nas.id}/nas-key`, {});
    for (const { id } of [bb, asana, nas, gh]) {
      await call('POST', `/api/accounts/${id}/check`);
      await call('GET', `/api/accounts/${id}/removal`);
      await call('GET', `/api/accounts/${id}/fill`);
      await call('PATCH', `/api/accounts/${id}`, { label: `L ${id}` });
    }
    await call('PATCH', `/api/accounts/${bb.id}`, { token: `${BB_TOKEN} x` });
    await call('GET', '/api/accounts');
    const broken = await app.inject({ method: 'POST', url: '/api/accounts', headers: { 'content-type': 'application/json' }, payload: `{"token": ${BB_TOKEN}}` });
    expect(broken.statusCode).toBe(400);
    bodies.push(broken.body);

    const privateKey = readFileSync(path.join(ctx.nas.sshDir, `acc-nas-${nas.id}`, 'acc_nas_ed25519'), 'utf8').split('\n')[1]!;
    ctx.db.pragma('wal_checkpoint(TRUNCATE)');
    const bytes = readFileSync(f.config.dbPath).toString('latin1');
    for (const secret of [BB_TOKEN, ASANA_TOKEN, privateKey, 'ATATT3x', 'gho_']) {
      expect(bodies.filter((b) => b.includes(secret)), secret.slice(0, 8)).toEqual([]);
      expect(bytes.includes(secret)).toBe(false);
    }
    // The tokens are in the token files only.
    expect(readFileSync(path.join(f.dataDir, 'bitbucket.json'), 'utf8')).toContain(BB_TOKEN);
    expect(readFileSync(path.join(f.dataDir, 'asana-tokens.json'), 'utf8')).toContain(ASANA_TOKEN);
  });

  it('adds no account when ACC cannot write its token', async () => {
    mkdirSync(path.join(f.dataDir, 'bitbucket.json'));
    expect((await call('POST', '/api/accounts', BB_INPUT)).status).toBe(500);
    expect(await list()).toEqual([]);
  });
});

describe('the routes that accounts replaced', () => {
  it('are gone', async () => {
    const old: ['GET' | 'PUT' | 'POST', string][] = [
      ['GET', '/api/settings/accounts'],
      ['PUT', '/api/settings/accounts/personal'],
      ['GET', '/api/settings/github/volumes'],
      ['GET', '/api/settings/bitbucket'],
      ['GET', '/api/settings/asana'],
      ['GET', '/api/settings/nas'],
      ['GET', '/api/settings/placeholders'],
    ];
    for (const [method, url] of old) expect((await app.inject({ method, url, ...(method === 'PUT' ? { payload: {} } : {}) })).statusCode, url).toBe(404);
  });
});

describe('the setup screen follows account changes (Phase 8 spec section 3, item 1)', () => {
  it('publishes setup.changed after an account route that writes, and not after a read', async () => {
    const seen: string[] = [];
    ctx.bus.subscribe((e) => void (e.type === 'setup.changed' && seen.push(e.type)));
    await app.inject({ method: 'GET', url: '/api/accounts' });
    expect(seen).toEqual([]);
    await app.inject({ method: 'POST', url: '/api/accounts', payload: { kind: 'github', login: 'octo-hook', commitName: 'Octo Cat', commitEmail: 'octo@example.com' } });
    expect(seen).toEqual(['setup.changed']);
  });
});

describe('the account that a clone URL points to (Phase 8 spec section 2, item 14)', () => {
  it('matches the owner without regard to case, and names an owner that has no account', async () => {
    const a = await add({ kind: 'github', login: 'octo-club', commitName: 'Octo Cat', commitEmail: 'octo@example.com' });
    const ask = (remote: string) => call('POST', '/api/remote-account', { remote });
    const github = { kind: 'github', supported: true };
    for (const url of ['https://github.com/octo-club/octo-club2', 'https://github.com/Octo-Club/notes.git', 'git@github.com:octo-club/notes.git']) {
      expect((await ask(url)).body, url).toMatchObject({ suggestedVcAccountId: a.id, remoteKind: github });
    }
    expect((await ask('https://github.com/Octo-Nobody/notes')).body).toEqual({ suggestedVcAccountId: null, remoteKind: github, owner: 'Octo-Nobody' });
    expect((await ask('https://github.com/octo-club')).body).toMatchObject({ suggestedVcAccountId: null, owner: null });
    expect((await ask('https://git.example.invalid/octo-club/x')).body).toMatchObject({ suggestedVcAccountId: null, owner: null });
  });
});
