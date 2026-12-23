// The bitbucket-config volume fill against real Docker (milestone M24).
//
// Run it with ACC_DOCKER_TESTS=1. It creates one throwaway volume with the
// labels acc.test=true and acc.test.owner=m24-bitbucket, fills it through
// BitbucketVolumeService exactly as Settings would, and then checks:
//   1. The credentials file is mode 600 and owned by uid 1000 (vscode).
//   2. The fake token never appears in the fill's own result, nor in
//      "docker inspect" of the container that wrote it.
//   3. A container configured the way the "Bitbucket login" add-on
//      configures one (definitions.ts's GIT_CONFIG_* variables) resolves
//      the exact file this milestone writes, proving the add-on's git
//      config actually uses this store.
//   4. A symlink planted at the credentials path, pointing at another file in
//      the same volume, does not redirect the write: the fill replaces the
//      symlink with a fresh regular file, and the file the symlink pointed
//      at is left untouched.
// It never mounts or reads Dave's real bitbucket-config volume. At the end
// it removes only its own volume and containers.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BITBUCKET_GIT_USER } from '../src/server/bitbucket/client.js';
import { credentialLine, fillScript } from '../src/server/bitbucket/volume.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { DEFAULT_VOLUMES, TARGETS, VSCODE_USER } from '../src/server/runtime/constants.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const RUN = process.env.ACC_DOCKER_TESTS === '1';
const OWNER = 'm24-bitbucket';
const IMAGE = process.env.ACC_M18_IMAGE ?? 'mcr.microsoft.com/devcontainers/base:bookworm';
const VOLUME = `acc-test-m24-${process.pid}-bitbucket`;
const FAKE_TOKEN = 'ATATT3xFakeM24DockerToken000000000NOTREAL';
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

describe.skipIf(!RUN)('the bitbucket-config volume on real Docker', () => {
  let f: Fixture;
  let ctx: AppContext;

  beforeAll(() => {
    f = makeFixture();
    docker(['volume', 'create', ...LABELS, VOLUME]);
    // In production, the acc-runner image (containers/acc-runner/Dockerfile)
    // already creates this path as the vscode user, so Docker copies that
    // ownership into a brand-new volume the first time any ACC container
    // mounts it. The generic test image here has no such baked-in directory,
    // so this one-time root container reproduces that seeding before the
    // fill container, which runs only as vscode, ever touches the volume.
    docker([
      'run', '--rm', '-i', ...LABELS, '--network', 'none', '--user', 'root',
      '--mount', `type=volume,source=${VOLUME},target=${TARGETS.bitbucket}`,
      IMAGE, 'sh', '-c', `mkdir -p ${TARGETS.bitbucket} && chown -R 1000:1000 ${TARGETS.bitbucket}`,
    ]);
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      runtime: { volumes: { ...DEFAULT_VOLUMES, bitbucket: VOLUME }, extraLabels: { 'acc.test': 'true', 'acc.test.owner': OWNER } },
      bitbucketVolume: { image: IMAGE },
    });
    ctx.settings.set('accounts.identities', {
      personal: { login: 'octo-home', name: 'Test Person', email: 'home@example.invalid' },
      work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' },
    });
    ctx.bitbucket.save({ token: FAKE_TOKEN, email: 'octo-work@example.invalid', workspace: 'team-ws' });
  }, 120_000);

  afterAll(async () => {
    await ctx?.close();
    f?.cleanup();
    const ids = docker(['ps', '-aq', '--filter', `label=acc.test.owner=${OWNER}`]).split('\n').filter(Boolean);
    if (ids.length) docker(['rm', '-f', ...ids]);
    if (volumeExists(VOLUME)) {
      const owner = docker(['volume', 'inspect', '--format', '{{index .Labels "acc.test.owner"}}', VOLUME]).trim();
      if (owner === OWNER) docker(['volume', 'rm', VOLUME]);
    }
  }, 120_000);

  it('writes a 600 file owned by vscode, never leaks the token, and the add-on\u2019s git config resolves it', async () => {
    const preview = await ctx.bitbucketVolume.preview();
    expect(preview.problems).toEqual([]);
    const { result } = await ctx.bitbucketVolume.fill(preview.planKey);
    expect(result.ok).toBe(true);
    expect(result.status).toMatchObject({ state: 'ready', username: BITBUCKET_GIT_USER, host: 'bitbucket.org' });
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);

    // 1. The file's mode and owner, read through a read-only check container.
    const stat = docker([
      'run', '--rm', '-i', ...LABELS, '--network', 'none', '--user', 'root',
      '--mount', `type=volume,source=${VOLUME},target=/check,readonly`,
      IMAGE, 'stat', '-c', '%a %u', '/check/credentials',
    ]).trim();
    expect(stat).toBe('600 1000');

    // 2. Reproducing one fill without --rm, so the container still exists for
    // "docker inspect" to look at, proves the token never reaches an
    // argument or an environment variable that inspect would show.
    const name = `acc-test-m24-inspect-${process.pid}`;
    const line = credentialLine(BITBUCKET_GIT_USER, FAKE_TOKEN);
    try {
      docker(
        [
          'run', '-i', '--name', name, ...LABELS, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--user', VSCODE_USER, '--mount', `type=volume,source=${VOLUME},target=${TARGETS.bitbucket}`,
          '--entrypoint', 'sh', IMAGE, '-c', fillScript(TARGETS.bitbucket),
        ],
        `${line}\n`,
      );
      const inspect = docker(['inspect', name]);
      expect(inspect).not.toContain(FAKE_TOKEN);
    } finally {
      docker(['rm', '-f', name]);
    }

    // 3. The "Bitbucket login" add-on sets these GIT_CONFIG_* variables
    // (src/server/runtime/definitions.ts). A container with the same
    // variables and this volume must resolve a credential fill to this file.
    const helperValue = `store --file=${TARGETS.bitbucket}/credentials`;
    const credOut = docker([
      'run', '--rm', '-i', ...LABELS, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--user', VSCODE_USER, '--mount', `type=volume,source=${VOLUME},target=${TARGETS.bitbucket}`,
      '--env', 'GIT_CONFIG_COUNT=1',
      '--env', 'GIT_CONFIG_KEY_0=credential.https://bitbucket.org.helper',
      '--env', `GIT_CONFIG_VALUE_0=${helperValue}`,
      IMAGE, 'sh', '-c', "printf 'protocol=https\\nhost=bitbucket.org\\n\\n' | git credential fill",
    ]);
    expect(credOut).toContain(`username=${BITBUCKET_GIT_USER}`);
    expect(credOut).toContain(`password=${FAKE_TOKEN}`);

    // Cleanup left no stray check/fill containers behind.
    const left = docker(['ps', '-aq', '--filter', 'label=acc.kind=bitbucket-volume-check', '--filter', `label=acc.test.owner=${OWNER}`]).trim();
    expect(left).toBe('');
  }, 120_000);

  it('replaces a dangling symlink planted at the credentials path with a fresh regular file, never writing through it', async () => {
    // A symlink whose target already exists and holds a bad-shape line would
    // make the check report "wrong" and block the fill before it starts, so
    // it would never reach the vulnerable write. A *dangling* symlink (its
    // target does not exist yet) is the shape that slips past the check: "-e"
    // in the check script follows the link and reports "missing," exactly
    // like an empty volume, so the preview finds no problem and the fill
    // proceeds. Without the fix, ">" would follow the link and create the
    // real credential file at "escaped-target" instead of "credentials",
    // leaving "credentials" itself a symlink and the volume in a state ACC
    // never intended.
    const stat = (path: string) =>
      docker([
        'run', '--rm', '-i', ...LABELS, '--network', 'none', '--user', 'root',
        '--mount', `type=volume,source=${VOLUME},target=/check,readonly`,
        IMAGE, 'sh', '-c', `stat -c '%F %a %u' ${path} 2>/dev/null || echo "no such file"`,
      ]).trim();

    docker([
      'run', '--rm', '-i', ...LABELS, '--network', 'none', '--user', 'root',
      '--mount', `type=volume,source=${VOLUME},target=${TARGETS.bitbucket}`,
      IMAGE, 'sh', '-c', `rm -f ${TARGETS.bitbucket}/credentials ${TARGETS.bitbucket}/escaped-target && ln -s escaped-target ${TARGETS.bitbucket}/credentials`,
    ]);
    // The plant worked: a symlink exists, and its target does not yet.
    expect(stat('/check/credentials')).toContain('symbolic link');
    expect(stat('/check/escaped-target')).toBe('no such file');

    const preview = await ctx.bitbucketVolume.preview();
    expect(preview.current.state).toBe('empty');
    expect(preview.problems).toEqual([]);
    const { result } = await ctx.bitbucketVolume.fill(preview.planKey);
    expect(result.ok).toBe(true);
    expect(result.status.state).toBe('ready');

    // The symlink is gone. The credentials path is now a fresh regular file, mode 600, owned by vscode.
    expect(stat('/check/credentials')).toBe('regular file 600 1000');
    // Nothing was ever written at the symlink's old target.
    expect(stat('/check/escaped-target')).toBe('no such file');
  }, 120_000);
});
