// The shared bitbucket-config volume (milestone M24, spec sections 6.10 item
// 6 and 12 item 51). Every Docker call goes to a fake, and the token is
// invented. No test reads a real volume or calls Bitbucket.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { BITBUCKET_GIT_USER } from '../src/server/bitbucket/client.js';
import { CHECK_SCRIPT, credentialLine, encodeCredentialPart, fillScript, parseCheckOutput, volumeState } from '../src/server/bitbucket/volume.js';
import { DEFAULT_VOLUMES, TARGETS } from '../src/server/runtime/constants.js';
import type { BitbucketFillPreview, BitbucketVolumeReport } from '../src/shared/bitbucket.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeBitbucketDocker } from './helpers/fake-bitbucket-docker.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const VOL = 'acc-test-m24-bitbucket';
const TOKEN = 'ATATT3xFakeM24Token0123456789';
const EMAIL = 'octo-work@example.invalid';
const WORKSPACE = 'team-ws';

describe('the bitbucket-config volume', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let docker: FakeBitbucketDocker;

  beforeEach(async () => {
    f = makeFixture();
    docker = new FakeBitbucketDocker();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      runtime: { volumes: { ...DEFAULT_VOLUMES, bitbucket: VOL } },
      bitbucketVolume: {
        runner: docker,
        image: 'acc-runner:test-m24',
        buildImage: async () => {
          docker.imageReady = true;
        },
      },
    });
    ctx.settings.set('accounts.identities', {
      personal: { login: 'octo-home', name: 'Test Person', email: 'home@example.invalid' },
      work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' },
    });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const saveToken = () => ctx.bitbucket.save({ token: TOKEN, email: EMAIL, workspace: WORKSPACE });

  const report = async (url = '/api/settings/bitbucket/volume?refresh=1') => {
    const res = url.endsWith('/check') ? await app.inject({ method: 'POST', url }) : await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(TOKEN);
    return (res.json() as { report: BitbucketVolumeReport }).report;
  };
  const preview = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/settings/bitbucket/volume/preview' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(TOKEN);
    return (res.json() as { preview: BitbucketFillPreview }).preview;
  };
  const fill = (planKey: string) => app.inject({ method: 'POST', url: '/api/settings/bitbucket/volume/fill', payload: { planKey } });
  const fillRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=bitbucket-volume-fill'));
  const checkRuns = () => docker.runs.filter((r) => r.args.includes('acc.kind=bitbucket-volume-check'));

  it('reports a missing volume without creating it', async () => {
    const r = await report();
    expect(r.status).toMatchObject({ volume: VOL, exists: false, state: 'missing', hasCredentials: false });
    expect(checkRuns()).toHaveLength(0);
  });

  it('reports an empty volume from a read-only, networkless check container', async () => {
    docker.volumes.set(VOL, '');
    const r = await report();
    expect(r.status).toMatchObject({ exists: true, state: 'empty', hasCredentials: false });
    expect(r.image).toEqual({ tag: 'acc-runner:test-m24', ready: true, building: false, error: null });

    expect(checkRuns()).toHaveLength(1);
    const run = checkRuns()[0]!;
    expect(FakeBitbucketDocker.mounts(run)).toEqual([VOL]);
    expect(run.args).toContain(`type=volume,source=${VOL},target=/bb,readonly`);
    expect(run.args.join(' ')).toContain('--network none');
    expect(run.args).toContain('acc.instance=dev');
    expect(run.args[run.args.length - 1]).toBe(CHECK_SCRIPT);
    expect(run.input).toBeNull();
    const name = run.args[run.args.indexOf('--name') + 1]!;
    expect(docker.removed).toContain(name);
  });

  it('reports a filled volume with the user name and host, never the token', async () => {
    docker.volumes.set(VOL, credentialLine(BITBUCKET_GIT_USER, 'some-other-token'));
    const r = await report();
    expect(r.status).toMatchObject({ exists: true, state: 'ready', hasCredentials: true, username: BITBUCKET_GIT_USER, host: 'bitbucket.org' });
    expect(JSON.stringify(r)).not.toContain('some-other-token');
  });

  it('reports a file with the wrong host or git user name as "wrong"', async () => {
    docker.volumes.set(VOL, 'https://someone:tok@example.invalid');
    expect((await report()).status.state).toBe('wrong');

    docker.volumes.set(VOL, 'https://not-the-bitbucket-user:tok@bitbucket.org');
    expect((await report('/api/settings/bitbucket/volume/check')).status.state).toBe('wrong');
  });

  it('reports a file with an unrecognized shape as "wrong", never echoing it raw', async () => {
    docker.badShape.add(VOL);
    docker.volumes.set(VOL, 'garbage');
    const r = await report();
    expect(r.status.state).toBe('wrong');
    expect(JSON.stringify(r)).not.toContain('garbage');
  });

  it('refuses to preview or fill with no stored Bitbucket token', async () => {
    const p = await preview();
    expect(p.problems.join(' ')).toContain('ACC has no Bitbucket token yet');
    expect((await fill(p.planKey)).statusCode).toBe(409);
    expect(fillRuns()).toHaveLength(0);
  });

  it('refuses to preview or fill while the work identity is a placeholder', async () => {
    saveToken();
    ctx.settings.set('accounts.identities', {
      personal: { login: 'octo-home', name: 'Test Person', email: 'home@example.invalid' },
      work: { login: 'your-work-login', name: 'Your Name', email: 'you@work.example' },
    });
    const p = await preview();
    expect(p.problems.join(' ')).toContain('real work identity');
    expect((await fill(p.planKey)).statusCode).toBe(409);
    expect(fillRuns()).toHaveLength(0);
  });

  it('previews a fill in sentences and writes nothing', async () => {
    saveToken();
    const p = await preview();
    expect(p).toMatchObject({ volume: VOL, username: BITBUCKET_GIT_USER, problems: [] });
    const text = p.actions.join(' ');
    expect(text).toContain(`Docker creates the volume ${VOL}`);
    expect(text).toContain(`mounts only the volume ${VOL}`);
    expect(text).toContain('no network access');
    expect(text).toContain('standard input, never on a command line');
    expect(text).toContain(BITBUCKET_GIT_USER);
    expect(fillRuns()).toHaveLength(0);
  });

  it('fills the volume with the credential line over stdin, mode 600 semantics via the fill script', async () => {
    saveToken();
    const p = await preview();
    const res = await fill(p.planKey);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(TOKEN);
    const body = res.json() as { result: { ok: boolean; message: string; status: { state: string; username: string } } };
    expect(body.result.ok).toBe(true);
    expect(body.result.status).toMatchObject({ state: 'ready', username: BITBUCKET_GIT_USER });

    const run = fillRuns()[0]!;
    expect(FakeBitbucketDocker.mounts(run)).toEqual([VOL]);
    expect(run.args).toContain(`type=volume,source=${VOL},target=${TARGETS.bitbucket}`);
    expect(run.args[run.args.length - 1]).toBe(fillScript(TARGETS.bitbucket));
    expect(run.args.join(' ')).not.toContain(TOKEN);
    expect(run.input).toBe(`${credentialLine(BITBUCKET_GIT_USER, TOKEN)}\n`);
    expect(run.holdStdin).toBe(true);
    expect(run.args.join(' ')).toContain('--network none');
    expect(docker.removed).toContain(run.args[run.args.indexOf('--name') + 1]);
    // No token reaches SQLite.
    const dump = JSON.stringify(ctx.db.prepare('SELECT * FROM settings').all());
    expect(dump).not.toContain(TOKEN);
    expect(docker.volumes.get(VOL)).toBe(credentialLine(BITBUCKET_GIT_USER, TOKEN));
  });

  it('answers 409 with a new preview for a stale plan key and writes nothing', async () => {
    saveToken();
    const p = await preview();
    docker.volumes.set(VOL, '');
    const res = await fill(p.planKey);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; preview: BitbucketFillPreview };
    expect(body.error).toContain('changed after you saw the preview');
    expect(body.preview.planKey).not.toBe(p.planKey);
    expect(fillRuns()).toHaveLength(0);
    expect((await fill('not-a-key')).statusCode).toBe(409);
  });

  it('needs the image, and builds it only when Dave asks', async () => {
    saveToken();
    docker.imageReady = false;
    docker.volumes.set(VOL, '');
    const r = await report();
    expect(r.image.ready).toBe(false);
    expect(r.status.state).toBe('unknown');
    expect(checkRuns()).toHaveLength(0);
    const p = await preview();
    expect(p.problems.join(' ')).toContain('Build the acc-runner:test-m24 image first');
    const res = await app.inject({ method: 'POST', url: '/api/settings/bitbucket/volume/image' });
    expect(res.statusCode).toBe(202);
    await ctx.bitbucketVolume.settled();
    expect((await report()).status.state).toBe('empty');
  });

  it('reports a Docker failure as an error state', async () => {
    const f2 = makeFixture();
    const off = createContext(f2.config, { describer: new FakeDescriber() });
    try {
      const r = await off.bitbucketVolume.report(true);
      expect(r.status.state).toBe('error');
      expect(r.status.message).toContain('could not ask Docker');
    } finally {
      await off.close();
      f2.cleanup();
    }
  });
});

describe('bitbucket volume pure helpers', () => {
  it('percent-encodes the user name and the token so ":" and "@" can never be mistaken for the line\u2019s own separators', () => {
    expect(encodeCredentialPart('weird:user@name')).toBe('weird%3Auser%40name');
    const line = credentialLine('a:b@c', 'tok:en@value');
    expect(line).toBe('https://a%3Ab%40c:tok%3Aen%40value@bitbucket.org');
  });

  it('the check script never echoes raw text, only a user and a host marker', () => {
    expect(CHECK_SCRIPT).toContain('@@ACC-NO-CREDS@@');
    expect(CHECK_SCRIPT).toContain('@@ACC-BADSHAPE@@');
    expect(CHECK_SCRIPT).not.toContain('cat ');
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
    const s = volumeState({ volume: 'v', exists: false, parsed: null });
    expect(s.state).toBe('missing');
  });
});
