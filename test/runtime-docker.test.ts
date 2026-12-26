// Opt-in tests against the real Docker daemon (milestone M2).
//
//   ACC_DOCKER_TESTS=1 npx vitest run test/runtime-docker.test.ts
//   ACC_DOCKER_TESTS=1 ACC_DOCKER_PLAYWRIGHT=1 npx vitest run test/runtime-docker.test.ts
//
// They need HOST_WORKSPACE_DIR, because Docker resolves bind sources on the
// host (spec section 6.5). The fixture therefore lives in this repo's
// git-ignored projects/ folder, which sits under the workspace.
//
// Every container, image, and volume that the tests create carries the label
// acc.test=true and acc.test.owner=m2-<pid>, and every volume name starts
// with acc-test-m2-<pid>-. The tests never mount
// Dave's real volumes. They remove everything they create at the end.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { PathTranslator, hostFlavorOf } from '../src/server/paths.js';
import type { VolumeNames } from '../src/server/runtime/constants.js';
import { desktopHostPath } from '../src/server/runtime/docker.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { addProjects } from './helpers/add-projects.js';
import { PERSONAL, useAccount, WORK } from './helpers/accounts.js';

const ENABLED = process.env.ACC_DOCKER_TESTS === '1';
const PLAYWRIGHT = process.env.ACC_DOCKER_PLAYWRIGHT === '1';

// Each run owns its resources. Other agents' acc.test resources share the
// daemon, so the teardown removes only resources with this run's owner label.
const RUN = `m2-${process.pid}`;
const OWNER_LABEL = 'acc.test.owner';
const OWNER = `${OWNER_LABEL}=${RUN}`;
const VOLUMES: VolumeNames = {
  claudeConfig: `acc-test-${RUN}-claude`,
  gcloud: `acc-test-${RUN}-gcloud`,
  ghShared: `acc-test-${RUN}-gh-shared`,
  sf: `acc-test-${RUN}-sf`,
};
/** The login volumes of the two test accounts. */
const GH = { personal: `acc-test-${RUN}-gh-personal`, work: `acc-test-${RUN}-gh-work` };
const ALL_VOLUMES = [...Object.values(VOLUMES), ...Object.values(GH)];
const IMAGE = `acc-runner:test-${RUN}`;
const PERSONAL_TOKEN = 'gho_ACCTESTPERSONALTOKEN0000000000000000';
const WORK_TOKEN = 'gho_ACCTESTWORKTOKEN00000000000000000000';

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function dockerQuiet(...args: string[]): void {
  try {
    docker(...args);
  } catch {
    // Cleanup of something that is already gone.
  }
}

function hostsYml(login: string, token: string): string {
  return ['github.com:', '    users:', `        ${login}:`, `            oauth_token: ${token}`, '    git_protocol: https', `    oauth_token: ${token}`, `    user: ${login}`, ''].join('\n');
}

describe.skipIf(!ENABLED)('runtime manager against real Docker', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const fixtureRoot = path.join(repoRoot, 'projects', `m2-docker-test-${process.pid}`);
  const workspace = path.join(fixtureRoot, 'workspace');
  const home = path.join(fixtureRoot, 'home');
  let tmp: string;
  let ctx: AppContext;
  let hostWorkspace: string;
  const createdContainers: string[] = [];

  const id = (rel: string) => ctx.store.getByRelPath(rel)!.id;
  const write = (rel: string, content: string) => {
    const p = path.join(workspace, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };

  beforeAll(async () => {
    if (!process.env.HOST_WORKSPACE_DIR) throw new Error('The Docker tests need HOST_WORKSPACE_DIR.');
    const outer = new PathTranslator('/workspace', process.env.HOST_WORKSPACE_DIR);
    hostWorkspace = outer.containerToHost(workspace)!;
    const hostHome = outer.containerToHost(home)!;
    expect(hostWorkspace, 'the fixture must sit under /workspace').toBeTruthy();

    // The fixture workspace.
    write('m2t-work/CLAUDE.md', '# work project');
    write('m2t-work/hello.txt', 'WORK-FILE');
    write('m2t-work/inner/CLAUDE.md', '# nested project');
    write('m2t-work/inner/inner-secret.txt', 'INNER-SECRET');
    write('m2t-sibling/CLAUDE.md', '# sibling project');
    write('m2t-sibling/sibling-secret.txt', 'SIBLING-SECRET');
    write('m2t-repo/CLAUDE.md', '# repo with a dev container');
    write(
      'm2t-repo/.devcontainer/devcontainer.json',
      JSON.stringify(
        {
          // A test-only config: it uses the test image and test volumes only.
          image: IMAGE,
          remoteUser: 'vscode',
          updateRemoteUserUID: false,
          runArgs: ['--label', 'acc.test=true', '--label', OWNER],
          mounts: [
            `source=${VOLUMES.claudeConfig},target=/home/vscode/.claude,type=volume`,
            `source=${VOLUMES.gcloud},target=/home/vscode/.config/gcloud,type=volume`,
            `source=${GH.personal},target=/home/vscode/.config/gh,type=volume`,
          ],
          containerEnv: { HOST_FOLDER: '${localWorkspaceFolder}' },
        },
        null,
        2,
      ),
    );
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# test global rules\n');
    writeFileSync(path.join(home, '.claude', 'style-examples.md'), '# test style\n');

    tmp = mkdtempSync(path.join(os.tmpdir(), 'acc-docker-test-'));
    const config = loadConfig({
      ACC_INSTANCE: 'dev',
      ACC_DATA_DIR: path.join(tmp, 'data'),
      ACC_WORKSPACE_DIR: workspace,
      ACC_REPO_DIR: path.join(workspace, '_agent-command-center'),
      ACC_HOST_CLAUDE_PROJECTS: path.join(tmp, 'records'),
      HOST_WORKSPACE_DIR: hostWorkspace,
      HOST_USERPROFILE: hostHome,
      ACC_WEB_DIST_DIR: path.join(tmp, 'no-web'),
    });
    ctx = createContext(config, {
      describer: new FakeDescriber(),
      runtime: {
        volumes: VOLUMES,
        baseImage: IMAGE,
        extraLabels: { 'acc.test': 'true', [OWNER_LABEL]: RUN },
        localClaudeDir: path.join(home, '.claude'),
        definitionsDir: path.join(tmp, 'containers'),
      },
    });
    await addProjects(ctx, ['m2t-work', 'm2t-work/inner', 'm2t-sibling', 'm2t-repo']);
    useAccount(ctx, id('m2t-work'), { ...WORK, loginStore: GH.work });
    useAccount(ctx, id('m2t-repo'), { ...PERSONAL, loginStore: GH.personal });

    // Test volumes. The two GitHub volumes each hold one fake login.
    for (const v of ALL_VOLUMES) docker('volume', 'create', '--label', 'acc.test=true', '--label', OWNER, v);
  }, 120_000);

  afterAll(() => {
    if (!ENABLED) return;
    try {
      ctx?.close();
    } finally {
      // Every step tolerates a resource that is already gone, and every step
      // touches only resources that carry this run's owner label.
      const list = (...args: string[]) => {
        try {
          return docker(...args).split('\n').map((x) => x.trim()).filter(Boolean);
        } catch {
          return [];
        }
      };
      const ids = new Set(createdContainers);
      for (const cid of list('ps', '-a', '-q', '--no-trunc', '--filter', `label=${OWNER}`)) ids.add(cid);
      for (const cid of ids) {
        const owner = list('inspect', '--format', `{{index .Config.Labels "${OWNER_LABEL}"}}`, cid)[0];
        if (owner === RUN) dockerQuiet('rm', '-f', '-v', cid);
      }
      for (const v of ALL_VOLUMES) {
        const owner = list('volume', 'inspect', '--format', `{{index .Labels "${OWNER_LABEL}"}}`, v)[0];
        if (owner === RUN) dockerQuiet('volume', 'rm', '-f', v);
      }
      for (const img of list('images', '-q', '--filter', `label=${OWNER}`)) dockerQuiet('rmi', '-f', img);
      rmSync(fixtureRoot, { recursive: true, force: true });
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it('builds the acc-runner image with no architecture-specific downloads', async () => {
    await ctx.runtime.buildRunner();
    const labels = docker('image', 'inspect', '--format', '{{json .Config.Labels}}', IMAGE);
    expect(labels).toContain('"acc.test":"true"');
    const out = docker('run', '--rm', '--label', 'acc.test=true', '--label', OWNER, IMAGE, 'sh', '-c', 'id -u; id -un; node --version; gh --version | head -1; gcloud --version | head -1; git --version');
    expect(out).toMatch(/^1000\nvscode\nv22\./);
    expect(out).toMatch(/gh version/);
    expect(out).toMatch(/Google Cloud SDK/);
    // Seed the fake logins now that the image exists.
    for (const [vol, login, token] of [
      [GH.personal, 'octo-personal', PERSONAL_TOKEN],
      [GH.work, 'octo-work', WORK_TOKEN],
    ] as const) {
      docker('run', '--rm', '--label', 'acc.test=true', '--label', OWNER, '--user', 'root', '--mount', `type=volume,source=${vol},target=/gh`, IMAGE, 'sh', '-c', `printf '%s' "$0" > /gh/hosts.yml && chown -R 1000:1000 /gh && chmod 600 /gh/hosts.yml`, hostsYml(login, token));
    }
    for (const vol of [VOLUMES.claudeConfig, VOLUMES.gcloud]) {
      docker('run', '--rm', '--label', 'acc.test=true', '--label', OWNER, '--user', 'root', '--mount', `type=volume,source=${vol},target=/v`, IMAGE, 'chown', '1000:1000', '/v');
    }
  }, 30 * 60_000);

  it('starts an ACC container for a work project with host-path binds only', async () => {
    const handle = await ctx.runtime.ensureRunning(id('m2t-work'));
    createdContainers.push(handle.containerId);
    expect(handle).toMatchObject({ kind: 'acc', containerName: 'acc-dev-m2t-work', remoteUser: 'vscode', remoteHome: '/home/vscode', projectFolder: '/workspaces/m2t-work', startedByAcc: true });
    expect(['x64', 'arm64']).toContain(handle.arch);
    expect(handle.gitSupportsRelativeWorktrees).toBe(true);

    const info = JSON.parse(docker('inspect', handle.containerId))[0] as {
      Config: { Labels: Record<string, string> };
      Mounts: { Type: string; Source: string; Name?: string; Destination: string; RW: boolean }[];
    };
    expect(info.Config.Labels['acc.instance']).toBe('dev');
    expect(info.Config.Labels['acc.test']).toBe('true');
    // The plan hands Docker host paths only.
    const flavor = hostFlavorOf(hostWorkspace);
    const plan = await ctx.runtime.planFor(id('m2t-work'));
    const planned = plan.mounts.filter((m) => m.type === 'bind');
    expect(planned).toHaveLength(3);
    for (const m of planned) expect(hostFlavorOf(m.source!), m.source!).toBe(flavor);
    // Docker reports the same host folders. Docker Desktop shows file binds as /run/desktop/mnt/host/...
    for (const m of info.Mounts.filter((m) => m.Type === 'bind')) {
      expect(m.Source.startsWith('/workspace/'), m.Source).toBe(false);
      expect(hostFlavorOf(desktopHostPath(m.Source)), m.Source).toBe(flavor);
    }
    const md = await ctx.runtime.exec(handle, ['cat', '/home/vscode/.claude/CLAUDE.md']);
    expect(md.stdout).toBe('# test global rules\n');
    const write = await ctx.runtime.exec(handle, ['sh', '-c', 'echo x >> /home/vscode/.claude/CLAUDE.md']);
    expect(write.code).not.toBe(0);
    const hello = await ctx.runtime.exec(handle, ['cat', 'hello.txt']);
    expect(hello.stdout).toBe('WORK-FILE');
  }, 10 * 60_000);

  it('acceptance (a): an agent can not read a sibling project or a nested project', async () => {
    const handle = (await ctx.runtime.getHandle(id('m2t-work')))!;
    const ls = await ctx.runtime.exec(handle, ['ls', '-A', '/workspaces']);
    expect(ls.stdout.trim().split('\n')).toEqual(['m2t-work']);
    const inner = await ctx.runtime.exec(handle, ['ls', '-A', '/workspaces/m2t-work/inner']);
    expect(inner.code).toBe(0);
    expect(inner.stdout.trim()).toBe('');
    const search = await ctx.runtime.exec(
      handle,
      ['sh', '-c', 'find / \\( -path /proc -o -path /sys \\) -prune -o \\( -name sibling-secret.txt -o -name inner-secret.txt \\) -print 2>/dev/null; grep -rl -e SIBLING-SECRET -e INNER-SECRET /workspaces /home /tmp 2>/dev/null; true'],
      { timeoutMs: 120_000 },
    );
    expect(search.stdout.trim()).toBe('');
    // A positive control proves that the same search finds a file that exists.
    const control = await ctx.runtime.exec(
      handle,
      ['sh', '-c', 'find / \\( -path /proc -o -path /sys \\) -prune -o -name hello.txt -print 2>/dev/null; grep -rl WORK-FILE /workspaces 2>/dev/null; true'],
      { timeoutMs: 120_000 },
    );
    expect(control.stdout.trim().split('\n').sort()).toEqual(['/workspaces/m2t-work/hello.txt', '/workspaces/m2t-work/hello.txt']);
  }, 5 * 60_000);

  it('acceptance (b): a work container mounts only the work GitHub volume and can not get the personal token', async () => {
    const handle = (await ctx.runtime.getHandle(id('m2t-work')))!;
    const info = JSON.parse(docker('inspect', handle.containerId))[0] as { Mounts: { Type: string; Name?: string; Destination: string }[] };
    const names = info.Mounts.filter((m) => m.Type === 'volume').map((m) => m.Name);
    expect(names).toContain(GH.work);
    expect(names).not.toContain(GH.personal);
    expect(names).not.toContain(VOLUMES.ghShared);
    expect(info.Mounts.find((m) => m.Destination === '/home/vscode/.config/gh')?.Name).toBe(GH.work);

    const work = await ctx.runtime.exec(handle, ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'octo-work']);
    expect(work.code).toBe(0);
    expect(work.stdout.trim()).toBe(WORK_TOKEN);
    const personal = await ctx.runtime.exec(handle, ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'octo-personal']);
    expect(personal.code).not.toBe(0);
    expect(personal.stdout).not.toContain(PERSONAL_TOKEN);
    const grep = await ctx.runtime.exec(
      handle,
      ['sh', '-c', `grep -rl ${PERSONAL_TOKEN} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null; true`],
      { timeoutMs: 180_000 },
    );
    expect(grep.stdout.trim()).toBe('');
    // A positive control: the same search finds the work token.
    const control = await ctx.runtime.exec(handle, ['sh', '-c', `grep -rl ${WORK_TOKEN} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null; true`], { timeoutMs: 180_000 });
    expect(control.stdout.trim()).toBe('/home/vscode/.config/gh/hosts.yml');
  }, 5 * 60_000);

  it('finds, probes, and checks a repo dev container built by the devcontainer CLI', async () => {
    const handle = await ctx.runtime.ensureRunning(id('m2t-repo'));
    createdContainers.push(handle.containerId);
    expect(handle).toMatchObject({ kind: 'devcontainer', remoteUser: 'vscode', projectFolder: '/workspaces/m2t-repo', startedByAcc: true });
    const labels = JSON.parse(docker('inspect', '--format', '{{json .Config.Labels}}', handle.containerId)) as Record<string, string>;
    expect(labels['devcontainer.local_folder']).toBe(hostFlavorOf(hostWorkspace) === 'win32' ? `${hostWorkspace}\\m2t-repo` : `${hostWorkspace}/m2t-repo`);
    expect(labels['acc.test']).toBe('true');
    const env = await ctx.runtime.exec(handle, ['sh', '-c', 'printf "%s" "$HOST_FOLDER"']);
    expect(env.stdout.trim()).toBe(labels['devcontainer.local_folder']);

    const cap = ctx.runtime.lastCapability(id('m2t-repo'))!;
    const byId = Object.fromEntries(cap.items.map((i) => [i.id, i.status]));
    expect(byId).toMatchObject({ platform: 'pass', 'claude-config': 'pass', gcloud: 'pass', github: 'pass', 'acc-tools': 'pass' });
    expect(byId['global-claude-md']).toBe('warn');

    // A second start finds the same container by its label instead of building again.
    await ctx.runtime.stop(id('m2t-repo'));
    const again = await ctx.runtime.ensureRunning(id('m2t-repo'));
    expect(again.containerId).toBe(handle.containerId);
  }, 15 * 60_000);

  it('never stops a container that carries the other instance label (spec 6.17, item 4)', async () => {
    const pid = id('m2t-sibling');
    const cid = docker('run', '--detach', '--label', 'acc.test=true', '--label', OWNER, '--label', 'acc.instance=daily', '--label', 'acc.kind=acc', '--name', 'acc-dev-m2t-sibling', IMAGE).trim();
    createdContainers.push(cid);
    const startedAt = docker('inspect', '--format', '{{.State.StartedAt}}', cid).trim();
    ctx.runtime.store.update(pid, { kind: 'acc', state: 'running', containerId: cid, containerName: 'acc-dev-m2t-sibling', accStartedAt: startedAt });
    const r = await ctx.runtime.stop(pid, { force: true });
    expect(r.stopped).toBe(false);
    expect(r.reason).toMatch(/daily instance/);
    await expect(ctx.runtime.ensureRunning(pid)).rejects.toThrow(/daily instance/);
    expect(docker('inspect', '--format', '{{.State.Running}}', cid).trim()).toBe('true');
    dockerQuiet('rm', '-f', '-v', cid);
    ctx.runtime.store.update(pid, { state: 'missing', containerId: null, containerName: null, accStartedAt: null });
  }, 2 * 60_000);

  it('stops an ACC-started container on request', async () => {
    const pid = id('m2t-work');
    const r = await ctx.runtime.stop(pid);
    expect(r.stopped).toBe(true);
    expect(docker('inspect', '--format', '{{.State.Running}}', 'acc-dev-m2t-work').trim()).toBe('false');
  }, 2 * 60_000);

  it.skipIf(!PLAYWRIGHT)('gives an agent a Playwright browser when the add-on is chosen (spec 8, Phase 2)', async () => {
    const pid = id('m2t-sibling');
    ctx.runtime.setDefinition(pid, null, ['playwright'], true);
    const handle = await ctx.runtime.ensureRunning(pid);
    createdContainers.push(handle.containerId);
    // On Docker Desktop 29.8.1, a shell under docker exec sometimes ended
    // early, without output, right after an npm command. Each step therefore
    // runs in its own exec, and the install step retries.
    const sh = (script: string) => ctx.runtime.exec(handle, ['sh', '-c', script], { cwd: '/tmp', timeoutMs: 10 * 60_000 });
    await sh('mkdir -p /tmp/pw && cd /tmp/pw && npm init -y </dev/null >/tmp/pw/log 2>&1');
    let installed = false;
    for (let attempt = 0; attempt < 3 && !installed; attempt++) {
      await sh('cd /tmp/pw && npm install --no-audit --no-fund --loglevel=error playwright@latest </dev/null >>/tmp/pw/log 2>&1');
      installed = (await sh('test -f /tmp/pw/node_modules/playwright/package.json')).code === 0;
    }
    const log = await ctx.runtime.exec(handle, ['cat', '/tmp/pw/log']);
    expect(installed, log.stdout).toBe(true);
    const launch = await ctx.runtime.exec(
      handle,
      ['node', '-e', "require('playwright').chromium.launch().then(async b => { const p = await b.newPage(); await p.setContent('<h1>browser ok</h1>'); console.log(await p.textContent('h1')); await b.close(); })"],
      { cwd: '/tmp/pw', timeoutMs: 5 * 60_000 },
    );
    expect({ code: launch.code, stdout: launch.stdout.trim() }, launch.stderr).toEqual({ code: 0, stdout: 'browser ok' });
  }, 45 * 60_000);
});
