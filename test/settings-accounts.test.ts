// The model settings and the split GitHub login volumes on the Settings page
// (milestone M18, spec sections 6.10 item 1a, 6.16 item 7, and 6.20 items 7
// to 10). Every Docker call goes to a fake, and every login and token is
// invented. No test reads a real gh volume or calls GitHub.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { CHECK_SCRIPT, FILL_SCRIPT, parseHostsYml, scrubSecrets, volumeState } from '../src/server/accounts/gh-volumes.js';
import { placeholderWarnings } from '../src/server/accounts/identity-settings.js';
import type { GhFillPreview, GhVolumesReport, ModelSettingsView } from '../src/shared/accounts.js';
import type { Project } from '../src/shared/types.js';
import { DEFAULT_VOLUMES } from '../src/server/runtime/constants.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeGhDocker, hostsYml } from './helpers/fake-gh-docker.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const VOL = { personal: 'acc-test-m18-gh-personal', work: 'acc-test-m18-gh-work' };
const LOGIN = { personal: 'octo-home', work: 'octo-office' };
const TOKEN = { personal: 'gho_FAKEhomeTOKEN1111111111', work: 'gho_FAKEofficeTOKEN22222222' };

describe('model settings', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  beforeEach(async () => {
    f = makeFixture();
    ctx = createContext(f.config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/models', payload });

  it('returns the stored values, the defaults, and the default guidance', async () => {
    const v = (await app.inject({ method: 'GET', url: '/api/settings/models' })).json() as ModelSettingsView;
    expect(v.settings).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5', subagentModel: 'sonnet', modelGuidance: '' });
    expect(v.defaults).toEqual(v.settings);
    expect(v.defaultModelGuidance).toContain('Haiku helpers for searching and reading');
  });

  it('saves valid values, reports each change, and the sessions read them', async () => {
    const res = await put({ opus: ' claude-opus-6-0 ', haiku: 'claude-haiku-4-5', subagentModel: 'Haiku', modelGuidance: '  Use Haiku helpers for everything.  ' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ModelSettingsView & { changes: { field: string; before: string; after: string }[] };
    expect(body.settings).toMatchObject({ opus: 'claude-opus-6-0', subagentModel: 'haiku', modelGuidance: 'Use Haiku helpers for everything.' });
    // The haiku ID did not change, so it has no entry.
    expect(body.changes).toEqual([
      { field: 'opus', before: 'claude-opus-5-5', after: 'claude-opus-6-0' },
      { field: 'subagentModel', before: 'sonnet', after: 'haiku' },
      { field: 'modelGuidance', before: '', after: 'Use Haiku helpers for everything.' },
    ]);
    // The session manager and ACC's own calls read these keys.
    expect(ctx.settings.get('models.opus')).toBe('claude-opus-6-0');
    expect(ctx.settings.get('sessions.subagentModel')).toBe('haiku');
    expect(ctx.settings.get('sessions.modelGuidance')).toBe('Use Haiku helpers for everything.');
  });

  it('accepts a dated Vertex ID and a model ID as the helper model', async () => {
    const res = await put({ sonnet: 'claude-sonnet-4-5@20250929', subagentModel: 'claude-haiku-4-5' });
    expect(res.statusCode).toBe(200);
    expect(ctx.settings.get('models.sonnet')).toBe('claude-sonnet-4-5@20250929');
    expect(ctx.settings.get('sessions.subagentModel')).toBe('claude-haiku-4-5');
  });

  it('refuses bad IDs, aliases as IDs, and long guidance', async () => {
    for (const payload of [{ opus: 'claude opus' }, { sonnet: "x'; rm -rf /" }, { haiku: 'haiku' }, { subagentModel: 'two words' }, { modelGuidance: 'x'.repeat(4001) }, { opus: '' }]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    }
    expect(ctx.settings.get('models.opus')).toBe('claude-opus-5-5');
    // Fastify drops unknown fields, as on every other route, so they change nothing.
    const other = await put({ other: 'x' });
    expect(other.statusCode).toBe(200);
    expect((other.json() as { changes: unknown[] }).changes).toEqual([]);
  });
});

describe('accounts and owner map settings (milestone M23)', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  beforeEach(async () => {
    f = makeFixture();
    ctx = createContext(f.config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const get = () => app.inject({ method: 'GET', url: '/api/settings/accounts' });
  const put = (account: 'personal' | 'work', payload: object) => app.inject({ method: 'PUT', url: `/api/settings/accounts/${account}`, payload });
  const putOwnerMap = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/accounts/owner-map', payload });

  it('reports the placeholder identities and flags both as placeholders', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { identities: unknown; ownerMap: unknown; placeholders: { personal: boolean; work: boolean } };
    expect(body.identities).toEqual(ctx.settings.get('accounts.identities'));
    expect(body.ownerMap).toEqual({});
    expect(body.placeholders).toEqual({ personal: true, work: true });
  });

  it('saves a real identity, reports the change, and the placeholder flag clears', async () => {
    const res = await put('personal', { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { identities: { personal: { login: string; name: string; email: string } }; placeholders: { personal: boolean; work: boolean }; changes: { field: string }[] };
    expect(body.identities.personal).toEqual({ login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' });
    expect(body.placeholders).toEqual({ personal: false, work: true });
    expect(body.changes.map((c) => c.field)).toEqual(['personal.login', 'personal.name', 'personal.email']);
    // The value now wins over the placeholder for every reader of accounts.identities.
    expect(ctx.settings.get('accounts.identities').personal.login).toBe('octo-personal');

    // Saving again with the same values makes no change.
    const again = await put('personal', { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' });
    expect((again.json() as { changes: unknown[] }).changes).toEqual([]);
  });

  it('updates one field at a time, leaving the others as they were', async () => {
    await put('work', { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' });
    const res = await put('work', { name: 'Jane W Example' });
    const body = res.json() as { identities: { work: { login: string; name: string; email: string } } };
    expect(body.identities.work).toEqual({ login: 'octo-work', name: 'Jane W Example', email: 'jane@work.invalid' });
  });

  it('refuses a bad login, name, or email with one sentence per problem', async () => {
    for (const payload of [{ login: 'not a login!' }, { login: '-starts-with-dash' }, { name: '' }, { email: 'not-an-email' }, { email: 'x'.repeat(201) }]) {
      const res = await put('personal', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(ctx.settings.get('accounts.identities').personal.login).toBe('your-personal-login');
  });

  it('refuses an unknown account, and drops an unknown field like every other route', async () => {
    expect((await put('none' as 'personal', { login: 'octo-x' })).statusCode).toBe(400);
    // Fastify drops unknown fields, as on every other route, so they change nothing.
    const res = await put('personal', { extra: 'x' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { changes: unknown[] }).changes).toEqual([]);
  });

  it('saves the owner map, replacing it, and validates owners and accounts', async () => {
    const res = await putOwnerMap({ 'octo-personal': 'personal', acmeworks: 'work' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { ownerMap: unknown }).ownerMap).toEqual({ 'octo-personal': 'personal', acmeworks: 'work' });
    expect(ctx.settings.get('accounts.ownerMap')).toEqual({ 'octo-personal': 'personal', acmeworks: 'work' });

    // A second save replaces the whole map rather than merging.
    const replaced = await putOwnerMap({ 'octo-work': 'work' });
    expect((replaced.json() as { ownerMap: unknown }).ownerMap).toEqual({ 'octo-work': 'work' });

    const bad = await putOwnerMap({ 'bad owner!': 'personal' });
    expect(bad.statusCode).toBe(400);
  });

  it('warns about every placeholder that matters, over the route and the pure function', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/placeholders' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { personalIdentity: boolean; workIdentity: boolean; vertexProjectId: boolean; nasInUse: boolean; hasWarning: boolean; messages: string[] };
    expect(body).toMatchObject({ personalIdentity: true, workIdentity: true, vertexProjectId: true, nasInUse: false, hasWarning: true });
    expect(body.messages.join(' ')).toContain('personal account');
    expect(body.messages.join(' ')).not.toContain('NAS'); // No project uses the NAS, so ACC stays quiet about it.

    // Saving real identities clears those two lines but not the Vertex one.
    await app.inject({ method: 'PUT', url: '/api/settings/accounts/personal', payload: { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' } });
    await app.inject({ method: 'PUT', url: '/api/settings/accounts/work', payload: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' } });
    const after = (await app.inject({ method: 'GET', url: '/api/settings/placeholders' })).json() as { personalIdentity: boolean; workIdentity: boolean; vertexProjectId: boolean };
    expect(after).toMatchObject({ personalIdentity: false, workIdentity: false, vertexProjectId: true });
  });

  it('mentions the NAS only once a project actually uses an ssh:// remote', () => {
    const fakeStore = { list: () => [{ gitRemote: 'ssh://octo-nas@nas.example.invalid/volume1/git/demo.git' } as Project] };
    const warnings = placeholderWarnings(ctx.settings, fakeStore);
    expect(warnings.nasInUse).toBe(true);
    expect(warnings.messages.join(' ')).toContain('NAS host');
    expect(warnings.messages.join(' ')).toContain('NAS SSH user');
  });
});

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
      runtime: { volumes: { ...DEFAULT_VOLUMES, ghPersonal: VOL.personal, ghWork: VOL.work, ghShared: 'acc-test-m18-gh-shared' } },
      ghVolumes: {
        runner: docker,
        image: 'acc-runner:test-m18',
        tokenReader: async (login) => {
          reads.push(login);
          const entry = Object.entries(LOGIN).find(([, l]) => l === login);
          if (!entry) throw new Error(`no token for ${login}`);
          return TOKEN[entry[0] as 'personal' | 'work'];
        },
        buildImage: async () => {
          builds++;
          docker.imageReady = true;
        },
      },
    });
    ctx.settings.set('accounts.identities', {
      personal: { login: LOGIN.personal, name: 'Test Person', email: 'home@example.invalid' },
      work: { login: LOGIN.work, name: 'Test Person', email: 'office@example.invalid' },
    });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const report = async (url = '/api/settings/github/volumes?refresh=1') => {
    const res = url.endsWith('/check') ? await app.inject({ method: 'POST', url }) : await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('gho_');
    return (res.json() as { report: GhVolumesReport }).report;
  };
  const preview = async (account: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/settings/github/volumes/${account}/preview` });
    expect(res.statusCode).toBe(200);
    return (res.json() as { preview: GhFillPreview }).preview;
  };
  const fill = (account: string, planKey: string) => app.inject({ method: 'POST', url: `/api/settings/github/volumes/${account}/fill`, payload: { planKey } });
  const fillRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=gh-volume-fill'));
  const checkRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=gh-volume-check'));

  it('reports each volume from a read-only, networkless check container and never mounts a missing volume', async () => {
    docker.volumes.set(VOL.work, [LOGIN.work]);
    const r = await report();
    const [personal, work] = r.volumes;
    expect(personal).toMatchObject({ account: 'personal', volume: VOL.personal, expectedLogin: LOGIN.personal, exists: false, state: 'missing' });
    expect(work).toMatchObject({ account: 'work', volume: VOL.work, exists: true, logins: [LOGIN.work], activeLogin: LOGIN.work, tokenInFile: true, state: 'ready' });
    expect(r.image).toEqual({ tag: 'acc-runner:test-m18', ready: true, building: false, error: null });

    // Only the existing volume got a check container.
    expect(checkRuns()).toHaveLength(1);
    const run = checkRuns()[0]!;
    expect(FakeGhDocker.mounts(run)).toEqual([VOL.work]);
    expect(run.args).toContain(`type=volume,source=${VOL.work},target=/gh,readonly`);
    expect(run.args.join(' ')).toContain('--network none');
    expect(run.args).toContain('acc.instance=dev');
    expect(run.args[run.args.length - 1]).toBe(CHECK_SCRIPT);
    expect(run.input).toBeNull();
    // The container is removed afterward.
    const name = run.args[run.args.indexOf('--name') + 1]!;
    expect(docker.removed).toContain(name);
    // A status check never reads a token.
    expect(reads).toEqual([]);
  });

  it('keeps the last report until Dave checks again', async () => {
    await report();
    const before = checkRuns().length;
    await report('/api/settings/github/volumes');
    expect(checkRuns().length).toBe(before);
    await report('/api/settings/github/volumes/check');
    expect(checkRuns().length).toBeGreaterThanOrEqual(before);
  });

  it('previews a fill in sentences, says that it contacts GitHub, and writes nothing', async () => {
    const p = await preview('personal');
    expect(p).toMatchObject({ account: 'personal', login: LOGIN.personal, volume: VOL.personal, contactsGitHub: true, problems: [] });
    const text = p.actions.join(' ');
    expect(text).toContain(`gh auth token --user ${LOGIN.personal}`);
    expect(text).toContain(`Docker creates the volume ${VOL.personal}`);
    expect(text).toContain(`mounts only the volume ${VOL.personal}`);
    expect(text).toContain('standard input, never on a command line');
    expect(text).toContain('contacts GitHub');
    expect(text).toContain(`The work login ${LOGIN.work} stays out of ${VOL.personal}.`);
    expect(fillRuns()).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it('fills one volume with only its own login, passing the token over stdin', async () => {
    const p = await preview('personal');
    const res = await fill('personal', p.planKey);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(TOKEN.personal);
    const body = res.json() as { result: { ok: boolean; message: string; status: { state: string; logins: string[] } } };
    expect(body.result.ok).toBe(true);
    expect(body.result.status).toMatchObject({ state: 'ready', logins: [LOGIN.personal] });
    expect(body.result.message).toContain(`now holds only ${LOGIN.personal}`);

    // ACC read exactly one token, for the personal login.
    expect(reads).toEqual([LOGIN.personal]);
    const run = fillRuns()[0]!;
    expect(FakeGhDocker.mounts(run)).toEqual([VOL.personal]);
    expect(run.args).toContain(`type=volume,source=${VOL.personal},target=/home/vscode/.config/gh`);
    expect(run.args[run.args.length - 1]).toBe(FILL_SCRIPT);
    expect(run.args.join(' ')).not.toContain(TOKEN.personal);
    expect(run.input).toBe(`${TOKEN.personal}\n`);
    expect(run.holdStdin).toBe(true);
    expect(run.args).toContain('acc.kind=gh-volume-fill');
    expect(docker.removed).toContain(run.args[run.args.indexOf('--name') + 1]);
    // No token reaches SQLite.
    const dump = JSON.stringify(ctx.db.prepare("SELECT * FROM settings").all());
    expect(dump).not.toContain(TOKEN.personal);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.personal]);
    expect(docker.volumes.has(VOL.work)).toBe(false);
  });

  it('never puts both logins into one volume', async () => {
    // 1. Filling both accounts leaves each volume with only its own login.
    for (const account of ['personal', 'work'] as const) {
      const p = await preview(account);
      expect((await fill(account, p.planKey)).statusCode).toBe(200);
    }
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.personal]);
    expect(docker.volumes.get(VOL.work)).toEqual([LOGIN.work]);
    for (const run of fillRuns()) expect(FakeGhDocker.mounts(run)).toHaveLength(1);
    expect(reads).toEqual([LOGIN.personal, LOGIN.work]);
    // Each fill mounted its own account's volume and carried its own account's token.
    expect(FakeGhDocker.mounts(fillRuns()[0]!)).toEqual([VOL.personal]);
    expect(fillRuns()[0]!.input).toBe(`${TOKEN.personal}\n`);
    expect(FakeGhDocker.mounts(fillRuns()[1]!)).toEqual([VOL.work]);
    expect(fillRuns()[1]!.input).toBe(`${TOKEN.work}\n`);

    // 2. A volume that holds the other account's login is refused. The fake gh would add the second login.
    docker.volumes.set(VOL.personal, [LOGIN.work]);
    const wrong = await preview('personal');
    expect(wrong.current.state).toBe('wrong');
    expect(wrong.problems.join(' ')).toContain(`instead of ${LOGIN.personal}`);
    const refused = await fill('personal', wrong.planKey);
    expect(refused.statusCode).toBe(409);
    expect(docker.volumes.get(VOL.personal)).toEqual([LOGIN.work]);

    // 3. A volume that already holds both is reported and refused.
    docker.volumes.set(VOL.work, [LOGIN.work, LOGIN.personal]);
    const mixed = await preview('work');
    expect(mixed.current.state).toBe('mixed');
    expect((await fill('work', mixed.planKey)).statusCode).toBe(409);
    expect(fillRuns()).toHaveLength(2);
    expect(reads).toEqual([LOGIN.personal, LOGIN.work]);

    // 4. Settings that give both accounts one login are refused too.
    docker.volumes.delete(VOL.work);
    ctx.settings.set('accounts.identities', {
      personal: { login: LOGIN.personal, name: 'Test Person', email: 'home@example.invalid' },
      work: { login: LOGIN.personal, name: 'Test Person', email: 'office@example.invalid' },
    });
    const same = await preview('work');
    expect(same.problems.join(' ')).toContain('same GitHub login');
    expect((await fill('work', same.planKey)).statusCode).toBe(409);
    expect(fillRuns()).toHaveLength(2);
  });

  it('answers 409 with a new preview for a stale plan key and writes nothing', async () => {
    const p = await preview('work');
    docker.volumes.set(VOL.work, []);
    const res = await fill('work', p.planKey);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; preview: GhFillPreview };
    expect(body.error).toContain('changed after you saw the preview');
    expect(body.preview.current.state).toBe('empty');
    expect(body.preview.planKey).not.toBe(p.planKey);
    expect(reads).toEqual([]);
    expect(fillRuns()).toHaveLength(0);
    expect((await fill('work', 'not-a-key')).statusCode).toBe(409);
  });

  it('reports a refused token without the token in the answer', async () => {
    const p = await preview('work');
    docker.failNextFill = `error validating token: HTTP 401: Bad credentials ${TOKEN.work}`;
    const res = await fill('work', p.planKey);
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain(TOKEN.work);
    expect((res.json() as { error: string }).error).toContain('gh could not sign in');
    expect((res.json() as { error: string }).error).toContain('[token]');
  });

  it('reports a token that ACC cannot read without starting a container', async () => {
    ctx.settings.set('accounts.identities', {
      personal: { login: 'octo-unknown', name: 'Test Person', email: 'home@example.invalid' },
      work: { login: LOGIN.work, name: 'Test Person', email: 'office@example.invalid' },
    });
    const p = await preview('personal');
    const res = await fill('personal', p.planKey);
    expect(res.statusCode).toBe(502);
    expect(fillRuns()).toHaveLength(0);
  });

  it('needs the image, and builds it only when Dave asks', async () => {
    docker.imageReady = false;
    docker.volumes.set(VOL.work, [LOGIN.work]);
    const r = await report();
    expect(r.image.ready).toBe(false);
    expect(r.volumes[1]!.state).toBe('unknown');
    expect(checkRuns()).toHaveLength(0);
    const p = await preview('work');
    expect(p.problems.join(' ')).toContain('Build the acc-runner:test-m18 image first');
    expect(builds).toBe(0);
    const res = await app.inject({ method: 'POST', url: '/api/settings/github/volumes/image' });
    expect(res.statusCode).toBe(202);
    await ctx.ghVolumes.settled();
    expect(builds).toBe(1);
    expect((await report()).volumes[1]!.state).toBe('ready');
  });

  it('refuses an unknown account', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/settings/github/volumes/none/preview' })).statusCode).toBe(400);
    expect((await fill('both', 'x')).statusCode).toBe(400);
  });

  it('reports a Docker failure as an error state', async () => {
    const f2 = makeFixture();
    const off = createContext(f2.config, { describer: new FakeDescriber() });
    try {
      const r = await off.ghVolumes.report(true);
      expect(r.volumes.every((v) => v.state === 'error')).toBe(true);
      expect(r.volumes[0]!.message).toContain('could not ask Docker');
    } finally {
      await off.close();
      f2.cleanup();
    }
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
    const state = volumeState({ account: 'personal', volume: 'v', expectedLogin: 'octo-home', exists: true, parsed });
    expect(state.state).toBe('ready');
    expect(state.otherHosts).toEqual(['ghe.example.invalid']);
    expect(state.message).toContain('ghe.example.invalid');
  });

  it('treats a login without a stored token as empty', () => {
    const parsed = parseHostsYml(['github.com:', '    users:', '        octo-home: {}', '    user: octo-home', ''].join('\n'));
    expect(parsed['github.com']!.tokenInFile).toBe(false);
    expect(volumeState({ account: 'personal', volume: 'v', expectedLogin: 'Octo-Home', exists: true, parsed }).state).toBe('empty');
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
