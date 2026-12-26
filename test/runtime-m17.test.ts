// Tests for milestone M17: the ACC container offer, the definition plan key,
// the stale choice flag, the effective setup read, and the model choices.
// Docker is the fake in test/helpers/fake-docker.ts. The effective setup
// scripts run with this machine's `sh` against temp folders, so the real
// script text is tested without a container.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { PLUGIN_SCRIPT, READ_SCRIPT, parseRead } from '../src/server/project-settings/effective.js';
import type { EffectiveSetupResult } from '../src/shared/effective-setup.js';
import type { AccSwitchPreview, DefinitionPlan } from '../src/shared/runtime.js';
import type { CommandResult } from '../src/server/runtime/command.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';
import { GH_VOLUMES, PERSONAL, useAccount, WORK } from './helpers/accounts.js';

describe('milestone M17 runtime and project gaps', () => {
  let f: Fixture;
  let fake: FakeDocker;
  let ctx: AppContext;
  let app: FastifyInstance;
  let defsDir: string;

  const id = (rel: string) => ctx.store.getByRelPath(rel)!.id;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    fake = new FakeDocker();
    const claudeDir = path.join(f.root, 'host-claude');
    defsDir = path.join(f.root, 'containers');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# global rules\n');
    writeFileSync(path.join(claudeDir, 'style-examples.md'), '# style\n');
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      dockerRunner: fake,
      runtime: { hostUserProfile: 'C:\\Users\\example', localClaudeDir: claudeDir, definitionsDir: defsDir, now: () => fake.clock },
    });
    await addProjects(ctx, STANDARD_PROJECTS);
    app = await buildApp({ ...ctx, logger: false });
  });
  afterEach(async () => {
    await app.close();
    ctx.close();
    f.cleanup();
  });

  const runCommands = () => fake.commands().filter((c) => /^docker (run|start|build|stop|rm)\b/.test(c));

  describe('the container choice flag', () => {
    it('raises the flag when an ACC project gains a dev container and clears it when the dev container goes away', async () => {
      const pid = id('sample-notes');
      expect(ctx.store.get(pid)!.containerChoicePending).toBe(false);
      f.write('sample-notes/.devcontainer/devcontainer.json', '{}');
      await ctx.indexer.run('test');
      expect(ctx.store.get(pid)!.containerChoicePending).toBe(true);
      rmSync(path.join(f.workspace, 'sample-notes/.devcontainer'), { recursive: true });
      await ctx.indexer.run('test');
      expect(ctx.store.get(pid)!.containerChoicePending).toBe(false);
      expect((await ctx.runtime.status(pid)).choicePending).toBe(false);
    });

    it('keeps a failed check as a recommendation and lets Dave switch to an ACC container', async () => {
      const pid = id('alpha');
      fake.addContainer({
        Name: 'vsc-alpha',
        State: { Running: true, Status: 'running', StartedAt: '2026-12-20T00:00:00Z' },
        Config: {
          Labels: {
            'devcontainer.local_folder': 'c:\\Users\\example\\workspace\\alpha',
            'devcontainer.metadata': JSON.stringify([{ remoteUser: 'node' }]),
          },
          Env: [],
          User: 'root',
          Image: 'vsc-alpha',
        },
        Mounts: [{ Type: 'bind', Source: 'c:\\Users\\example\\workspace\\alpha', Destination: '/workspaces/alpha', RW: true }],
        probe: { home: '/home/node' },
      });
      const check = await app.inject({ method: 'POST', url: `/api/projects/${pid}/runtime/capability` });
      expect(check.json().capability.overall).toBe('fail');
      const before = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/runtime` })).json().status;
      expect(before).toMatchObject({ choice: 'devcontainer', recommended: 'acc', choicePending: false });
      const failed = before.capability.items.filter((i: { status: string }) => i.status === 'fail');
      expect(failed.map((i: { id: string }) => i.id)).toContain('claude-config');
      expect(failed.every((i: { reason: string }) => /\.$/.test(i.reason))).toBe(true);

      const chosen = await app.inject({ method: 'PUT', url: `/api/projects/${pid}/runtime/choice`, payload: { choice: 'acc' } });
      expect(chosen.json().status).toMatchObject({ choice: 'acc', choicePending: false });
      const back = await app.inject({ method: 'PUT', url: `/api/projects/${pid}/runtime/choice`, payload: { choice: 'devcontainer' } });
      expect(back.json().status.choice).toBe('devcontainer');
    });
  });

  describe('the ACC container preview', () => {
    it('describes the container that a switch would use and starts nothing', async () => {
      const pid = id('sample-notes');
      useAccount(ctx, pid, PERSONAL);
      const res = await app.inject({ method: 'GET', url: `/api/projects/${pid}/runtime/acc-preview` });
      expect(res.statusCode).toBe(200);
      const p = res.json().preview as AccSwitchPreview;
      expect(p.containerName).toBe('acc-dev-sample-notes');
      expect(p.workspaceFolder).toBe('/workspaces/sample-notes');
      expect(p.sentences[0]).toMatch(/changes no file in the repo/);
      expect(p.sentences.join(' ')).toMatch(new RegExp(GH_VOLUMES.personal));
      expect(p.sentences.join(' ')).toMatch(/hides 2 nested project folders/);
      expect(p.mounts.some((m) => m.target === '/workspaces/sample-notes' && m.type === 'bind')).toBe(true);
      expect(p.envNames).toContain('CLAUDE_CONFIG_DIR');
      expect(JSON.stringify(p)).not.toMatch(/"value"/);
      expect(runCommands()).toEqual([]);
      expect((await app.inject({ method: 'GET', url: '/api/projects/9999/runtime/acc-preview' })).statusCode).toBe(404);
    });

    it('says when the project has no GitHub account', async () => {
      const pid = id('sample-notes');
      useAccount(ctx, pid, null);
      const p = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/runtime/acc-preview` })).json().preview as AccSwitchPreview;
      expect(p.sentences.join(' ')).toMatch(/no version control account/);
    });
  });

  describe('the definition plan key', () => {
    const put = (pid: number, payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: `/api/projects/${pid}/runtime/definition`, payload });

    it('previews with a key, refuses a confirm without one, and writes only with the current key', async () => {
      const pid = id('sample-notes');
      const first = await put(pid, { template: 'node', addons: ['playwright'] });
      const plan = first.json().preview as DefinitionPlan;
      expect(first.json().written).toBe(false);
      expect(plan.relFolder).toBe('containers/sample-notes');
      expect(plan.files.map((x) => x.relPath)).toEqual(['containers/sample-notes/Dockerfile', 'containers/sample-notes/definition.json']);
      expect(plan.files.every((x) => !x.existed && x.before === null && x.changed)).toBe(true);
      expect(plan.planKey).toMatch(/^[0-9a-f]{16}$/);

      const noKey = await put(pid, { template: 'node', addons: ['playwright'], confirm: true });
      expect(noKey.statusCode).toBe(400);
      expect(existsSync(path.join(defsDir, 'sample-notes'))).toBe(false);

      const otherChoice = await put(pid, { template: 'python', addons: [], confirm: true, planKey: plan.planKey });
      expect(otherChoice.statusCode).toBe(409);
      expect(otherChoice.json().preview.files[0].content).toContain('Template: Python');
      expect(existsSync(path.join(defsDir, 'sample-notes'))).toBe(false);

      const ok = await put(pid, { template: 'node', addons: ['playwright'], confirm: true, planKey: plan.planKey });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().written).toBe(true);
      expect(readFileSync(path.join(defsDir, 'sample-notes', 'Dockerfile'), 'utf8')).toContain('Template: Node');

      const again = (await put(pid, { template: 'node', addons: ['playwright'] })).json().preview as DefinitionPlan;
      expect(again.changed).toBe(false);
      expect(again.files.every((x) => x.existed && !x.changed)).toBe(true);
    });

    it('answers 409 with the new preview when a file changed on disk after the preview', async () => {
      const pid = id('sample-notes');
      const plan = (await put(pid, { template: 'python', addons: [] })).json().preview as DefinitionPlan;
      mkdirSync(path.join(defsDir, 'sample-notes'), { recursive: true });
      writeFileSync(path.join(defsDir, 'sample-notes', 'Dockerfile'), '# edited by hand\n');
      const stale = await put(pid, { template: 'python', addons: [], confirm: true, planKey: plan.planKey });
      expect(stale.statusCode).toBe(409);
      const fresh = stale.json().preview as DefinitionPlan;
      expect(fresh.planKey).not.toBe(plan.planKey);
      expect(fresh.files[0]).toMatchObject({ existed: true, before: '# edited by hand\n', changed: true });
      expect(readFileSync(path.join(defsDir, 'sample-notes', 'Dockerfile'), 'utf8')).toBe('# edited by hand\n');
      const ok = await put(pid, { template: 'python', addons: [], confirm: true, planKey: fresh.planKey });
      expect(ok.json().written).toBe(true);
    });

    it('allows Salesforce for any account (Phase 8 spec section 5.4)', async () => {
      const pid = id('sample-notes');
      useAccount(ctx, pid, PERSONAL);
      expect((await put(pid, { template: 'salesforce', addons: [] })).statusCode).toBe(200);
      useAccount(ctx, pid, null);
      expect((await put(pid, { template: 'salesforce', addons: [] })).statusCode).toBe(200);
    });
  });

  describe('parseRead', () => {
    it('frames files and lists by the marker, so file text cannot fake a section', () => {
      const m = 'ACC-abc';
      const out = [
        `${m} META config /home/vscode/.claude`,
        `${m} FILE user-settings`,
        '{"a":1}',
        'ACC-other END',
        `ACC-other FILE project-settings`,
        `${m} END`,
        `${m} FILE project-settings`,
        '',
        `${m} END`,
        `${m} MISSING local-settings`,
        `${m} TOOBIG user-config 9000000`,
        `${m} LIST user-skills`,
        `${m} END`,
        `${m} LIST project-skills`,
        'dir tidy',
        'file README.md',
        `${m} END`,
        `${m} DONE`,
        '',
      ].join('\n');
      const r = parseRead(out, m);
      expect(r.done).toBe(true);
      expect(r.meta.get('config')).toBe('/home/vscode/.claude');
      expect(r.top.files.get('user-settings')).toBe('{"a":1}\nACC-other END\nACC-other FILE project-settings');
      expect(r.top.files.get('project-settings')).toBe('');
      expect(r.top.missing.has('local-settings')).toBe(true);
      expect(r.top.tooBig.get('user-config')).toBe(9000000);
      expect(r.top.lists.get('user-skills')).toEqual({ dirs: [], files: [] });
      expect(r.top.lists.get('project-skills')).toEqual({ dirs: ['tidy'], files: ['README.md'] });
    });

    it('keeps values out of the script text', () => {
      expect(READ_SCRIPT).not.toMatch(/workspaces|vscode\//);
      expect(PLUGIN_SCRIPT).not.toMatch(/workspaces|plugins\/cache/);
    });
  });

  describe('the effective setup read', () => {
    let runtimeHome: string;
    let projectMap: Record<string, string>;
    let execCalls: string[][];

    /** Runs the read scripts on this machine. Container paths map to temp folders. */
    function localExec(argv: string[]): CommandResult {
      execCalls.push(argv);
      const mapped = argv.map((a) => {
        for (const [from, to] of Object.entries(projectMap)) if (a === from || a.startsWith(`${from}/`)) return to + a.slice(from.length);
        if (a.startsWith('/home/vscode')) return runtimeHome + a.slice('/home/vscode'.length);
        return a;
      });
      try {
        const stdout = execFileSync(mapped[0]!, mapped.slice(1), { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: runtimeHome }, encoding: 'utf8' });
        return { code: 0, stdout, stderr: '' };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    }

    const writeJson = (p: string, v: unknown) => {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(v, null, 2) + '\n');
    };

    beforeEach(() => {
      execCalls = [];
      runtimeHome = path.join(f.root, 'runtime-home');
      const cfg = path.join(runtimeHome, '.claude');
      writeJson(path.join(cfg, 'settings.json'), {
        enabledPlugins: { 'github-workflow@github-workflows': true, 'user-only@example-market': true },
        env: { EXAMPLE_TOKEN: 'fixture-secret-value' },
        hooks: { Stop: [] },
      });
      writeJson(path.join(cfg, 'plugins/installed_plugins.json'), {
        version: 2,
        plugins: {
          'github-workflow@github-workflows': [{ installPath: '/home/vscode/.claude/plugins/cache/gw/1.0.0', version: '1.0.0' }],
          'user-only@example-market': [{ installPath: '/home/vscode/.claude/plugins/cache/uo/0.1.0', version: '0.1.0' }],
        },
      });
      writeFileSync(path.join(mkdirP(path.join(cfg, 'plugins/cache/gw/1.0.0/skills/next-issue')), 'SKILL.md'), '---\nname: next-issue\n---\n');
      writeFileSync(path.join(mkdirP(path.join(cfg, 'plugins/cache/gw/1.0.0/agents')), 'code-writer.md'), '---\nname: code-writer\n---\n');
      writeJson(path.join(cfg, 'plugins/cache/uo/0.1.0/.mcp.json'), { mcpServers: { browser: { command: 'npx', args: ['--token', 'fixture-arg-secret'] } } });
      writeJson(path.join(runtimeHome, '.claude.json'), {
        mcpServers: { context: { type: 'http', url: 'https://example.invalid/mcp?key=fixture-url-secret', headers: { KEY: 'fixture-header-secret' } } },
        primaryApiKey: 'fixture-api-key',
      });

      f.write('sample-notes/.claude/settings.json', JSON.stringify({ enabledPlugins: { 'github-workflow@github-workflows': true, 'absent@example-market': true } }));
      f.write('sample-notes/.mcp.json', JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['docs-mcp'] } } }));
      f.write('sample-notes/.claude/skills/tidy/SKILL.md', '---\nname: tidy\n---\n');
      projectMap = { '/workspaces/sample-notes': path.join(f.workspace, 'sample-notes') };
      fake.onExec = (_c, argv) => (argv[0] === 'sh' && (argv[2] === READ_SCRIPT || argv[2] === PLUGIN_SCRIPT) ? localExec(argv) : undefined);
    });

    function mkdirP(p: string): string {
      mkdirSync(p, { recursive: true });
      return p;
    }

    const read = async (pid: number) => {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${pid}/settings/effective` });
      expect(res.statusCode).toBe(200);
      return res.json().result as EffectiveSetupResult;
    };

    it('answers with a message and starts nothing when no runtime runs', async () => {
      const r = await read(id('sample-notes'));
      expect(r.running).toBe(false);
      expect(r.message).toMatch(/not running/);
      expect(r.message).toMatch(/does not start it/);
      expect(r.setup).toBeNull();
      expect(runCommands()).toEqual([]);
      expect(execCalls).toEqual([]);
      expect((await app.inject({ method: 'GET', url: '/api/projects/9999/settings/effective' })).statusCode).toBe(404);
    });

    it('reads the running runtime with docker exec -i and marks the differences', async () => {
      const pid = id('sample-notes');
      await ctx.runtime.ensureRunning(pid);
      const before = runCommands().length;
      const r = await read(pid);
      expect(runCommands().length).toBe(before);
      expect(r.running).toBe(true);
      expect(r.error).toBeNull();
      expect(r.container).toMatchObject({ name: 'acc-dev-sample-notes', kind: 'acc', remoteUser: 'vscode' });

      // Both reads went through docker exec -i, and the values came as positional arguments.
      const execs = fake.calls.filter((c) => c.args[0] === 'exec');
      expect(execs.slice(-2).every((c) => c.args[1] === '-i')).toBe(true);
      expect(execCalls[0]!.slice(0, 4)).toEqual(['sh', '-c', READ_SCRIPT, 'acc-setup']);
      expect(execCalls[0]![5]).toBe('/workspaces/sample-notes');
      expect(execCalls[1]!.slice(0, 4)).toEqual(['sh', '-c', PLUGIN_SCRIPT, 'acc-plugins']);
      expect(execCalls[1]).toContain('/home/vscode/.claude/plugins/cache/gw/1.0.0');

      const setup = r.setup!;
      const row = (kind: string, name: string) => setup.rows.find((x) => x.kind === kind && x.name === name);
      expect(row('plugin', 'github-workflow@github-workflows')).toMatchObject({ inFiles: true, inRuntime: true, runtimeSource: 'project' });
      expect(row('plugin', 'absent@example-market')).toMatchObject({ inFiles: true, inRuntime: false });
      expect(row('plugin', 'user-only@example-market')).toMatchObject({ inFiles: false, inRuntime: true, runtimeSource: 'user' });
      expect(row('skill', 'tidy')).toMatchObject({ inFiles: true, inRuntime: true, runtimeSource: 'project' });
      expect(row('skill', 'next-issue')).toMatchObject({ inFiles: false, inRuntime: true, runtimeSource: 'plugin', plugin: 'github-workflow@github-workflows' });
      expect(row('agent', 'code-writer')).toMatchObject({ inRuntime: true, runtimeSource: 'plugin' });
      expect(row('mcp', 'docs')).toMatchObject({ inFiles: true, inRuntime: true, runtimeSource: '.mcp.json' });
      expect(row('mcp', 'context')).toMatchObject({ inFiles: false, inRuntime: true, runtimeSource: 'user config' });
      expect(row('mcp', 'browser')).toMatchObject({ inRuntime: true, runtimeSource: 'plugin' });

      const user = setup.settingsFiles.find((s) => s.scope === 'user')!;
      expect(user).toMatchObject({ exists: true, envNames: ['EXAMPLE_TOKEN'], hookEvents: ['Stop'] });
      expect(setup.settingsFiles.find((s) => s.scope === 'local')!.exists).toBe(false);

      expect(r.differences).toEqual([
        {
          kind: 'plugin',
          name: 'absent@example-market',
          status: 'missing',
          sentence: 'The files turn on the plugin absent@example-market, but the runtime has not installed it.',
        },
      ]);
      const text = JSON.stringify(r);
      for (const secret of ['fixture-secret-value', 'fixture-arg-secret', 'fixture-url-secret', 'fixture-header-secret', 'fixture-api-key']) {
        expect(text).not.toContain(secret);
      }
    });

    it('marks a project file that the runtime sees differently', async () => {
      const pid = id('sample-notes');
      await ctx.runtime.ensureRunning(pid);
      const copy = path.join(f.root, 'runtime-copy');
      writeJson(path.join(copy, '.claude/settings.json'), { enabledPlugins: { 'github-workflow@github-workflows': false } });
      projectMap = { '/workspaces/sample-notes': copy };
      const r = await read(pid);
      const sentences = r.differences.map((d) => d.sentence);
      expect(sentences).toContain('The runtime reads a different .claude/settings.json than the project folder holds.');
      expect(sentences).toContain("The project folder has .mcp.json, but the runtime can't see it.");
      expect(sentences).toContain("The files turn on the plugin github-workflow@github-workflows, but the runtime's project settings turn it off.");
      expect(sentences).toContain("The files set up the skill tidy, but the runtime does not see it.");
    });

    it('reports a read that did not finish', async () => {
      const pid = id('sample-notes');
      await ctx.runtime.ensureRunning(pid);
      fake.onExec = (_c, argv) => (argv[2] === READ_SCRIPT ? { code: 126, stdout: '', stderr: 'sh: not found' } : undefined);
      const r = await read(pid);
      expect(r.running).toBe(true);
      expect(r.error).toMatch(/did not finish: sh: not found/);
    });
  });

  describe('model choices', () => {
    it('lists the model IDs from the settings', async () => {
      ctx.settings.set('models.sonnet', 'claude-sonnet-test');
      const res = await app.inject({ method: 'GET', url: '/api/model-choices' });
      expect(res.json().choices).toEqual([
        { alias: 'opus', label: 'Opus', model: 'claude-opus-5-5' },
        { alias: 'sonnet', label: 'Sonnet', model: 'claude-sonnet-test' },
        { alias: 'haiku', label: 'Haiku', model: 'claude-haiku-4-5' },
      ]);
    });
  });
});
