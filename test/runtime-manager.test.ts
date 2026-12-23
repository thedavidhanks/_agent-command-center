import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { RuntimeStatus } from '../src/shared/runtime.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { HOST_ROOT, buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

const MINUTE = 60_000;

describe('RuntimeManager with a fake Docker CLI', () => {
  let f: Fixture;
  let fake: FakeDocker;
  let ctx: AppContext;
  let events: ServerEvent[];
  let claudeDir: string;
  let defsDir: string;

  const id = (rel: string) => ctx.store.getByRelPath(rel)!.id;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    fake = new FakeDocker();
    claudeDir = path.join(f.root, 'host-claude');
    defsDir = path.join(f.root, 'containers');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# global rules\n');
    writeFileSync(path.join(claudeDir, 'style-examples.md'), '# style\n');
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      dockerRunner: fake,
      runtime: {
        hostUserProfile: 'C:\\Users\\dave_',
        localClaudeDir: claudeDir,
        definitionsDir: defsDir,
        now: () => fake.clock,
        idleMs: 30 * MINUTE,
      },
    });
    events = [];
    ctx.bus.subscribe((e) => events.push(e));
    await addProjects(ctx, STANDARD_PROJECTS);
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  function addRepoContainer(opts: { running?: boolean; label?: string; user?: string; extra?: Record<string, string> } = {}) {
    return fake.addContainer({
      Name: 'vsc-alpha',
      State: { Running: opts.running ?? false, Status: opts.running ? 'running' : 'exited', StartedAt: '2026-12-20T00:00:00Z' },
      Config: {
        Labels: {
          // VS Code writes a lowercase drive letter (spike 1).
          'devcontainer.local_folder': opts.label ?? 'c:\\Users\\dave_\\workspace\\alpha',
          'devcontainer.metadata': JSON.stringify([{ id: 'node' }, { remoteUser: opts.user ?? 'vscode' }]),
          ...(opts.extra ?? {}),
        },
        Env: [],
        User: 'root',
        Image: 'vsc-alpha',
      },
      Mounts: [
        { Type: 'bind', Source: 'c:\\Users\\dave_\\workspace\\alpha', Destination: '/workspaces/alpha', RW: true },
        { Type: 'volume', Source: '/v', Name: 'claude-code-config', Destination: '/home/vscode/.claude', RW: true },
        { Type: 'volume', Source: '/v', Name: 'gcloud-config', Destination: '/home/vscode/.config/gcloud', RW: true },
        { Type: 'volume', Source: '/v', Name: 'gh-config', Destination: '/home/vscode/.config/gh', RW: true },
      ],
      probe: { logins: { 'your-personal-login': true, 'your-work-login': true } },
      claudeMd: '# global rules\n',
      gitDubious: true,
    });
  }

  describe('repo dev containers (spec 6.4, first list)', () => {
    it('finds a stopped container by label, starts it, and returns a handle', async () => {
      const c = addRepoContainer({ label: 'C:/Users/dave_/workspace/alpha/' });
      const handle = await ctx.runtime.ensureRunning(id('alpha'));
      expect(fake.commands()).toContain(`docker start ${c.Id}`);
      expect(handle).toMatchObject({
        kind: 'devcontainer',
        containerName: 'vsc-alpha',
        remoteUser: 'vscode',
        remoteHome: '/home/vscode',
        workspaceFolder: '/workspaces/alpha',
        projectFolder: '/workspaces/alpha',
        arch: 'x64',
        libc: 'glibc',
        gitVersion: '2.56.1',
        gitSupportsRelativeWorktrees: true,
        startedByAcc: true,
      });
    });

    it('adds a safe.directory entry when git reports dubious ownership (item 5)', async () => {
      addRepoContainer();
      await ctx.runtime.ensureRunning(id('alpha'));
      expect(fake.commands().some((c) => c.includes('git config --global --add safe.directory /workspaces/alpha'))).toBe(true);
    });

    it('runs the capability check on first start and recommends by its result', async () => {
      addRepoContainer();
      await ctx.runtime.ensureRunning(id('alpha'));
      const status = await ctx.runtime.status(id('alpha'));
      expect(status.capability?.items.find((i) => i.id === 'github')?.status).toBe('warn');
      expect(status.recommended).toBe('devcontainer');
      expect(events.some((e) => e.type === 'runtime.capability')).toBe(true);
    });

    it('recommends an ACC container when an item fails', async () => {
      addRepoContainer({ user: 'node' });
      fake.find('vsc-alpha')!.probe = { home: '/home/node', logins: { 'your-personal-login': true } };
      const result = await ctx.runtime.checkCapability(id('alpha'));
      expect(result.overall).toBe('fail');
      expect((await ctx.runtime.status(id('alpha'))).recommended).toBe('acc');
    });

    it('checks the repo container of a project on its ACC container without losing track of it', async () => {
      const alpha = id('alpha');
      ctx.runtime.chooseContainer(alpha, 'acc');
      const acc = await ctx.runtime.ensureRunning(alpha);
      expect(acc.containerName).toBe('acc-dev-alpha');
      const repo = addRepoContainer();
      const result = await ctx.runtime.checkCapability(alpha);
      expect(result.containerName).toBe('vsc-alpha');
      // ACC started the repo container only for the check, so it stops it again.
      expect(repo.State.Running).toBe(false);
      const status = await ctx.runtime.status(alpha);
      expect(status).toMatchObject({ choice: 'acc', containerName: 'acc-dev-alpha', state: 'running', recommended: 'devcontainer' });
      expect((await ctx.runtime.getHandle(alpha))?.containerId).toBe(acc.containerId);
    });

    it('does not mark a container that was already running as started by ACC', async () => {
      addRepoContainer({ running: true });
      const handle = await ctx.runtime.ensureRunning(id('alpha'));
      expect(handle.startedByAcc).toBe(false);
      expect(fake.commands().some((c) => c.startsWith('docker start'))).toBe(false);
      const stop = await ctx.runtime.stop(id('alpha'), { force: true });
      expect(stop.stopped).toBe(false);
      expect(stop.reason).toMatch(/did not start/);
    });

    it('builds a missing container with the devcontainer CLI and both id labels', async () => {
      let cliArgs: string[] = [];
      fake.devcontainer = (args) => {
        cliArgs = args;
        const c = addRepoContainer({ running: true });
        return { code: 0, stdout: JSON.stringify({ outcome: 'success', containerId: c.Id }) + '\n', stderr: '' };
      };
      writeFileSync(path.join(f.workspace, 'alpha/.devcontainer/devcontainer.json'), '{"image":"mcr.microsoft.com/devcontainers/base:bookworm"}');
      const handle = await ctx.runtime.ensureRunning(id('alpha'));
      expect(handle.startedByAcc).toBe(true);
      expect(cliArgs).toContain(`devcontainer.local_folder=${HOST_ROOT}\\alpha`);
      expect(cliArgs).toContain(`devcontainer.config_file=${HOST_ROOT}\\alpha\\.devcontainer\\devcontainer.json`);
    });

    it('fails with the VS Code hint for a Compose config', async () => {
      writeFileSync(path.join(f.workspace, 'alpha/.devcontainer/devcontainer.json'), '{"dockerComposeFile":"compose.yml"}');
      await expect(ctx.runtime.ensureRunning(id('alpha'))).rejects.toThrow(/Compose/);
      const status = await ctx.runtime.status(id('alpha'));
      expect(status.state).toBe('failed');
      expect(status.hint).toMatch(/VS Code/);
    });

    it('refuses to start a stopped container that carries the other instance label', async () => {
      addRepoContainer({ extra: { 'acc.instance': 'daily' } });
      await expect(ctx.runtime.ensureRunning(id('alpha'))).rejects.toThrow(/daily instance/);
      expect(fake.commands().some((c) => c.startsWith('docker start'))).toBe(false);
    });
  });

  describe('ACC containers (spec 6.4, second list)', () => {
    it('runs acc-dev-<slug> with the instance label and nested volumes', async () => {
      const pid = id('claude-convos');
      const handle = await ctx.runtime.ensureRunning(pid);
      expect(handle).toMatchObject({ kind: 'acc', containerName: 'acc-dev-claude-convos', remoteUser: 'vscode', projectFolder: '/workspaces/claude-convos', startedByAcc: true });
      const c = fake.find('acc-dev-claude-convos')!;
      expect(c.Config.Labels['acc.instance']).toBe('dev');
      expect(c.Config.Labels['acc.project-id']).toBe(String(pid));
      const empty = c.Mounts.filter((m) => m.Type === 'volume' && m.Name && !['claude-code-config', 'gcloud-config'].includes(m.Name));
      expect(empty.map((m) => m.Destination).sort()).toEqual(['/workspaces/claude-convos/meal-planner', '/workspaces/claude-convos/travel-assistant']);
      for (const m of c.Mounts.filter((m) => m.Type === 'bind')) expect(m.Source.toLowerCase().startsWith('c:\\users\\dave_')).toBe(true);
    });

    it('reuses a running container and starts a stopped one', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      const runs = () => fake.commands().filter((c) => c.startsWith('docker run')).length;
      await ctx.runtime.ensureRunning(pid);
      expect(runs()).toBe(1);
      fake.find('acc-dev-claude-convos')!.State.Running = false;
      await ctx.runtime.ensureRunning(pid);
      expect(runs()).toBe(1);
      expect(fake.commands().filter((c) => c.startsWith('docker start'))).toHaveLength(1);
    });

    it('shares one start between concurrent callers', async () => {
      const pid = id('claude-convos');
      const [a, b] = await Promise.all([ctx.runtime.ensureRunning(pid), ctx.runtime.ensureRunning(pid)]);
      expect(a.containerId).toBe(b.containerId);
      expect(fake.commands().filter((c) => c.startsWith('docker run'))).toHaveLength(1);
    });

    it('builds acc-runner when the base image is missing', async () => {
      fake.images.clear();
      await ctx.runtime.ensureRunning(id('claude-convos'));
      expect(fake.commands().some((c) => c.startsWith('docker build --tag acc-runner:latest'))).toBe(true);
    });

    it('recreates a stopped container whose settings changed, such as the account', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      fake.find('acc-dev-claude-convos')!.State.Running = false;
      ctx.store.patch(pid, { account: 'work' });
      await ctx.runtime.ensureRunning(pid);
      const c = fake.find('acc-dev-claude-convos')!;
      expect(c.Mounts.find((m) => m.Destination === '/home/vscode/.config/gh')?.Name).toBe('gh-config-work');
      expect(c.Mounts.some((m) => m.Name === 'gh-config-personal')).toBe(false);
    });

    it('refuses a same-named container from the other instance or from outside ACC', async () => {
      fake.addContainer({ Name: 'acc-dev-claude-convos', Config: { Labels: { 'acc.instance': 'daily', 'acc.kind': 'acc' }, Env: [], User: '', Image: 'x' } });
      await expect(ctx.runtime.ensureRunning(id('claude-convos'))).rejects.toThrow(/daily instance/);
      expect(fake.commands().some((c) => c.startsWith('docker rm') || c.startsWith('docker start'))).toBe(false);
    });

    it('builds a project image from the definition and keeps Salesforce for work projects', async () => {
      const pid = id('claude-convos');
      expect(() => ctx.runtime.setDefinition(pid, 'salesforce', [], true)).toThrow(/work projects/);
      ctx.store.patch(pid, { account: 'work' });
      const preview = ctx.runtime.setDefinition(pid, 'salesforce', ['playwright'], false);
      expect(preview.written).toBe(false);
      expect(existsSync(path.join(defsDir, 'claude-convos'))).toBe(false);
      const written = ctx.runtime.setDefinition(pid, 'salesforce', ['playwright'], true);
      expect(written.written).toBe(true);
      expect(readFileSync(path.join(defsDir, 'claude-convos', 'Dockerfile'), 'utf8')).toContain('@salesforce/cli');
      await ctx.runtime.ensureRunning(pid);
      const build = fake.calls.find((c) => c.args[0] === 'build' && c.args.includes('acc-dev-claude-convos:latest'))!;
      expect(build.opts?.input).toContain('FROM acc-runner:latest');
      expect(fake.find('acc-dev-claude-convos')!.Mounts.some((m) => m.Name === 'sf-config')).toBe(true);
    });
  });

  describe('stop and idle stop (spec 6.4 and 6.17, item 4)', () => {
    it('stops an ACC-started container after 30 idle minutes, but not while a conversation is active', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      ctx.runtime.conversationActive(pid, 'conv-1');
      fake.clock += 45 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([]);
      ctx.runtime.conversationIdle(pid, 'conv-1');
      fake.clock += 29 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([]);
      fake.clock += 2 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([pid]);
      expect(fake.find('acc-dev-claude-convos')!.State.Running).toBe(false);
      expect(events.some((e) => e.type === 'runtime.idle-stopped')).toBe(true);
    });

    it('never stops a container that VS Code is attached to', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      fake.find('acc-dev-claude-convos')!.vscodeAttached = true;
      fake.clock += 60 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([]);
      expect(fake.find('acc-dev-claude-convos')!.State.Running).toBe(true);
    });

    it('never stops a container that someone else restarted', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      const c = fake.find('acc-dev-claude-convos')!;
      c.State.StartedAt = '2026-12-23T11:00:00.000Z';
      fake.clock += 60 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([]);
      expect((await ctx.runtime.stop(pid, { force: true })).stopped).toBe(false);
    });

    it('never stops a container with the other instance label', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      fake.find('acc-dev-claude-convos')!.Config.Labels['acc.instance'] = 'daily';
      fake.clock += 60 * MINUTE;
      expect(await ctx.runtime.sweepIdle()).toEqual([]);
      const r = await ctx.runtime.stop(pid, { force: true });
      expect(r).toMatchObject({ stopped: false });
      expect(r.reason).toMatch(/daily instance/);
      expect(fake.commands().some((c) => c.startsWith('docker stop'))).toBe(false);
    });

    it('stops on request only when no conversation is active, unless forced', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      ctx.runtime.conversationActive(pid, 1);
      expect((await ctx.runtime.stop(pid)).stopped).toBe(false);
      expect((await ctx.runtime.stop(pid, { force: true })).stopped).toBe(true);
    });
  });

  it('runs commands in the container as the remote user, with env names only', async () => {
    const pid = id('claude-convos');
    const handle = await ctx.runtime.ensureRunning(pid);
    const r = await ctx.runtime.exec(handle, ['git', 'status'], { env: { GH_TOKEN: 'secret-value' } });
    expect(r.code).toBe(0);
    const call = fake.calls[fake.calls.length - 1]!;
    expect(call.args).toEqual(['exec', '-i', '-u', 'vscode', '-w', '/workspaces/claude-convos', '-e', 'GH_TOKEN', handle.containerId, 'git', 'status']);
    expect(call.args.join(' ')).not.toContain('secret-value');
    expect(call.opts?.env).toEqual({ GH_TOKEN: 'secret-value' });
  });

  it('fails with a hint when the host path is unknown', async () => {
    const pid = id('claude-convos');
    ctx.db.prepare('UPDATE projects SET host_path = NULL WHERE id = ?').run(pid);
    await expect(ctx.runtime.ensureRunning(pid)).rejects.toThrow(/host path/);
    expect((await ctx.runtime.status(pid)).hint).toMatch(/HOST_WORKSPACE_DIR/);
  });

  describe('routes under /api/projects/:id/runtime', () => {
    let app: FastifyInstance;
    beforeEach(async () => {
      app = await buildApp(ctx);
    });
    afterEach(async () => {
      await app.close();
    });

    it('reports status, starts, and stops', async () => {
      const pid = id('claude-convos');
      const s = await app.inject({ method: 'GET', url: `/api/projects/${pid}/runtime` });
      expect(s.json().status).toMatchObject({ choice: 'acc', state: 'unknown', template: null, addons: [] } satisfies Partial<RuntimeStatus>);
      const start = await app.inject({ method: 'POST', url: `/api/projects/${pid}/runtime/start?wait=1` });
      expect(start.statusCode).toBe(200);
      expect(start.json().handle.containerName).toBe('acc-dev-claude-convos');
      expect(start.json().status.state).toBe('running');
      const stop = await app.inject({ method: 'POST', url: `/api/projects/${pid}/runtime/stop`, payload: {} });
      expect(stop.json().result.stopped).toBe(true);
      expect((await app.inject({ method: 'GET', url: '/api/projects/9999/runtime' })).statusCode).toBe(404);
    });

    it('starts in the background with 202', async () => {
      const pid = id('claude-convos');
      const res = await app.inject({ method: 'POST', url: `/api/projects/${pid}/runtime/start` });
      expect(res.statusCode).toBe(202);
    });

    it('stores the container choice and validates it', async () => {
      const alpha = id('alpha');
      const res = await app.inject({ method: 'PUT', url: `/api/projects/${alpha}/runtime/choice`, payload: { choice: 'acc' } });
      expect(res.json().status.choice).toBe('acc');
      const bad = await app.inject({ method: 'PUT', url: `/api/projects/${id('claude-convos')}/runtime/choice`, payload: { choice: 'devcontainer' } });
      expect(bad.statusCode).toBe(400);
      const invalid = await app.inject({ method: 'PUT', url: `/api/projects/${alpha}/runtime/choice`, payload: { choice: 'vm' } });
      expect(invalid.statusCode).toBe(400);
    });

    it('previews a definition and writes it only with confirm', async () => {
      const pid = id('claude-convos');
      const preview = await app.inject({ method: 'PUT', url: `/api/projects/${pid}/runtime/definition`, payload: { template: 'node', addons: ['playwright'] } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json().written).toBe(false);
      expect(preview.json().preview.files[0].content).toContain('Template: Node');
      expect(existsSync(path.join(defsDir, 'claude-convos'))).toBe(false);
      const write = await app.inject({
        method: 'PUT',
        url: `/api/projects/${pid}/runtime/definition`,
        payload: { template: 'node', addons: ['playwright'], confirm: true, planKey: preview.json().preview.planKey },
      });
      expect(write.json().written).toBe(true);
      expect(write.json().status).toMatchObject({ template: 'node', addons: ['playwright'] });
      const sf = await app.inject({ method: 'PUT', url: `/api/projects/${pid}/runtime/definition`, payload: { template: 'salesforce' } });
      expect(sf.statusCode).toBe(400);
    });

    it('returns the capability result', async () => {
      addRepoContainer();
      const alpha = id('alpha');
      expect((await app.inject({ method: 'GET', url: `/api/projects/${alpha}/runtime/capability` })).json().capability).toBeNull();
      const run = await app.inject({ method: 'POST', url: `/api/projects/${alpha}/runtime/capability` });
      expect(run.json().capability.items).toHaveLength(7);
      expect((await app.inject({ method: 'GET', url: `/api/projects/${alpha}/runtime/capability` })).json().capability.overall).toBe('warn');
    });
  });
});
