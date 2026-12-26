// Readiness, the setup routes, and the guard on the routes that add a project
// (Phase 8 spec sections 3, 4, and 7).
import type { FastifyInstance } from 'fastify';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NotReadyBody, ReadinessCheckId, SetupStatus } from '../src/shared/setup.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext, type ContextOptions } from '../src/server/context.js';
import { Docker } from '../src/server/runtime/docker.js';
import { checkBinaries, checkDocker, checkGoogleSignIn, checkWorkspace, explainModelError } from '../src/server/setup/checks.js';
import { addsProject } from '../src/server/setup/guard.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeAccounts, fakeAccount, FakeDocker } from './helpers/fake-setup.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

let f: Fixture;
let docker: FakeDocker;
let accounts: FakeAccounts;
let probes: { projectId: string; region: string; model: string }[];
let probeError: Error | null;
let now: Date | null;
let ctx: AppContext;
let app: FastifyInstance;

const HOST = '/Users/example/ws';
const REAL = { kind: 'vertex', projectId: 'example-project-1', region: 'global' };

async function open(opts: ContextOptions = {}): Promise<void> {
  ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    dockerRunner: docker,
    privateDefaults: null,
    setup: {
      accounts,
      runner: docker,
      probe: async (t) => {
        probes.push(t);
        if (probeError) throw probeError;
      },
      checks: { 'claude-binaries': () => ({ ok: true, message: 'ready' }) },
      selfRefs: () => ['self'],
      retryMs: 1,
      now: () => now ?? new Date(),
    },
    ...opts,
  });
  app = await buildApp(ctx);
}
async function shut(): Promise<void> {
  await ctx.setup.settled();
  await app.close();
  await ctx.close();
}
const status = async () => (await app.inject('/api/setup/status')).json<SetupStatus>();
const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
const check = async (...checks: ReadinessCheckId[]) => (await post('/api/setup/check', checks.length ? { checks } : undefined)).json<SetupStatus>();
const state = (s: SetupStatus, id: ReadinessCheckId) => s.checks.find((c) => c.id === id)!;
const saveProvider = (over = {}) => app.inject({ method: 'PUT', url: '/api/settings/provider', payload: { ...REAL, ...over } });
async function makeReady(): Promise<void> {
  await saveProvider();
  accounts.list = [fakeAccount('a', true)];
  expect((await check()).ready).toBe(true);
}

beforeEach(async () => {
  f = makeFixture();
  f.config.hostWorkspaceDir = null;
  f.write('alpha/CLAUDE.md', '# Alpha');
  docker = new FakeDocker({ [HOST]: f.workspace });
  docker.mount = { Type: 'bind', Source: `/host_mnt${HOST}/_acc/..`, Destination: f.workspace, RW: true };
  accounts = new FakeAccounts();
  probes = [];
  probeError = null;
  now = null;
  await open();
});
afterEach(async () => {
  await shut();
  f.cleanup();
});

describe('a fresh instance', () => {
  it('starts with every check unchecked, and reading the status runs nothing', async () => {
    const s = await status();
    expect(s).toMatchObject({ complete: false, ready: false, skipped: [], prefill: { provider: null } });
    expect(s.checks.map((c) => c.state)).toEqual(Array(7).fill('unchecked'));
    expect(docker.calls).toEqual([]);
  });

  it('blocks every route that adds a project, whatever the body, and names the failing checks', async () => {
    for (const url of ['/api/projects/add/folder', '/api/projects/add/clone', '/api/creation', '/api/projects/add/folder?x=1', '/api/projects/%61dd/folder']) {
      const res = await post(url, {});
      expect(res.statusCode, url).toBe(409);
      const body = res.json<NotReadyBody>();
      expect(body.code).toBe('setup-not-ready');
      expect(body.failing.map((c) => c.id)).toEqual(['provider', 'version-control']);
      expect(body.failing.every((c) => c.state === 'fail' && c.fix)).toBe(true);
      expect(body.error).toMatch(/Model provider, Version control account/);
    }
    expect(probes).toEqual([]);
    expect(ctx.store.list()).toEqual([]);
  });

  it('leaves previews and unrelated routes open', async () => {
    expect((await post('/api/projects/add/folder/preview', {})).statusCode).toBe(400);
    expect((await post('/api/creation/preview', {})).statusCode).toBe(400);
    expect((await app.inject('/api/projects')).statusCode).toBe(200);
  });

  it('refuses to finish setup before every check passes', async () => {
    const res = await post('/api/setup/complete');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('setup-not-ready');
    expect((await status()).complete).toBe(false);
  });

  it('finishes setup, and a new start keeps the flag and the results', async () => {
    await makeReady();
    expect((await post('/api/setup/complete')).json()).toMatchObject({ complete: true, ready: true });
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400); // The guard is open, so the body check answers.
    await shut();
    await open();
    expect(await status()).toMatchObject({ complete: true, ready: true });
    expect(probes).toHaveLength(1);
  });

  it('validates the check and skip bodies', async () => {
    expect((await post('/api/setup/check', { checks: ['nope'] })).statusCode).toBe(400);
    expect((await post('/api/setup/skip', { item: 'nope', skipped: true })).statusCode).toBe(400);
    await post('/api/setup/skip', { item: 'asana', skipped: true });
    expect((await post('/api/setup/skip', { item: 'asana', skipped: true })).json().skipped).toEqual(['asana']);
    expect((await post('/api/setup/skip', { item: 'asana', skipped: false })).json().skipped).toEqual([]);
  });
});

describe('the host path', () => {
  it('works in every service at once, and after a restart without another check', async () => {
    expect(ctx.translator.host).toBeNull();
    const s = await check('host-path');
    expect(state(s, 'docker').state).toBe('pass');
    expect(state(s, 'host-path')).toMatchObject({ state: 'pass', message: expect.stringContaining(HOST) });
    expect(ctx.translator.containerToHost(path.join(f.workspace, 'alpha'))).toBe(`${HOST}/alpha`);
    expect(ctx.addProject.status().hostWorkspaceDir).toBe(HOST);
    await shut();
    docker.calls.length = 0;
    await open();
    expect(ctx.translator.host?.root).toBe(HOST);
    expect(docker.calls).toEqual([]);
  });

  it('gives a project that had no host path one', async () => {
    const { addProjects } = await import('./helpers/add-projects.js');
    await addProjects(ctx, ['alpha']);
    expect(ctx.store.getByRelPath('alpha')!.hostPath).toBeNull();
    await check('host-path');
    await expect.poll(() => ctx.store.getByRelPath('alpha')!.hostPath).toBe(`${HOST}/alpha`);
  });

  it('keeps the stored path while Docker is down, and drops it once it is proven wrong', async () => {
    await check('host-path');
    docker.down = true;
    expect(state(await check('docker', 'host-path'), 'host-path')).toMatchObject({ state: 'fail', fix: 'Fix the Docker check first.' });
    expect(ctx.translator.host?.root).toBe(HOST);
    docker.down = false;
    const other = path.join(f.root, 'other');
    mkdirSync(other);
    writeFileSync(path.join(other, 'x'), '');
    docker.folders[HOST] = other;
    expect(state(await check('docker', 'host-path'), 'host-path').state).toBe('fail');
    expect(ctx.translator.host).toBeNull();
  });

  it('never lets a detected path replace HOST_WORKSPACE_DIR', async () => {
    await shut();
    f.config.hostWorkspaceDir = '/Users/example/wrong';
    await open();
    expect(state(await check('host-path'), 'host-path')).toMatchObject({ state: 'fail', fix: expect.stringMatching(/HOST_WORKSPACE_DIR/) });
    expect(ctx.translator.host?.root).toBe('/Users/example/wrong');
    expect(ctx.settings.get('setup.hostWorkspaceDir')).toBeNull();
  });
});

describe('the acc-runner image', () => {
  /** Makes the next build wait until the returned function ends it. */
  const holdBuild = () => {
    let end!: (error?: string) => void;
    docker.build = () => new Promise((r) => (end = (error) => r(error ? { code: 1, stdout: '', stderr: error } : { code: 0, stdout: '', stderr: '' })));
    return (error?: string) => end(error);
  };
  beforeEach(() => docker.images.delete('acc-runner:latest'));

  it('builds a missing image once in the background, and add requests answer 409 meanwhile', async () => {
    await saveProvider();
    accounts.list = [fakeAccount('a', true)];
    const end = holdBuild();
    const s = state(await check(), 'runner-image');
    expect(s).toMatchObject({ state: 'unchecked', running: true, message: expect.stringMatching(/building.*few minutes/) });
    await check('runner-image');
    const res = await post('/api/projects/add/folder', {});
    expect(res.statusCode).toBe(409);
    expect(res.json<NotReadyBody>().failing).toMatchObject([{ id: 'runner-image', running: true }]);
    expect(docker.builds).toBe(1);

    const events: boolean[] = [];
    ctx.bus.subscribe((e) => void (e.type === 'setup.changed' && events.push(e.data.ready)));
    end();
    await ctx.setup.settled();
    expect(events).toEqual([true]);
    expect(state(await status(), 'runner-image')).toMatchObject({ state: 'pass' });
    expect(state(await status(), 'runner-image').running).toBeUndefined();
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400);
  });

  it('reports a failed build, and only an explicit check builds again', async () => {
    docker.build = async () => ({ code: 1, stdout: '', stderr: 'no space left on device' });
    await check('runner-image');
    await ctx.setup.settled();
    expect(state(await status(), 'runner-image')).toMatchObject({ state: 'fail', message: expect.stringMatching(/no space left/), fix: expect.stringMatching(/run this check again/) });
    await post('/api/projects/add/folder', {});
    await ctx.setup.settled();
    expect(docker.builds).toBe(1);
    docker.build = async () => ({ code: 0, stdout: '', stderr: '' });
    await check('runner-image');
    await ctx.setup.settled();
    expect(docker.builds).toBe(2);
    expect(state(await status(), 'runner-image').state).toBe('pass');
  });

  it('builds nothing while Docker is down, and starts once it is back', async () => {
    docker.down = true;
    expect(state(await check('runner-image'), 'runner-image')).toMatchObject({ state: 'fail', fix: 'Fix the Docker check first.' });
    expect(docker.builds).toBe(0);
    docker.down = false;
    await post('/api/projects/add/folder', {});
    await ctx.setup.settled();
    expect(docker.builds).toBe(1);
  });

  it('shares a build that another part of ACC started', async () => {
    const end = holdBuild();
    const other = ctx.runtime.buildRunner();
    await check('runner-image');
    end();
    await Promise.all([other, ctx.setup.settled()]);
    expect(docker.builds).toBe(1);
  });
});

describe('the model provider', () => {
  it('fails without a model call while no real value is saved', async () => {
    expect(state(await check('provider'), 'provider')).toMatchObject({ state: 'fail', message: 'No Vertex project ID is saved yet.' });
    expect((await saveProvider({ projectId: 'your-gcp-project' })).statusCode).toBe(400);
    expect(probes).toEqual([]);
  });

  it('checks the sign-in, calls the default model once, and names it', async () => {
    await saveProvider();
    const s = state(await check('provider'), 'provider');
    expect(s).toMatchObject({ state: 'pass', message: expect.stringContaining(ctx.settings.get('models.opus')) });
    expect(docker.calls).toContainEqual(['gcloud', 'auth', 'application-default', 'print-access-token']);
    expect(probes).toEqual([{ projectId: REAL.projectId, region: 'global', model: ctx.settings.get('models.opus') }]);
    expect(JSON.stringify(await status())).not.toContain('secret-token');
  });

  it('becomes unchecked when the project, the region, or the model changes', async () => {
    for (const change of [() => saveProvider({ projectId: 'example-project-2' }), () => saveProvider({ region: 'us-east5' }), async () => ctx.settings.set('models.opus', 'claude-other')]) {
      await saveProvider();
      expect(state(await check('provider'), 'provider').state).toBe('pass');
      await change();
      expect(state(await status(), 'provider').state).toBe('unchecked');
    }
  });

  it('shares one call between checks that overlap', async () => {
    await saveProvider();
    await Promise.all([ctx.setup.run(['provider']), ctx.setup.run(['provider'])]);
    expect(probes).toHaveLength(1);
  });

  it('makes no call when the sign-in fails, and checks again after a sign-in', async () => {
    await saveProvider();
    docker.gcloud = { code: 1, stdout: '', stderr: 'Reauthentication failed for ya29.abc-DEF.' };
    const s = state(await check('provider'), 'provider');
    expect(s).toMatchObject({ state: 'fail', fix: expect.stringMatching(/gcloud auth login --update-adc/) });
    expect(s.message).not.toContain('ya29');
    expect(probes).toEqual([]);
    docker.gcloud = { code: 0, stdout: 't', stderr: '' };
    ctx.bus.publish('signin.recorded', { at: new Date().toISOString(), source: 'terminal' });
    await ctx.setup.settled();
    expect(state(await status(), 'provider').state).toBe('pass');
  });

  it('fails when a sign-in alert opens and the sign-in in ACC fails too', async () => {
    await makeReady();
    const alert = () =>
      ctx.alerts.raise({ kind: 'signin', title: 'Sign in', body: null, runtimeId: 'r', dedupeKey: `signin:gcloud:${Math.random()}`, meta: { check: 'gcloud' } });
    alert();
    await ctx.setup.settled();
    expect((await status()).ready).toBe(true);
    docker.gcloud = { code: 1, stdout: '', stderr: 'expired' };
    alert();
    await ctx.setup.settled();
    expect(state(await status(), 'provider')).toMatchObject({ state: 'fail', message: expect.stringMatching(/sign-in/) });
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(409);
  });

  it('pre-fills a private default without counting it as saved, until Dave confirms it', async () => {
    await shut();
    await open({ privateDefaults: { vertexProjectId: REAL.projectId } });
    expect((await status()).prefill).toEqual({
      provider: { projectId: REAL.projectId, region: 'global', source: 'private-defaults' },
      accounts: [{ key: 'github-1', kind: 'github', label: 'Volunteer', fields: { login: 'octo-volunteer' } }],
    });
    expect(state(await check('provider'), 'provider').state).toBe('fail');
    expect(probes).toEqual([]);
    // The confirmed value equals the default, and it must still be saved.
    await saveProvider();
    expect((await status()).prefill.provider).toBeNull();
    expect(state(await check('provider'), 'provider').state).toBe('pass');
  });

  it('accepts an unsaved private default once setup is complete', async () => {
    await shut();
    await open({ privateDefaults: { vertexProjectId: REAL.projectId } });
    ctx.settings.set('setup.complete', true);
    expect(state(await check('provider'), 'provider').state).toBe('pass');
  });
});

describe('version control', () => {
  it('follows the accounts without another check', async () => {
    accounts.list = [fakeAccount('a', false)];
    expect(state(await status(), 'version-control')).toMatchObject({ state: 'fail', message: expect.stringMatching(/The token expired/) });
    accounts.list = [fakeAccount('a', false), fakeAccount('b', true, { kind: 'nas' })];
    expect(state(await status(), 'version-control').state).toBe('pass');
    accounts.list = [];
    ctx.settings.set('setup.complete', true);
    expect(state(await status(), 'version-control')).toMatchObject({ state: 'fail', fix: expect.stringMatching(/GitHub, Bitbucket, or NAS/) });
  });

  it('waits for an account that is not set up, and never checks it', async () => {
    accounts.list = [{ ...fakeAccount('a', null), readyToCheck: false }];
    expect(state(await status(), 'version-control')).toMatchObject({ state: 'unchecked', message: expect.stringMatching(/not set up yet/), fix: null });
    await check('version-control');
    expect(accounts.checked).toEqual([]);
    ctx.settings.set('setup.complete', true);
    expect(state(await status(), 'version-control')).toMatchObject({ state: 'fail', fix: expect.stringMatching(/Settings, Accounts/) });
  });

  it('checks accounts that never passed, until one passes', async () => {
    accounts.list = [fakeAccount('a', null), fakeAccount('b', null)];
    expect(state(await status(), 'version-control').state).toBe('unchecked');
    expect(state(await check('version-control'), 'version-control').state).toBe('pass');
    expect(accounts.checked).toEqual(['a']);
  });
});

describe('after setup is complete', () => {
  it('runs the step 0 checks and the open checks at the start, without another model call', async () => {
    await makeReady();
    await post('/api/setup/complete');
    await shut();
    accounts.list = [fakeAccount('a', null)];
    docker.calls.length = 0;
    await open();
    const events: string[] = [];
    ctx.bus.subscribe((e) => events.push(e.type));
    ctx.setup.start();
    await ctx.setup.settled();
    expect((await status()).ready).toBe(true);
    expect(docker.runs.length).toBeGreaterThan(1);
    expect(accounts.checked).toEqual(['a']);
    expect(probes).toHaveLength(1);
    expect(events).toContain('setup.changed');
  });

  it('runs nothing at the start of an instance that is not set up', async () => {
    ctx.setup.start();
    await ctx.setup.settled();
    expect(docker.calls).toEqual([]);
  });

  it('notices a stopped Docker once the stored pass is a minute old', async () => {
    await makeReady();
    docker.down = true;
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400);
    now = new Date(Date.now() + 61_000);
    const res = await post('/api/projects/add/folder', {});
    expect(res.statusCode).toBe(409);
    expect(res.json<NotReadyBody>().failing.map((c) => c.id)).toEqual(['docker']);
    expect(probes).toHaveLength(1);
  });

  it('retries a failed account check on an add request once the failure is a minute old', async () => {
    await makeReady();
    accounts.list = [fakeAccount('a', null)];
    accounts.outcome = false;
    now = new Date('2026-12-25T01:00:00.000Z');
    await check('version-control');
    accounts.outcome = true;
    now = new Date('2026-12-25T01:00:30.000Z');
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(409);
    expect(accounts.checked).toEqual(['a']);
    now = new Date('2026-12-25T01:01:30.000Z');
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400);
    expect(accounts.checked).toEqual(['a', 'a']);
    expect(probes).toHaveLength(1);
  });

  it.each([
    ['the network', () => void (probeError = new Error('Connection error.')), 400],
    ['the sign-in', () => void (docker.gcloud = { code: 1, stdout: '', stderr: 'Reauthentication failed.' }), 400],
    ['a sign-in check cut off by the network', () => void (docker.gcloud = { code: 1, stdout: '', stderr: '', timedOut: true }), 400],
    ['refused access', () => void (probeError = Object.assign(new Error('denied'), { status: 403 })), 409],
  ])('on an add request, handles an old provider failure that came from %s', async (_name, breakIt, want) => {
    await makeReady();
    breakIt();
    await check('provider');
    const failed = probes.length;
    probeError = null;
    docker.gcloud = { code: 0, stdout: 't', stderr: '' };
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(409);
    expect(probes).toHaveLength(failed);
    now = new Date(Date.now() + 61_000);
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(want);
    expect(probes).toHaveLength(want === 400 ? failed + 1 : failed);
  });

  it('stops blocking once Docker is back', async () => {
    await makeReady();
    await post('/api/setup/complete');
    docker.down = true;
    await check('docker', 'host-path');
    expect((await post('/api/projects/add/folder', {})).json().failing.map((c: { id: string }) => c.id)).toEqual(['docker', 'host-path']);
    docker.down = false;
    expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400);
  });
});

it('reports ready by default under Vitest', async () => {
  await shut();
  await open({ setup: undefined });
  expect(await status()).toMatchObject({ complete: true, ready: true });
  expect((await post('/api/projects/add/folder', {})).statusCode).toBe(400);
});

describe('single checks', () => {
  it('knows which routes add a project', () => {
    for (const r of ['/api/projects/add/folder', '/api/projects/add/clone', '/api/projects/add/anything-new', '/api/projects', '/api/projects/import', '/api/creation']) {
      expect(addsProject('POST', r), r).toBe(true);
    }
    for (const r of ['/api/projects/add/folder/preview', '/api/creation/preview', '/api/projects/:id/remove', '/api/projects/:id/tasks', '/api/setup/check', undefined]) {
      expect(addsProject('POST', r), r).toBe(false);
    }
    expect(addsProject('GET', '/api/creation')).toBe(false);
  });

  it('explains Docker faults', async () => {
    const said = (stderr: string) => checkDocker(new Docker({ run: async () => ({ code: 1, stdout: '', stderr }) }));
    expect((await said('docker: command not found')).fix).toMatch(/no Docker CLI/);
    expect((await said('permission denied while trying to connect')).fix).toMatch(/Restart ACC/);
    expect((await said('Cannot connect to the Docker daemon')).fix).toMatch(/Start Docker Desktop/);
  });

  it('explains a missing workspace', () => {
    expect(checkWorkspace(f.workspace).ok).toBe(true);
    expect(checkWorkspace(path.join(f.root, 'gone'))).toMatchObject({ ok: false, message: expect.stringMatching(/does not exist/) });
    expect(checkWorkspace(f.write('file', 'x')).ok).toBe(false);
  });

  it('needs both binaries on the daily instance and its own on a development instance', () => {
    const file = f.write('bin', 'abc');
    const run = (instance: 'dev' | 'daily', have: string[], size = 3) =>
      checkBinaries({
        instance,
        extraDir: null,
        arch: 'arm64',
        locate: (p) => (have.includes(p) ? file : null),
        manifest: () => ({ version: '1', platforms: { 'linux-arm64': { binary: '', checksum: '', size } } }),
      });
    expect(run('daily', ['linux-arm64', 'linux-x64']).ok).toBe(true);
    expect(run('daily', ['linux-arm64'])).toMatchObject({ ok: false, message: expect.stringMatching(/linux-x64/) });
    expect(run('dev', ['linux-arm64'])).toMatchObject({ ok: true, message: expect.stringMatching(/none for linux-x64/) });
    expect(run('dev', ['linux-x64']).ok).toBe(false);
    expect(run('dev', ['linux-arm64'], 4).ok).toBe(false);
  });

  it('skips the sign-in check when gcloud is missing', async () => {
    expect((await checkGoogleSignIn({ run: async () => ({ code: 1, stdout: '', stderr: 'gcloud: command not found' }) })).ok).toBe(true);
  });

  it('explains model errors', () => {
    const t = { projectId: 'p', region: 'global', model: 'm-1' };
    const e = (status: number | undefined, message: string) => explainModelError(Object.assign(new Error(message), { status }), t);
    expect(e(undefined, 'Could not load the default credentials')).toMatchObject({ reason: 'signin' });
    expect(e(403, 'denied').fix).toMatch(/Vertex AI API/);
    expect(e(404, 'not found').fix).toMatch(/m-1/);
    expect(e(429, 'quota').fix).toMatch(/quota/);
    expect(e(undefined, 'ENOTFOUND').message).toMatch(/m-1/);
  });
});
