// The GitHub login volume check against real Docker (milestone M18).
//
// Run it with ACC_DOCKER_TESTS=1. It creates one throwaway volume with the
// labels acc.test=true and acc.test.owner=m18-settings, writes an invented
// hosts.yml into it, and runs ACC's read-only status check against it. It
// never mounts or reads Dave's gh-config volumes, and it never runs a fill.
// At the end it removes only its own volume and containers.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import { GhVolumeService, refusingTokenReader } from '../src/server/accounts/gh-volumes.js';
import { VolumeTools } from '../src/server/accounts/volume-tools.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { hostsYml } from './helpers/fake-gh-docker.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { PERSONAL, WORK } from './helpers/accounts.js';

const RUN = process.env.ACC_DOCKER_TESTS === '1';
const OWNER = 'm18-settings';
const IMAGE = process.env.ACC_M18_IMAGE ?? 'mcr.microsoft.com/devcontainers/base:bookworm';
const VOLUME = `acc-test-m18-${process.pid}-gh`;
const MISSING = `acc-test-m18-${process.pid}-gh-missing`;
const FAKE_TOKEN = 'gho_M18fakeTOKENnotREAL0000000000';
const LABELS = ['--label', 'acc.test=true', '--label', `acc.test.owner=${OWNER}`];

const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
const volumeExists = (name: string) => {
  try {
    docker(['volume', 'inspect', name]);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!RUN)('GitHub login volume check on real Docker', () => {
  let f: Fixture;
  let ctx: AppContext;
  let volumes: GhVolumeService;

  beforeAll(() => {
    f = makeFixture();
    docker(['volume', 'create', ...LABELS, VOLUME]);
    // Write an invented hosts.yml as the vscode user's file.
    docker(
      ['run', '--rm', '-i', ...LABELS, '--network', 'none', '--user', 'root', '--mount', `type=volume,source=${VOLUME},target=/gh`, '--entrypoint', 'sh', IMAGE, '-c', 'cat > /gh/hosts.yml && chown -R 1000:1000 /gh && chmod 600 /gh/hosts.yml'],
      hostsYml(['octo-home'], 'octo-home', FAKE_TOKEN),
    );
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      runtime: {
        extraLabels: { 'acc.test': 'true', 'acc.test.owner': OWNER },
      },
    });
    volumes = new GhVolumeService(
      new VolumeTools({ docker: ctx.runtime.docker, instance: 'dev', image: IMAGE, extraLabels: { 'acc.test': 'true', 'acc.test.owner': OWNER } }),
      refusingTokenReader,
    );
  }, 120_000);

  afterAll(async () => {
    await ctx?.close();
    f?.cleanup();
    const ids = docker(['ps', '-aq', '--filter', `label=acc.test.owner=${OWNER}`]).split('\n').filter(Boolean);
    if (ids.length) docker(['rm', '-f', ...ids]);
    for (const v of [VOLUME, MISSING]) {
      if (!volumeExists(v)) continue;
      const owner = docker(['volume', 'inspect', '--format', '{{index .Labels "acc.test.owner"}}', v]).trim();
      if (owner === OWNER || v === MISSING) docker(['volume', 'rm', v]);
    }
  }, 120_000);

  it('reads the logins without the token, never creates a missing volume, and removes its container', async () => {
    const held = await volumes.checkVolume({ ...PERSONAL, identifier: 'octo-home', loginStore: VOLUME });
    expect(held).toMatchObject({ volume: VOLUME, logins: ['octo-home'], state: 'ready' });
    expect(await volumes.checkVolume({ ...WORK, loginStore: MISSING })).toMatchObject({ volume: MISSING, state: 'missing' });
    expect(JSON.stringify(held)).not.toContain(FAKE_TOKEN);
    expect(volumeExists(MISSING)).toBe(false);
    const left = docker(['ps', '-aq', '--filter', 'label=acc.kind=gh-volume-check', '--filter', `label=acc.test.owner=${OWNER}`]).trim();
    expect(left).toBe('');
  }, 120_000);
});
