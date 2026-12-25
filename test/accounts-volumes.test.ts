// The login volumes of GitHub and Bitbucket accounts (spec section 6.10, items
// 1a and 6, and Phase 8 spec sections 5.1 to 5.3). Every Docker call goes to a
// fake, and every login and token is invented. No test reads a real volume or
// calls GitHub or Bitbucket.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountFillPreview, AccountResult } from '../src/shared/account-model.js';
import { CHECK_SCRIPT, FILL_SCRIPT, parseHostsYml, STATUS_SCRIPT, volumeState } from '../src/server/accounts/gh-volumes.js';
import { AccountsStore } from '../src/server/accounts/store.js';
import { scrubSecrets } from '../src/server/accounts/volume-tools.js';
import { buildApp } from '../src/server/app.js';
import { BITBUCKET_GIT_USER } from '../src/server/bitbucket/client.js';
import {
  CHECK_SCRIPT as BITBUCKET_CHECK_SCRIPT,
  credentialLine,
  encodeCredentialPart,
  fillScript,
  parseCheckOutput,
  volumeState as bitbucketVolumeState,
} from '../src/server/bitbucket/volume.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { TARGETS } from '../src/server/runtime/constants.js';
import { BITBUCKET, BITBUCKET_VOLUME, GH_VOLUMES as VOL, NAS, PERSONAL, seedAccounts, WORK } from './helpers/accounts.js';
import { FakeBitbucketDocker } from './helpers/fake-bitbucket-docker.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeGhDocker, hostsYml } from './helpers/fake-gh-docker.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const LOGIN = { personal: PERSONAL.identifier, work: WORK.identifier };
const TOKEN = { personal: 'gho_FAKEhomeTOKEN1111111111', work: 'gho_FAKEofficeTOKEN22222222' };
const BB_TOKEN = 'ATATT3xFakeM24Token0123456789';
const IMAGE = 'acc-runner:test-accounts';

describe('GitHub login volumes', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let docker: FakeGhDocker;
  let reads: string[];
  let builds: number;

  beforeEach(async () => {
    f = makeFixture();
    docker = new FakeGhDocker();
    docker.tokenLogins.set(TOKEN.personal, LOGIN.personal);
    docker.tokenLogins.set(TOKEN.work, LOGIN.work);
    reads = [];
    builds = 0;
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      accounts: {
        runner: docker,
        image: IMAGE,
        tokenReader: async (login) => {
          reads.push(login);
          const token = login === LOGIN.personal ? TOKEN.personal : login === LOGIN.work ? TOKEN.work : null;
          if (!token) throw new Error(`no token for ${login}`);
          return token;
        },
        buildImage: async () => {
          builds++;
          docker.imageReady = true;
        },
      },
    });
    seedAccounts(ctx, { ...PERSONAL, loginFilled: false }, { ...WORK, loginFilled: false }, NAS);
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const preview = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/accounts/${id}/fill` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('gho_');
    return res.json() as AccountFillPreview;
  };
  const fill = (id: string, planKey: string) => app.inject({ method: 'POST', url: `/api/accounts/${id}/fill`, payload: { planKey } });
  const check = async (id: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/accounts/${id}/check` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('gho_');
    return (res.json() as AccountResult).account;
  };
  const fillRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=gh-volume-fill'));
  const checkRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=gh-volume-check'));

  it('checks a login in read-only containers that mount only that volume, and never mounts a missing volume', async () => {
    const missing = await check('personal');
    expect(missing).toMatchObject({ secretConfigured: false, lastCheck: { ok: false, message: expect.stringContaining(`no volume named ${VOL.personal}`) } });
    expect(docker.runs).toEqual([]);

    docker.volumes.set(VOL.work, [LOGIN.work]);
    const ready = await check('work');
    expect(ready).toMatchObject({ secretConfigured: true, lastCheck: { ok: true, message: `GitHub accepted the login of ${LOGIN.work}.` } });
    // The first container reads the file without network. The second one asks GitHub.
    expect(checkRuns().map((r) => r.args[r.args.length - 1])).toEqual([CHECK_SCRIPT, STATUS_SCRIPT]);
    expect(checkRuns()[0]!.args.join(' ')).toContain('--network none');
    for (const run of checkRuns()) {
      expect(FakeGhDocker.mounts(run)).toEqual([VOL.work]);
      expect(run.args).toContain(`type=volume,source=${VOL.work},target=/gh,readonly`);
      expect(run.args).toContain('acc.instance=dev');
      expect(run.input).toBeNull();
      expect(docker.removed).toContain(run.args[run.args.indexOf('--name') + 1]!);
    }
    // A check never reads a token.
    expect(reads).toEqual([]);
  });

  it('reports a login that GitHub refuses, without the token', async () => {
    docker.volumes.set(VOL.work, [LOGIN.work]);
    docker.githubAccepts = false;
    const a = await check('work');
    expect(a.lastCheck).toMatchObject({ ok: false });
    expect(a.lastCheck!.message).toContain(`did not accept the login of ${LOGIN.work}`);
  });

  it('previews a fill in sentences, says that it contacts GitHub, and writes nothing', async () => {
    const p = await preview('personal');
    expect(p).toMatchObject({ accountId: 'personal', volume: VOL.personal, problems: [] });
    const text = p.actions.join(' ');
    expect(text).toContain(`gh auth token --user ${LOGIN.personal}`);
    expect(text).toContain(`Docker creates the volume ${VOL.personal}`);
    expect(text).toContain(`mounts only the volume ${VOL.personal}`);
    expect(text).toContain('standard input, never on a command line');
    expect(text).toContain('contacts GitHub');
    expect(JSON.stringify(p)).not.toContain(VOL.work);
    expect(fillRuns()).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it('fills one volume with only its own login, passing the token over stdin', async () => {
    const p = await preview('personal');
    const res = await fill('personal', p.planKey);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(TOKEN.personal);
    expect((res.json() as AccountResult).account).toMatchObject({ secretConfigured: true, lastCheck: { ok: true } });

    // ACC read exactly one token, for this account's login.
    expect(reads).toEqual([LOGIN.personal]);
    const run = fillRuns()[0]!;
    expect(FakeGhDocker.mounts(run)).toEqual([VOL.personal]);
    expect(run.args).toContain(`type=volume,source=${VOL.personal},target=/home/vscode/.config/gh`);
    expect(run.args[run.args.length - 1]).toBe(FILL_SCRIPT);
    expect(run.args.join(' ')).not.toContain(TOKEN.personal);
    expect(run.input).toBe(`${TOKEN.personal}\n`);
    expect(run.holdStdin).toBe(true);
    expect(docker.removed).toContain(run.args[run.args.indexOf('--name') + 1]);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.personal]);
    expect(docker.volumes.has(VOL.work)).toBe(false);
  });

  it('never puts two logins into one volume', async () => {
    // 1. Filling both accounts leaves each volume with only its own login.
    for (const id of ['personal', 'work'] as const) expect((await fill(id, (await preview(id)).planKey)).statusCode).toBe(200);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.personal]);
    expect(docker.volumes.get(VOL.work)).toEqual([LOGIN.work]);
    expect(fillRuns().map((r) => [FakeGhDocker.mounts(r), r.input])).toEqual([
      [[VOL.personal], `${TOKEN.personal}\n`],
      [[VOL.work], `${TOKEN.work}\n`],
    ]);

    // 2. A volume that holds another login is refused. The fake gh would add the second login.
    docker.volumes.set(VOL.personal, [LOGIN.work]);
    const wrong = await preview('personal');
    expect(wrong.problems.join(' ')).toContain(`instead of ${LOGIN.personal}`);
    expect((await fill('personal', wrong.planKey)).statusCode).toBe(409);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.work]);

    // 3. A volume that already holds both is reported and refused.
    docker.volumes.set(VOL.work, [LOGIN.work, LOGIN.personal]);
    const mixed = await preview('work');
    expect(mixed.problems.join(' ')).toContain('must hold only one login');
    expect((await fill('work', mixed.planKey)).statusCode).toBe(409);
    expect(fillRuns()).toHaveLength(2);
    expect(reads).toEqual([LOGIN.personal, LOGIN.work]);
  });

  it('answers 409 with a new preview for a stale plan key and writes nothing', async () => {
    const p = await preview('work');
    docker.volumes.set(VOL.work, []);
    const res = await fill('work', p.planKey);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; preview: AccountFillPreview };
    expect(body.error).toContain('changed after you saw the preview');
    expect(body.preview.planKey).not.toBe(p.planKey);
    expect(reads).toEqual([]);
    expect(fillRuns()).toHaveLength(0);
    expect((await fill('work', 'not-a-key')).statusCode).toBe(409);
  });

  it('reports a refused token without the token in the answer', async () => {
    const p = await preview('work');
    docker.failNextFill = `error validating token: HTTP 401: Bad credentials ${TOKEN.work}`;
    const res = await fill('work', p.planKey);
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain(TOKEN.work);
    expect((res.json() as { error: string }).error).toContain('gh could not sign in');
    expect((res.json() as { error: string }).error).toContain('[token]');
  });

  it('reports a token that ACC cannot read without starting a fill', async () => {
    new AccountsStore(ctx.db).update('personal', { identifier: 'octo-unknown' });
    expect((await fill('personal', (await preview('personal')).planKey)).statusCode).toBe(503);
    expect(fillRuns()).toHaveLength(0);
  });

  it('builds a missing image for a fill, and still refuses a volume that holds another login', async () => {
    docker.imageReady = false;
    const p = await preview('work');
    expect(p.warnings.join(' ')).toContain(`ACC builds the ${IMAGE} image first`);
    expect(builds).toBe(0);
    expect((await fill('work', p.planKey)).statusCode).toBe(200);
    expect(builds).toBe(1);

    docker.imageReady = false;
    docker.volumes.set(VOL.personal, [LOGIN.work]);
    const blind = await preview('personal');
    expect(blind.problems).toEqual([]);
    const res = await fill('personal', blind.planKey);
    expect(res.statusCode).toBe(503);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.work]);
    expect(reads).toEqual([LOGIN.work]);
  });

  it('reports the image and builds it when the page asks', async () => {
    docker.imageReady = false;
    expect((await app.inject({ method: 'GET', url: '/api/accounts/image' })).json().image).toEqual({ tag: IMAGE, ready: false, building: false, error: null });
    expect((await app.inject({ method: 'POST', url: '/api/accounts/image' })).statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 20));
    expect(builds).toBe(1);
    expect((await app.inject({ method: 'GET', url: '/api/accounts/image' })).json().image).toMatchObject({ ready: true });
  });

  it('refuses an unknown account and a kind without a login volume', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/accounts/nobody/fill' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/accounts/nas/fill' })).statusCode).toBe(400);
    expect((await fill('nas', 'x')).statusCode).toBe(400);
  });

  it('reports a Docker failure as a failed check and as a problem in the preview', async () => {
    const f2 = makeFixture();
    const off = createContext(f2.config, { describer: new FakeDescriber() });
    try {
      seedAccounts(off, PERSONAL);
      expect((await off.accounts.check('personal')).account.lastCheck).toMatchObject({ ok: false, message: expect.stringContaining('could not ask Docker') });
      expect((await off.accounts.fillPreview('personal')).problems.join(' ')).toContain('could not ask Docker');
    } finally {
      await off.close();
      f2.cleanup();
    }
  });
});

describe('Bitbucket login volumes', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let docker: FakeBitbucketDocker;

  beforeEach(async () => {
    f = makeFixture();
    docker = new FakeBitbucketDocker();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      accounts: { runner: docker, image: IMAGE, buildImage: async () => void (docker.imageReady = true) },
      bitbucketFetch: async (url) => {
        const data = url.endsWith('/user') ? { display_name: 'Jane Example', username: BITBUCKET.identifier } : { slug: 'team-ws' };
        return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
      },
    });
    seedAccounts(ctx, { ...BITBUCKET, loginFilled: false });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const saveToken = () => ctx.bitbucket.tokens.set('bb', BB_TOKEN);
  const preview = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/accounts/bb/fill' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(BB_TOKEN);
    return res.json() as AccountFillPreview;
  };
  const fill = (planKey: string) => app.inject({ method: 'POST', url: '/api/accounts/bb/fill', payload: { planKey } });
  const fillRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=bitbucket-volume-fill'));

  it('reads the volume in a read-only container without network, and never creates a missing one', async () => {
    saveToken();
    await preview();
    expect(docker.runs).toEqual([]);
    docker.volumes.set(BITBUCKET_VOLUME, '');
    await preview();
    const run = docker.runs[0]!;
    expect(FakeBitbucketDocker.mounts(run)).toEqual([BITBUCKET_VOLUME]);
    expect(run.args).toContain(`type=volume,source=${BITBUCKET_VOLUME},target=/bb,readonly`);
    expect(run.args.join(' ')).toContain('--network none');
    expect(run.args[run.args.length - 1]).toBe(BITBUCKET_CHECK_SCRIPT);
    expect(run.input).toBeNull();
    expect(docker.removed).toContain(run.args[run.args.indexOf('--name') + 1]!);
  });

  it('refuses a fill without a token, and a volume that holds something else', async () => {
    const p = await preview();
    expect(p.problems.join(' ')).toContain('no Bitbucket token for this account');
    expect((await fill(p.planKey)).statusCode).toBe(409);
    saveToken();
    for (const line of ['https://someone:tok@example.invalid', 'https://not-the-bitbucket-user:tok@bitbucket.org', 'garbage']) {
      docker.volumes.set(BITBUCKET_VOLUME, line);
      if (line === 'garbage') docker.badShape.add(BITBUCKET_VOLUME);
      const bad = await preview();
      expect(bad.problems).toHaveLength(1);
      expect(JSON.stringify(bad)).not.toContain(line);
      expect((await fill(bad.planKey)).statusCode).toBe(409);
    }
    expect(fillRuns()).toHaveLength(0);
  });

  it('fills the volume with the credential line over stdin, without network', async () => {
    saveToken();
    const p = await preview();
    expect(p).toMatchObject({ accountId: 'bb', volume: BITBUCKET_VOLUME, problems: [] });
    const text = p.actions.join(' ');
    for (const part of [`Docker creates the volume ${BITBUCKET_VOLUME}`, `mounts only the volume ${BITBUCKET_VOLUME}`, 'no network access', BITBUCKET_GIT_USER]) expect(text).toContain(part);
    expect(fillRuns()).toHaveLength(0);

    const res = await fill(p.planKey);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(BB_TOKEN);
    const run = fillRuns()[0]!;
    expect(FakeBitbucketDocker.mounts(run)).toEqual([BITBUCKET_VOLUME]);
    expect(run.args[run.args.length - 1]).toBe(fillScript(TARGETS.bitbucket));
    expect(run.args.join(' ')).not.toContain(BB_TOKEN);
    expect(run.input).toBe(`${credentialLine(BITBUCKET_GIT_USER, BB_TOKEN)}\n`);
    expect(run.holdStdin).toBe(true);
    expect(run.args.join(' ')).toContain('--network none');
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM accounts').all())).not.toContain(BB_TOKEN);

    const checked = (await app.inject({ method: 'POST', url: '/api/accounts/bb/check' })).json() as AccountResult;
    expect(checked.account.lastCheck).toMatchObject({ ok: true });
    expect(checked.account.lastCheck!.message).not.toMatch(/not filled/);
  });

  it('answers 409 for a stale plan key, and says when a new token has not reached the volume', async () => {
    saveToken();
    const p = await preview();
    docker.volumes.set(BITBUCKET_VOLUME, '');
    const res = await fill(p.planKey);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { preview: AccountFillPreview }).preview.planKey).not.toBe(p.planKey);
    expect((await fill((await preview()).planKey)).statusCode).toBe(200);

    const patched = await app.inject({ method: 'PATCH', url: '/api/accounts/bb', payload: { token: `${BB_TOKEN}NEW` } });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.body).not.toContain(BB_TOKEN);
    const checked = (await app.inject({ method: 'POST', url: '/api/accounts/bb/check' })).json() as AccountResult;
    expect(checked.account.lastCheck!.message).toMatch(/login volume is not filled yet/);
  });
});

describe('hosts.yml parsing', () => {
  it('reads the multi-account layout', () => {
    const parsed = parseHostsYml(hostsYml(['octo-home', 'octo-office'], 'octo-home').replace(/(token:).*$/gm, '$1 "[present]"'));
    expect(parsed['github.com']).toEqual({ logins: ['octo-home', 'octo-office'], active: 'octo-home', tokenInFile: true });
  });

  it('reads the older single-account layout and other hosts', () => {
    const text = ['github.com:', '    oauth_token: "[present]"', '    user: octo-home', '    git_protocol: https', 'ghe.example.invalid:', '    user: octo-ent', ''].join('\n');
    const parsed = parseHostsYml(text);
    expect(parsed['github.com']).toEqual({ logins: ['octo-home'], active: 'octo-home', tokenInFile: true });
    const state = volumeState('v', 'octo-home', parsed);
    expect(state.state).toBe('ready');
    expect(state.message).toContain('ghe.example.invalid');
  });

  it('treats a login without a stored token as empty', () => {
    const parsed = parseHostsYml(['github.com:', '    users:', '        octo-home: {}', '    user: octo-home', ''].join('\n'));
    expect(parsed['github.com']!.tokenInFile).toBe(false);
    expect(volumeState('v', 'Octo-Home', parsed).state).toBe('empty');
  });

  it('hides tokens in text', () => {
    expect(scrubSecrets('bad gho_abcdefghij1234 and github_pat_ABCDEFGH_1234 and secret', 'secret')).toBe('bad [token] and [token] and [token]');
  });

  it('the check script hides every token value before it prints', () => {
    expect(CHECK_SCRIPT).toContain('"[present]"');
    expect(CHECK_SCRIPT).toContain('[hidden]');
    expect(FILL_SCRIPT).toContain('--with-token');
    expect(FILL_SCRIPT).not.toMatch(/--with-token\s+\S*\$token/);
  });
});

describe('bitbucket volume pure helpers', () => {
  it('percent-encodes the user name and the token so ":" and "@" can never be mistaken for the line\u2019s own separators', () => {
    expect(encodeCredentialPart('weird:user@name')).toBe('weird%3Auser%40name');
    const line = credentialLine('a:b@c', 'tok:en@value');
    expect(line).toBe('https://a%3Ab%40c:tok%3Aen%40value@bitbucket.org');
  });

  it('the check script never echoes raw text, only a user and a host marker', () => {
    expect(BITBUCKET_CHECK_SCRIPT).toContain('@@ACC-NO-CREDS@@');
    expect(BITBUCKET_CHECK_SCRIPT).toContain('@@ACC-BADSHAPE@@');
    expect(BITBUCKET_CHECK_SCRIPT).not.toContain('cat ');
  });

  it('parses the check script output', () => {
    expect(parseCheckOutput('@@ACC-NO-CREDS@@\n')).toEqual({ present: false, badShape: false, username: null, host: null });
    expect(parseCheckOutput('@@ACC-BADSHAPE@@\n')).toEqual({ present: true, badShape: true, username: null, host: null });
    expect(parseCheckOutput('user=x-bitbucket-api-token-auth\nhost=bitbucket.org\n')).toEqual({
      present: true,
      badShape: false,
      username: 'x-bitbucket-api-token-auth',
      host: 'bitbucket.org',
    });
  });

  it('volumeState reports missing for a volume Docker does not have', () => {
    const s = bitbucketVolumeState('v', null);
    expect(s.state).toBe('missing');
  });
});
