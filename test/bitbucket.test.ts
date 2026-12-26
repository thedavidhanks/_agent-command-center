// Tests for the Bitbucket settings, the connection test, and Bitbucket repo
// creation (milestone M19). Every Bitbucket call goes to a recording fake
// fetch. The token and the workspace are invented.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FetchLike } from '../src/server/asana/client.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ExecResult, GitHubExecutor, PushExecutor, PushRequest, SshExecutor } from '../src/server/creation/executors.js';
import { ENV_CREDENTIAL_HELPER, gitAuthConfig, SCRUBBED_ENV } from '../src/server/creation/git-auth.js';
import type { AccountResult, AccountView } from '../src/shared/account-model.js';
import type { CreationForm, CreationPreview } from '../src/shared/creation.js';
import { buildClaudeConfig } from './helpers/catalog-fixture.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture } from './helpers/git-fixture.js';
import { BITBUCKET, PERSONAL, seedAccounts } from './helpers/accounts.js';

const BB_TOKEN = 'ATATT3xFakeBitbucketToken0123456789';
const INPUT = {
  kind: 'bitbucket',
  label: 'Team',
  token: BB_TOKEN,
  email: 'octo-office@example.invalid',
  workspace: 'team-ws',
  projectKey: 'ops',
  commitName: 'Jane Example',
  commitEmail: 'jane@work.invalid',
};

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

class FakeBitbucket {
  calls: FetchCall[] = [];
  status = 200;
  fetch: FetchLike = async (url, init = {}) => {
    this.calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null });
    const status = this.status;
    const data = url.endsWith('/2.0/user') ? { display_name: 'Octo Office', username: 'octo-office' } : url.includes('/repositories/') ? { full_name: 'team-ws/repo' } : { slug: 'team-ws' };
    return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
  };
}

class FakePush implements PushExecutor {
  calls: PushRequest[] = [];
  async push(req: PushRequest) {
    this.calls.push(req);
    return { code: 0, stdout: '', stderr: '', argv: ['git', 'push', '-u', 'origin', req.branch] };
  }
}
const okExec = async (): Promise<ExecResult> => ({ code: 0, stdout: '', stderr: '' });
const ssh: SshExecutor = { run: okExec };
const github: GitHubExecutor = { run: okExec };

interface Env {
  f: Fixture;
  ctx: AppContext;
  app: FastifyInstance;
  bb: FakeBitbucket;
  push: FakePush;
}

const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.ctx.indexer.run('test teardown').catch(() => undefined);
    await e.app.close();
    await e.ctx.close();
    e.f.cleanup();
  }
});

async function setup(): Promise<Env> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  f.write('_agent-command-center/CLAUDE.md', '# ACC\n');
  const claude = buildClaudeConfig(f.root);
  const bb = new FakeBitbucket();
  const push = new FakePush();
  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    claudeConfigDir: claude.dir,
    claudeUserConfigFile: claude.userConfigFile,
    sshExecutor: ssh,
    githubExecutor: github,
    pushExecutor: push,
    bitbucketFetch: bb.fetch,
  });
  const app = await buildApp(ctx);
  ctx.catalog.scan();
  seedAccounts(ctx, PERSONAL);
  const env = { f, ctx, app, bb, push };
  envs.push(env);
  return env;
}

async function add(e: Env, over: object = {}): Promise<AccountView> {
  const res = await e.app.inject({ method: 'POST', url: '/api/accounts', payload: { ...INPUT, ...over } });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.body).not.toContain(BB_TOKEN);
  return (res.json() as AccountResult).account;
}

function dbBytes(e: Env): string {
  return ['', '-wal', '-shm']
    .map((s) => e.f.config.dbPath + s)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('');
}

describe('Bitbucket accounts', () => {
  it('checks the token with reads only, and stores it in a mode 600 file that no route returns', async () => {
    const e = await setup();
    const account = await add(e);
    expect(account).toMatchObject({
      kind: 'bitbucket',
      label: 'Team',
      identifier: 'octo-office',
      settings: { email: INPUT.email, workspace: 'team-ws', projectKey: 'OPS' },
      secretConfigured: true,
      lastCheck: { ok: true, message: 'Bitbucket accepted the token for Octo Office, and it can see the workspace team-ws.' },
    });
    expect(e.bb.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET https://api.bitbucket.org/2.0/user', 'GET https://api.bitbucket.org/2.0/workspaces/team-ws']);
    const basic = Buffer.from(`${INPUT.email}:${BB_TOKEN}`).toString('base64');
    for (const c of e.bb.calls) expect(c.headers.Authorization).toBe(`Basic ${basic}`);

    const file = path.join(e.f.dataDir, 'bitbucket.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 2, accounts: { [account.id]: { token: BB_TOKEN } } });
    expect(dbBytes(e)).not.toContain(BB_TOKEN);
    expect((await e.app.inject({ method: 'GET', url: '/api/accounts' })).body).not.toContain(BB_TOKEN);

    // A change without a token keeps the saved token.
    const again = await e.app.inject({ method: 'PATCH', url: `/api/accounts/${account.id}`, payload: { workspace: 'team-ws-2' } });
    expect(again.statusCode).toBe(200);
    expect(again.body).not.toContain(BB_TOKEN);
    expect(again.json().account.settings.workspace).toBe('team-ws-2');
    expect(JSON.parse(readFileSync(file, 'utf8')).accounts[account.id].token).toBe(BB_TOKEN);
  });

  it('refuses bad input without quoting the token', async () => {
    const e = await setup();
    const cases: [object, RegExp][] = [
      [{ token: undefined }, /token is empty/],
      [{ token: `${BB_TOKEN} x` }, /space or a control character/],
      [{ email: 'not-an-email' }, /email address/],
      [{ workspace: 'bad/ws' }, /workspace may hold only/],
      [{ projectKey: '1bad' }, /project key/],
      [{ commitEmail: 'nope' }, /commit email/],
    ];
    for (const [over, re] of cases) {
      const res = await e.app.inject({ method: 'POST', url: '/api/accounts', payload: { ...INPUT, ...over } });
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(res.json().error).toMatch(re);
      expect(res.body).not.toContain(BB_TOKEN);
    }
    expect(existsSync(path.join(e.f.dataDir, 'bitbucket.json'))).toBe(false);
    expect(e.bb.calls).toEqual([]);
  });

  it('keeps an account whose token Bitbucket refused, with a failed check', async () => {
    const e = await setup();
    e.bb.status = 401;
    const account = await add(e);
    expect(account).toMatchObject({ identifier: INPUT.email, secretConfigured: true, lastCheck: { ok: false } });
    expect(account.lastCheck!.message).toMatch(/^Bitbucket refused the token\./);
    e.bb.status = 200;
    const res = await e.app.inject({ method: 'POST', url: `/api/accounts/${account.id}/check` });
    expect(res.json().account).toMatchObject({ identifier: 'octo-office', lastCheck: { ok: true } });
    expect(res.body).not.toContain(BB_TOKEN);
  });
});

describe('creating a project with a Bitbucket remote', () => {
  const form: CreationForm = {
    name: 'Shift Planner',
    description: 'Plans the weekly shifts.',
    instructions: 'Keep it simple.',
    kind: 'code',
    vcAccountId: 'set-by-each-test',
    asanaAccountId: null,
    template: 'none',
    addons: [],
    catalogItems: [],
    bundles: [],
  };

  async function preview(e: Env, f: CreationForm): Promise<CreationPreview> {
    const res = await e.app.inject({ method: 'POST', url: '/api/creation/preview', payload: f });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().preview as CreationPreview;
  }

  it('makes a GitHub remote for a GitHub account, and refuses a Bitbucket account without a token', async () => {
    const e = await setup();
    // The account's kind decides the remote (Phase 8 spec section 2, item 15).
    const personal = await preview(e, { ...form, vcAccountId: 'personal' });
    expect(personal.remote.kind).toBe('github');
    seedAccounts(e.ctx, BITBUCKET);
    const unset = await preview(e, { ...form, vcAccountId: 'bb' });
    expect(unset.problems.join(' ')).toMatch(/no token for the Bitbucket account "Team"/);
    expect(e.bb.calls).toEqual([]);
  });

  it('previews the repo, needs its own confirmation, and then creates it and pushes', async () => {
    const e = await setup();
    const account = await add(e);
    e.bb.calls = [];
    const created = { ...form, vcAccountId: account.id };
    const p = await preview(e, created);
    expect(p.problems).toEqual([]);
    expect(p.remote).toMatchObject({ kind: 'bitbucket', url: 'https://bitbucket.org/team-ws/shift-planner.git', bitbucketRepo: 'team-ws/shift-planner' });
    expect(p.remote.commands[0]!.where).toBe('bitbucket');
    expect(p.remote.commands[0]!.argv.slice(0, 2)).toEqual(['POST', 'https://api.bitbucket.org/2.0/repositories/team-ws/shift-planner']);
    expect(JSON.stringify(p)).not.toContain(BB_TOKEN);

    const bad = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...created, planKey: p.planKey } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('"confirmBitbucketRepo": "team-ws/shift-planner"');
    expect(e.bb.calls).toEqual([]);

    const res = await e.app.inject({
      method: 'POST',
      url: '/api/creation',
      payload: { ...created, planKey: p.planKey, confirmBitbucketRepo: 'team-ws/shift-planner' },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).not.toContain(BB_TOKEN);
    expect(e.bb.calls).toHaveLength(1);
    expect(e.bb.calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.bitbucket.org/2.0/repositories/team-ws/shift-planner',
      body: { scm: 'git', is_private: true, description: 'Plans the weekly shifts.', project: { key: 'OPS' } },
    });
    expect(e.push.calls).toHaveLength(1);
    expect(e.push.calls[0]).toMatchObject({ remoteKind: 'bitbucket', branch: 'main', githubLogin: null, sshKeyPath: null, bitbucketAccountId: account.id });
    expect(dbBytes(e)).not.toContain(BB_TOKEN);
  });
});

describe('gitAuthConfig', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GH_TOKEN: 'gho_leftover',
    GITHUB_TOKEN: 'ghp_leftover',
    ACC_BITBUCKET_TOKEN: 'old',
    GIT_ASKPASS: '/bin/echo',
    GIT_SSH_COMMAND: 'ssh -i /elsewhere',
  };

  it('puts the Bitbucket token only in the environment', () => {
    const { config, env } = gitAuthConfig({ kind: 'bitbucket', username: 'x-bitbucket-api-token-auth', token: BB_TOKEN }, base);
    expect(config.join(' ')).not.toContain(BB_TOKEN);
    expect(config).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', `credential.helper=${ENV_CREDENTIAL_HELPER}`]);
    expect(ENV_CREDENTIAL_HELPER).not.toContain(BB_TOKEN);
    expect(env.ACC_BITBUCKET_TOKEN).toBe(BB_TOKEN);
    expect(env.ACC_BITBUCKET_USER).toBe('x-bitbucket-api-token-auth');
    for (const k of SCRUBBED_ENV.filter((k) => !k.startsWith('ACC_BITBUCKET'))) expect(env[k], k).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('puts the GitHub token only in GH_TOKEN', () => {
    const { config, env } = gitAuthConfig({ kind: 'github', token: 'gho_fakeGitHubToken' }, base);
    expect(config.join(' ')).not.toContain('gho_fakeGitHubToken');
    expect(config).toContain('credential.helper=!gh auth git-credential');
    expect(env.GH_TOKEN).toBe('gho_fakeGitHubToken');
    for (const k of SCRUBBED_ENV.filter((k) => k !== 'GH_TOKEN')) expect(env[k], k).toBeUndefined();
  });

  it('removes every credential for an anonymous command', () => {
    const { config, env } = gitAuthConfig({ kind: 'none' }, base);
    expect(config).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=']);
    for (const k of SCRUBBED_ENV.filter((k) => k !== 'GIT_SSH_COMMAND')) expect(env[k], k).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
  });
});
