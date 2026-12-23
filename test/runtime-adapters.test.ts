import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import { GH_AS_ACCOUNT_SCRIPT, RuntimeTaskAdapter } from '../src/server/runtime/adapters.js';
import { GCLOUD_ARGV } from '../src/server/auth/monitor.js';
import { UnavailableError } from '../src/server/git/errors.js';
import type { ServerEvent } from '../src/shared/events.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('runtime adapters for M4 and M5', () => {
  let f: Fixture;
  let fake: FakeDocker;
  let ctx: AppContext;
  let events: ServerEvent[];
  const id = (rel: string) => ctx.store.getByRelPath(rel)!.id;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    fake = new FakeDocker();
    const claudeDir = path.join(f.root, 'host-claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# rules\n');
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      dockerRunner: fake,
      runtime: { hostUserProfile: 'C:\\Users\\dave_', localClaudeDir: claudeDir, definitionsDir: path.join(f.root, 'containers') },
    });
    events = [];
    ctx.bus.subscribe((e) => events.push(e));
    await addProjects(ctx, STANDARD_PROJECTS);
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  describe('RuntimeSource and RuntimeExec (M4)', () => {
    it('lists running containers with their projects and login volumes', async () => {
      const pid = id('claude-convos');
      ctx.store.patch(pid, { account: 'work' });
      await ctx.runtime.ensureRunning(pid);
      const list = await ctx.runtimeMonitor.list();
      expect(list).toEqual([
        {
          id: 'acc-dev-claude-convos',
          label: 'acc-dev-claude-convos',
          projects: [{ projectId: pid, cwd: '/workspaces/claude-convos' }],
          volumes: { gcloud: 'gcloud-config', gh: 'gh-config-work' },
        },
      ]);
      fake.find('acc-dev-claude-convos')!.State.Running = false;
      expect(await ctx.runtimeMonitor.list()).toEqual([]);
    });

    it('runs a check as the remote user and rejects when the container is gone', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      const rt = (await ctx.runtimeMonitor.forProject(pid))!;
      const r = await ctx.runtimeMonitor.exec(rt, ['gh', 'auth', 'status'], { cwd: '/workspaces/claude-convos', env: { A: '1' } });
      expect(r.exitCode).toBe(0);
      const call = fake.calls.find((c) => c.args.some((a, i) => a === '-e' && c.args[i + 1] === 'A'))!;
      expect(call.args.slice(0, 7)).toEqual(['exec', '-i', '-u', 'vscode', '-w', '/workspaces/claude-convos', '-e']);
      fake.containers.clear();
      await expect(ctx.runtimeMonitor.exec(rt, ['true'])).rejects.toThrow(/No such container/);
    });

    it('publishes runtime.ready once per start and runs the sign-in checks', async () => {
      const pid = id('claude-convos');
      await ctx.runtime.ensureRunning(pid);
      await ctx.runtime.ensureRunning(pid);
      expect(events.filter((e) => e.type === 'runtime.ready')).toEqual([
        expect.objectContaining({ data: { runtimeId: 'acc-dev-claude-convos', projectId: pid } }),
      ]);
      await settle();
      expect(fake.commands().some((c) => c.includes(GCLOUD_ARGV.join(' ')))).toBe(true);
    });

    it('publishes runtime.failed, which raises a runtime_failed alert', async () => {
      const pid = id('claude-convos');
      ctx.db.prepare('UPDATE projects SET host_path = NULL WHERE id = ?').run(pid);
      await expect(ctx.runtime.ensureRunning(pid)).rejects.toThrow();
      const failed = events.find((e) => e.type === 'runtime.failed');
      expect(failed?.data).toMatchObject({ runtimeId: `project-${pid}`, projectId: pid });
      expect(ctx.alerts.list().needYou.some((a) => a.kind === 'runtime_failed')).toBe(true);
    });
  });

  describe('RuntimeGitProbe and CommandExecutor (M5)', () => {
    it("reports the runtime's git version", async () => {
      const adapter = new RuntimeTaskAdapter(ctx.runtime);
      const project = ctx.store.get(id('claude-convos'))!;
      expect(await adapter.gitVersion(project)).toBe('git version 2.56.1');
      // The stored version answers without another start.
      // Background sign-in checks use exec, so count only the other docker calls.
      const nonExec = () => fake.calls.filter((c) => c.args[0] !== 'exec').length;
      const before = nonExec();
      expect(await adapter.gitVersion(project)).toBe('git version 2.56.1');
      expect(nonExec()).toBe(before);
    });

    it('returns null when the runtime can not start', async () => {
      const adapter = new RuntimeTaskAdapter(ctx.runtime);
      ctx.db.prepare('UPDATE projects SET host_path = NULL').run();
      expect(await adapter.gitVersion(ctx.store.get(id('claude-convos'))!)).toBeNull();
    });

    it("runs gh as the project's account and never for an account of none", async () => {
      const adapter = new RuntimeTaskAdapter(ctx.runtime);
      const pid = id('claude-convos');
      await expect(adapter.run(ctx.store.get(pid)!, ['gh', 'issue', 'list'])).rejects.toBeInstanceOf(UnavailableError);
      ctx.store.patch(pid, { account: 'work' });
      ctx.settings.set('accounts.identities', {
        ...ctx.settings.get('accounts.identities'),
        work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.example' },
      });
      const r = await adapter.run(ctx.store.get(pid)!, ['gh', 'issue', 'list']);
      expect(r.exitCode).toBe(0);
      const call = fake.calls[fake.calls.length - 1]!;
      const argv = call.args.slice(call.args.indexOf('-w') + 3);
      expect(argv).toEqual(['sh', '-c', GH_AS_ACCOUNT_SCRIPT, 'acc-gh', 'octo-work', 'gh', 'issue', 'list']);
      expect(call.args[call.args.indexOf('-w') + 1]).toBe('/workspaces/claude-convos');
    });

    it('refuses to run gh with a placeholder login (milestone M23, upgrade safety)', async () => {
      const adapter = new RuntimeTaskAdapter(ctx.runtime);
      const pid = id('claude-convos');
      ctx.store.patch(pid, { account: 'work' });
      // No identity was configured, so the account still has the ship-time placeholder login.
      await expect(adapter.run(ctx.store.get(pid)!, ['gh', 'issue', 'list'])).rejects.toThrow(/placeholder/);
    });
  });

  it('starts the container when a task is created (spec 12, item 39)', async () => {
    const pid = id('claude-convos');
    ctx.bus.publish('task.created', { taskId: 1, projectId: pid });
    await settle();
    expect(fake.find('acc-dev-claude-convos')?.State.Running).toBe(true);
  });

  it('logs and swallows a failed start for a new task', async () => {
    const pid = id('claude-convos');
    ctx.db.prepare('UPDATE projects SET host_path = NULL WHERE id = ?').run(pid);
    ctx.bus.publish('task.created', { taskId: 2, projectId: pid });
    await settle();
    expect((await ctx.runtime.status(pid)).state).toBe('failed');
  });
});

describe('the default context in tests', () => {
  it('never reaches the real Docker daemon', async () => {
    const f = makeFixture();
    buildStandardWorkspace(f);
    const ctx = createContext(f.config, { describer: new FakeDescriber() });
    try {
      await addProjects(ctx, STANDARD_PROJECTS);
      await expect(ctx.runtime.ensureRunning(ctx.store.getByRelPath('claude-convos')!.id)).rejects.toThrow(/disabled in tests/);
    } finally {
      ctx.close();
      f.cleanup();
    }
  });
});
