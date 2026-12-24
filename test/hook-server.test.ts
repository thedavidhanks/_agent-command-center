// The app side of the outside-session hook (spec section 6.7, items 6 to 15),
// driven with Fastify inject, plus the full round trip against a real server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { containerCommand, hostInstructions, mergeSettings, removeFromSettings } from '../src/server/hook/install.js';
import type { ContainerInfo } from '../src/server/runtime/docker.js';
import { insertProject } from './helpers/alerts.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { permissionInput, placeHook, runHook, until } from './helpers/hook.js';

function container(over: Partial<ContainerInfo>): ContainerInfo {
  return {
    id: 'abc123def456' + '0'.repeat(52),
    name: 'chore-planner_devcontainer-app-1',
    image: 'img',
    running: true,
    status: 'running',
    startedAt: null,
    created: '2026-12-23T00:00:00Z',
    labels: {},
    mounts: [],
    env: {},
    user: 'vscode',
    ...over,
  };
}

describe('hook server', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let configDir: string;
  let containers: Record<string, ContainerInfo>;
  let now: number;

  beforeEach(async () => {
    f = makeFixture();
    configDir = path.join(f.root, 'claude-config');
    containers = {};
    now = Date.parse('2026-12-23T12:00:00Z');
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      hook: {
        configDir,
        holdMs: 300,
        staleMs: 60_000,
        now: () => now,
        inspect: async (ref) => containers[ref] ?? null,
      },
    });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const secret = () => ctx.hook.secret();
  const openBody = (over: Record<string, unknown> = {}) => ({
    hookVersion: 1,
    location: 'host',
    hostname: 'desktop',
    sessionId: 's-1',
    cwd: `${HOST_ROOT}\\chore-planner`,
    transcriptPath: null,
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
    permissionSuggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }],
    ...over,
  });
  const open = (over: Record<string, unknown> = {}, headers: Record<string, string> = { 'x-acc-hook-secret': secret() }) =>
    app.inject({ method: 'POST', url: '/api/hook/v1/prompts', headers, payload: openBody(over) });

  describe('secret and Host', () => {
    it('rejects hook requests without the right secret (spec 10, item 6)', async () => {
      expect((await open({}, {})).statusCode).toBe(401);
      expect((await open({}, { 'x-acc-hook-secret': 'b'.repeat(64) })).statusCode).toBe(401);
      expect((await open({}, { 'x-acc-hook-secret': secret().slice(0, 10) })).statusCode).toBe(401);
      for (const url of ['/api/hook/v1/prompts/1/wait', '/api/hook/v1/prompts/1/release', '/api/hook/v1/ping']) {
        expect((await app.inject({ method: 'POST', url, payload: { reason: 'time_limit', location: 'host' } })).statusCode).toBe(401);
      }
      expect((await open()).statusCode).toBe(201);
    });

    it('keeps one secret per instance database (spec 6.17, item 4a)', async () => {
      const first = secret();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(secret()).toBe(first);
      const other = makeFixture();
      const ctx2 = createContext(other.config, { describer: new FakeDescriber() });
      try {
        expect(ctx2.hook.secret()).not.toBe(first);
      } finally {
        await ctx2.close();
        other.cleanup();
      }
    });

    it('allows host.docker.internal only on hook routes with a valid secret (spec 6.7, item 15)', async () => {
      const docker = { host: 'host.docker.internal:4318' };
      expect((await open({}, { ...docker })).statusCode).toBe(403);
      expect((await open({}, { ...docker, 'x-acc-hook-secret': 'wrong' })).statusCode).toBe(403);
      expect((await open({}, { ...docker, 'x-acc-hook-secret': secret() })).statusCode).toBe(201);
      for (const url of ['/api/health', '/api/prompts', '/api/hook/status', '/api/hook/install/host']) {
        const res = await app.inject({ method: 'GET', url, headers: { ...docker, 'x-acc-hook-secret': secret() } });
        expect(res.statusCode, url).toBe(403);
      }
      for (const url of ['/api/hook/v1/../../api/prompts', '/api/hook/v1/%2e%2e/%2e%2e/api/prompts', '/api/hook/v1/..%2f..%2fapi/prompts']) {
        const res = await app.inject({ method: 'GET', url, headers: { ...docker, 'x-acc-hook-secret': secret() } });
        expect([403, 404], url).toContain(res.statusCode);
      }
      const evil = await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example:4318' } });
      expect(evil.statusCode).toBe(403);
      const crossOrigin = await open({}, { ...docker, 'x-acc-hook-secret': secret(), origin: 'http://evil.example' });
      expect(crossOrigin.statusCode).toBe(403);
    });
  });

  describe('cwd mapping (spec 6.7, item 8)', () => {
    let meal: number;
    let nested: number;
    beforeEach(() => {
      meal = insertProject(ctx.db, 'chore-planner');
      nested = insertProject(ctx.db, 'sample-notes/trip-assistant');
      insertProject(ctx.db, 'sample-notes');
    });
    const projectOf = async (over: Record<string, unknown>) => {
      const res = await open(over);
      expect(res.statusCode).toBe(201);
      return ctx.broker.get(res.json().promptId)!.projectId;
    };

    it('maps a host folder through HOST_WORKSPACE_DIR, including worktrees and nested projects', async () => {
      expect(await projectOf({ cwd: `${HOST_ROOT}\\chore-planner` })).toBe(meal);
      expect(await projectOf({ cwd: `C:/Users/example/workspace/chore-planner/.claude/worktrees/fix-1` })).toBe(meal);
      expect(await projectOf({ cwd: `${HOST_ROOT}\\sample-notes\\trip-assistant\\src` })).toBe(nested);
      expect(await projectOf({ cwd: 'D:\\elsewhere' })).toBeNull();
      expect(await projectOf({ cwd: null })).toBeNull();
    });

    it('maps a container folder through devcontainer.local_folder and its bind mount', async () => {
      containers.abc123def456 = container({
        labels: { 'devcontainer.local_folder': `${HOST_ROOT}\\chore-planner` },
        mounts: [{ type: 'bind', source: `${HOST_ROOT}\\chore-planner`, destination: '/workspaces/chore-planner', name: null, rw: true }],
      });
      expect(await projectOf({ location: 'container', hostname: 'abc123def456', cwd: '/workspaces/chore-planner/web' })).toBe(meal);
      const res = await open({ location: 'container', hostname: 'abc123def456', cwd: '/tmp' });
      const prompt = ctx.broker.get(res.json().promptId)!;
      expect(prompt.projectId).toBe(meal);
      expect(prompt.outside).toMatchObject({ location: 'container', container: 'chore-planner_devcontainer-app-1', cwd: '/tmp', sessionId: 's-1' });
    });

    it('follows a workspace-wide mount to the nested project', async () => {
      containers.wide = container({
        name: 'convos',
        labels: { 'devcontainer.local_folder': `${HOST_ROOT}\\sample-notes` },
        mounts: [{ type: 'bind', source: HOST_ROOT, destination: '/workspace', name: null, rw: true }],
      });
      expect(await projectOf({ location: 'container', hostname: 'wide', cwd: '/workspace/sample-notes/trip-assistant' })).toBe(nested);
    });

    it('maps an ACC container through its project label', async () => {
      containers.accbox = container({ name: 'acc-dev-chore-planner', labels: { 'acc.project-id': String(meal) } });
      expect(await projectOf({ location: 'container', hostname: 'accbox', cwd: '/workspaces/x' })).toBe(meal);
    });

    it('still shows the prompt when the container is unknown or the hostname is odd', async () => {
      expect(await projectOf({ location: 'container', hostname: 'nobody', cwd: '/w' })).toBeNull();
      expect(await projectOf({ location: 'container', hostname: '--format', cwd: '/w' })).toBeNull();
    });
  });

  describe('prompts, answers, and alerts', () => {
    const alertOf = (promptId: number) => ctx.db.prepare('SELECT * FROM alerts WHERE prompt_id = ?').get(promptId) as { status: string; meta_json: string; title: string; body: string };
    const wait = (id: number, headers: Record<string, string> = { 'x-acc-hook-secret': secret() }) =>
      app.inject({ method: 'POST', url: `/api/hook/v1/prompts/${id}/wait`, headers, payload: {} });
    const answer = (id: number, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/prompts/${id}/answer`, payload });
    const release = (id: number, reason: string) =>
      app.inject({ method: 'POST', url: `/api/hook/v1/prompts/${id}/release`, headers: { 'x-acc-hook-secret': secret() }, payload: { reason } });

    it('raises a "started in VS Code" alert with the whole question (spec 6.7, item 9)', async () => {
      const events: string[] = [];
      ctx.bus.subscribe((e) => {
        if (e.type === 'prompt.created') events.push(JSON.stringify(e.data));
      });
      const questions = [
        { question: 'Which database?', header: 'DB', options: [{ label: 'SQLite', description: '' }, { label: 'Postgres', description: '' }], multiSelect: false },
        { question: 'Which port?', header: 'Port', options: [{ label: '4317', description: '' }], multiSelect: false },
      ];
      const res = await open({ toolName: 'AskUserQuestion', toolInput: { questions } });
      const { promptId } = res.json();
      expect(JSON.parse(events[0]!)).toMatchObject({ promptId, source: 'outside', kind: 'question', conversationId: null });
      const alert = alertOf(promptId);
      expect(alert.status).toBe('open');
      expect(JSON.parse(alert.meta_json)).toMatchObject({ source: 'outside' });
      const listed = (await app.inject({ method: 'GET', url: '/api/prompts' })).json().prompts;
      expect(listed[0]).toMatchObject({ id: promptId, source: 'outside', kind: 'question', input: { questions } });
    });

    it('returns Dave\'s allow through the long-poll and closes the alert (spec 6.7, item 10)', async () => {
      const { promptId } = (await open()).json();
      expect((await wait(promptId)).json()).toEqual({ status: 'open' });
      const pending = wait(promptId);
      await new Promise((r) => setTimeout(r, 50));
      expect((await answer(promptId, { decision: 'allow_once' })).json().prompt.status).toBe('allowed');
      expect((await pending).json()).toEqual({ status: 'answered', decision: { behavior: 'allow' } });
      // A hook that reconnects later still gets the same answer.
      expect((await wait(promptId)).json()).toEqual({ status: 'answered', decision: { behavior: 'allow' } });
      expect(alertOf(promptId).status).toBe('resolved');
    });

    it('returns deny with the reason and question answers in updatedInput', async () => {
      const d = (await open()).json().promptId;
      expect((await answer(d, { decision: 'deny', message: 'Use the test script.' })).statusCode).toBe(200);
      expect((await wait(d)).json()).toEqual({ status: 'answered', decision: { behavior: 'deny', message: 'Use the test script.' } });

      const questions = [{ question: 'Color?', header: 'C', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: true }];
      const q = (await open({ toolName: 'AskUserQuestion', toolInput: { questions } })).json().promptId;
      await answer(q, { decision: 'answer', answers: { 'Color?': ['Red', 'Blue'] } });
      expect((await wait(q)).json()).toEqual({
        status: 'answered',
        decision: { behavior: 'allow', updatedInput: { questions, answers: { 'Color?': 'Red, Blue' } } },
      });
    });

    it('makes "allow always" a session rule and stores no ACC project rule', async () => {
      const meal = insertProject(ctx.db, 'chore-planner');
      const id = (await open()).json().promptId;
      expect(ctx.broker.get(id)!.projectId).toBe(meal);
      await answer(id, { decision: 'allow_always' });
      expect((await wait(id)).json().decision).toEqual({
        behavior: 'allow',
        updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'session' }],
      });
      expect(ctx.broker.permissionRules(meal)).toEqual({ allow: [], deny: [] });
    });

    it('closes the prompt and its alert when Dave answered in VS Code (spec 6.7, item 11.2)', async () => {
      const id = (await open()).json().promptId;
      const pending = wait(id);
      expect((await release(id, 'closed_elsewhere')).statusCode).toBe(200);
      expect((await pending).json()).toEqual({ status: 'closed', promptStatus: 'closed_elsewhere' });
      expect(ctx.broker.get(id)!.status).toBe('closed_elsewhere');
      expect(alertOf(id).status).toBe('resolved');
      expect((await answer(id, { decision: 'allow_once' })).statusCode).toBe(409);
    });

    it('labels the alert "answer in VS Code" at the time limit (spec 6.7, item 11.3)', async () => {
      const updates: unknown[] = [];
      ctx.bus.subscribe((e) => {
        if (e.type === 'prompt.updated') updates.push(e.data);
      });
      const id = (await open()).json().promptId;
      await release(id, 'time_limit');
      expect(updates).toEqual([{ promptId: id, answerInVscode: true }]);
      expect(ctx.broker.get(id)!.status).toBe('answer_in_vscode');
      const alert = alertOf(id);
      expect(alert.status).toBe('open');
      expect(JSON.parse(alert.meta_json)).toMatchObject({ source: 'outside', answerInVscode: true });
      expect((await release(9999, 'time_limit')).statusCode).toBe(404);
    });

    it('labels prompts whose hook stopped calling, after a grace period', async () => {
      const id = (await open()).json().promptId;
      now += 30_000;
      expect(ctx.hook.sweep()).toEqual([]);
      now += 31_000;
      expect(ctx.hook.sweep()).toEqual([id]);
      expect(ctx.broker.get(id)!.status).toBe('answer_in_vscode');
      expect(JSON.parse(alertOf(id).meta_json)).toMatchObject({ answerInVscode: true });
    });

    it('does not label a prompt while its hook waits', async () => {
      const id = (await open()).json().promptId;
      const pending = wait(id);
      await new Promise((r) => setTimeout(r, 20));
      now += 120_000;
      expect(ctx.hook.sweep()).toEqual([]);
      await pending;
    });

    it('leaves outside prompts open across a restart, unlike ACC prompts', async () => {
      const id = (await open()).json().promptId;
      expect(ctx.broker.cancelStale()).toBe(0);
      expect(ctx.broker.get(id)!.status).toBe('open');
    });
  });

  describe('dev container install (spec 6.7, item 14.1)', () => {
    const preview = (action: string, extra: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: '/api/hook/install/container/preview', payload: { action, ...extra } });
    const apply = (action: string, token: string, extra: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: '/api/hook/install/container/apply', payload: { action, token, ...extra } });
    const settingsFile = () => path.join(configDir, 'settings.json');
    const existing = {
      model: 'opus',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 guard.py' }] }],
        PermissionRequest: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'python3 control-center.py', timeout: 259200 }] }],
      },
    };

    it('previews a diff, writes nothing until confirmed, then merges without disturbing other hooks', async () => {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(settingsFile(), JSON.stringify(existing, null, 2) + '\n');
      const before = readFileSync(settingsFile(), 'utf8');

      const res = await preview('install');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.url).toBe('http://host.docker.internal:4318');
      expect(body.notes.join(' ')).toContain('development instance');
      const byName = Object.fromEntries(body.changes.map((c: { path: string }) => [path.basename(c.path), c]));
      expect(byName['settings.json'].action).toBe('update');
      expect(byName['settings.json'].diff).toContain('+            "timeout": 259200');
      expect(byName['settings.json'].diff).toContain('acc-hook/permission-hook.cjs');
      expect(byName['permission-hook.cjs'].action).toBe('create');
      expect(byName['permission-hook.json'].action).toBe('create');
      expect(byName['permission-hook.json'].diff).not.toContain(secret());
      expect(byName['permission-hook.json'].diff).toContain('hidden');
      expect(readFileSync(settingsFile(), 'utf8')).toBe(before);
      expect(existsSync(path.join(configDir, 'acc-hook'))).toBe(false);

      expect((await apply('install', 'f'.repeat(64))).statusCode).toBe(409);
      expect((await apply('install', body.token)).statusCode).toBe(200);
      const after = JSON.parse(readFileSync(settingsFile(), 'utf8'));
      expect(after.model).toBe('opus');
      expect(after.hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
      expect(after.hooks.PermissionRequest).toEqual([
        existing.hooks.PermissionRequest[0],
        { matcher: '*', hooks: [{ type: 'command', command: containerCommand(), timeout: 259200 }] },
      ]);
      expect(JSON.stringify(after)).not.toContain('onFailure');
      const cfgFile = path.join(configDir, 'acc-hook', 'permission-hook.json');
      expect(JSON.parse(readFileSync(cfgFile, 'utf8'))).toEqual({ url: 'http://host.docker.internal:4318', secret: secret(), location: 'container', instance: 'dev' });
      expect(statSync(cfgFile).mode & 0o777).toBe(0o600);

      const status = (await app.inject({ method: 'GET', url: '/api/hook/status' })).json();
      expect(status.container).toMatchObject({ settingsEntry: 'current', hookFile: 'current', configFile: { thisInstance: true } });

      // A second install changes nothing.
      const again = (await preview('install')).json();
      expect(again.changes.every((c: { action: string }) => c.action === 'unchanged')).toBe(true);
    });

    it('refuses to apply when a file changed after the preview', async () => {
      const { token } = (await preview('install')).json();
      mkdirSync(configDir, { recursive: true });
      writeFileSync(settingsFile(), '{"theme": "dark"}\n');
      expect((await apply('install', token)).statusCode).toBe(409);
      expect(readFileSync(settingsFile(), 'utf8')).toBe('{"theme": "dark"}\n');
    });

    it('points the hook at another URL only when asked, and checks its form', async () => {
      expect((await preview('install', { url: 'http://acc-dev:4318' })).json().url).toBe('http://acc-dev:4318');
      expect((await preview('install', { url: 'file:///etc/passwd' })).statusCode).toBe(400);
    });

    it('refuses a settings file that is not valid JSON', async () => {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(settingsFile(), '{ "hooks": ');
      const res = await preview('install');
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('not valid JSON');
    });

    it('previews and applies an uninstall that removes only ACC\'s entry and files', async () => {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(settingsFile(), JSON.stringify(existing, null, 2) + '\n');
      await apply('install', (await preview('install')).json().token);
      const un = (await preview('uninstall')).json();
      const actions = Object.fromEntries(un.changes.map((c: { path: string; action: string }) => [path.basename(c.path), c.action]));
      expect(actions).toEqual({ 'settings.json': 'update', 'permission-hook.cjs': 'delete', 'permission-hook.json': 'delete' });
      expect((await apply('uninstall', un.token)).statusCode).toBe(200);
      expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual(existing);
      expect(existsSync(path.join(configDir, 'acc-hook'))).toBe(false);
    });

    it('has no install target in tests unless one is passed', async () => {
      const other = makeFixture();
      const ctx2 = createContext(other.config, { describer: new FakeDescriber() });
      const app2 = await buildApp(ctx2);
      try {
        const res = await app2.inject({ method: 'POST', url: '/api/hook/install/container/preview', payload: { action: 'install' } });
        expect(res.statusCode).toBe(503);
        expect((await app2.inject({ method: 'GET', url: '/api/hook/status' })).json().container).toEqual({ available: false, lastPing: null, lastRequest: null });
      } finally {
        await app2.close();
        await ctx2.close();
        other.cleanup();
      }
    });
  });

  describe('settings merge helpers', () => {
    it('replaces an older ACC entry instead of adding a second one', () => {
      const old = JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'node /old/acc-hook/permission-hook.cjs' }] }] } });
      const merged = JSON.parse(mergeSettings(old, containerCommand()));
      expect(merged.hooks.PermissionRequest).toHaveLength(1);
      expect(merged.hooks.PermissionRequest[0].hooks[0].command).toBe(containerCommand());
      expect(removeFromSettings('{"a":1}\n')).toBe('{"a":1}\n');
      expect(removeFromSettings(mergeSettings(null, containerCommand()))).toBe('{}\n');
    });
  });

  describe('host install (spec 6.7, item 14.2)', () => {
    it('shows the exact change with Windows and macOS paths', async () => {
      const res = (await app.inject({ method: 'GET', url: '/api/hook/install/host' })).json();
      expect(res.url).toBe('http://127.0.0.1:4318');
      expect(res.windows.settingsPath).toBe('C:\\Users\\<your account>\\.claude\\settings.json');
      expect(res.windows.command).toBe('node "C:/Users/<your account>/.claude/acc-hook/permission-hook.cjs"');
      expect(res.windows.checkCommand).toBe('node "C:/Users/<your account>/.claude/acc-hook/permission-hook.cjs" --check');
      expect(res.mac.settingsPath).toBe('/Users/<your account>/.claude/settings.json');
      expect(JSON.parse(res.settingsFragment.windows)).toEqual({
        hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: res.windows.command, timeout: 259200 }] }] },
      });
      expect(JSON.parse(res.configText)).toEqual({ url: 'http://127.0.0.1:4318', secret: secret(), location: 'host', instance: 'dev' });
      expect(res.readable).toBeNull();
      const file = await app.inject({ method: 'GET', url: '/api/hook/install/host/files/permission-hook.cjs' });
      expect(file.headers['content-disposition']).toContain('permission-hook.cjs');
      expect(file.body).toContain('PermissionRequest');
      expect((await app.inject({ method: 'GET', url: '/api/hook/install/host/files/other.txt' })).statusCode).toBe(404);
    });

    it('falls back to a marked placeholder for Windows when HOST_USERPROFILE is unset, and honors it when set (spec 7.3)', () => {
      const config = { url: 'http://127.0.0.1:4318', secret: 's', location: 'host' as const, instance: 'dev' };
      const noProfile = hostInstructions({ hostUserProfile: null, hookSource: 'src', config });
      expect(noProfile.windows.settingsPath).toBe('C:\\Users\\<your account>\\.claude\\settings.json');
      expect(noProfile.windows.command).toBe('node "C:/Users/<your account>/.claude/acc-hook/permission-hook.cjs"');

      // A real Windows HOST_USERPROFILE, such as Dave's, replaces the placeholder entirely.
      const withProfile = hostInstructions({ hostUserProfile: 'C:\\Users\\realaccount', hookSource: 'src', config });
      expect(withProfile.windows.settingsPath).toBe('C:\\Users\\realaccount\\.claude\\settings.json');
      expect(withProfile.windows.command).toBe('node "C:/Users/realaccount/.claude/acc-hook/permission-hook.cjs"');
    });

    it('checks the host by a test request from the host hook', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/hook/install/host/check' })).json().lastPing).toBeNull();
      const ping = await app.inject({
        method: 'POST',
        url: '/api/hook/v1/ping',
        headers: { 'x-acc-hook-secret': secret() },
        payload: { location: 'host', hookVersion: 1, platform: 'win32', node: 'v22.24.0' },
      });
      expect(ping.json()).toEqual({ ok: true, instance: 'dev' });
      const check = (await app.inject({ method: 'POST', url: '/api/hook/install/host/check' })).json();
      expect(check.lastPing).toMatchObject({ hookVersion: 1, platform: 'win32', at: '2026-12-23T12:00:00.000Z' });
    });

    it('reads the host settings file when a read-only mount exists', async () => {
      const hostSettings = path.join(f.root, 'host-settings.json');
      writeFileSync(hostSettings, '{"theme":"dark"}\n');
      const other = makeFixture();
      const ctx2 = createContext({ ...other.config, hostUserProfile: 'C:\\Users\\example' }, { describer: new FakeDescriber(), hook: { hostSettingsPath: hostSettings } });
      try {
        const before = ctx2.hook.hostInstructions().readable!;
        expect(before).toMatchObject({ platform: 'windows', installed: false });
        expect(before.diff).toContain('+  "hooks": {');
        writeFileSync(hostSettings, mergeSettings('{"theme":"dark"}', 'node "C:/Users/example/.claude/acc-hook/permission-hook.cjs"'));
        expect(ctx2.hook.hostCheck().settings).toMatchObject({ installed: true });
      } finally {
        await ctx2.close();
        other.cleanup();
      }
    });
  });
});

describe('hook round trip against a real server', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let port: number;
  let dir: string;

  beforeEach(async () => {
    f = makeFixture();
    ctx = createContext(f.config, { describer: new FakeDescriber(), hook: { holdMs: 500 } });
    app = await buildApp(ctx);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as AddressInfo).port;
    dir = mkdtempSync(path.join(os.tmpdir(), 'acc-hook-rt-'));
    placeHook({ url: `http://127.0.0.1:${port}`, secret: ctx.hook.secret(), tickMs: 50 }, dir);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
    f.cleanup();
  });

  const openPrompt = () => ctx.broker.list({ status: 'open' }).find((p) => p.source === 'outside');

  it('carries Dave\'s answer from the browser API to the hook\'s output', async () => {
    const meal = insertProject(ctx.db, 'chore-planner');
    const run = runHook(dir, JSON.stringify(permissionInput({ cwd: `${HOST_ROOT}\\chore-planner\\web` })));
    await until(() => openPrompt() !== undefined);
    const prompt = openPrompt()!;
    expect(prompt).toMatchObject({ projectId: meal, toolName: 'Bash', input: { command: 'touch allowed.txt' } });
    // Let at least one long-poll return "open" first.
    await new Promise((r) => setTimeout(r, 700));
    const res = await fetch(`http://127.0.0.1:${port}/api/prompts/${prompt.id}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'deny', message: 'Not now.' }),
    });
    expect(res.status).toBe(200);
    const out = await run.done;
    expect(out.code).toBe(0);
    expect(out.stdout).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Not now."}}}\n');
  });

  it('does not let a dot path on a hook route reach other routes over real HTTP', async () => {
    const http = await import('node:http');
    for (const p of ['/api/hook/v1/../../api/prompts', '/api/hook/v1/%2e%2e/%2e%2e/api/prompts']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: p, method: 'GET', headers: { host: 'host.docker.internal:4317', 'x-acc-hook-secret': ctx.hook.secret() } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect([403, 404], p).toContain(status);
    }
  });

  it('leaves the dialog alone when the app stops while the hook waits (Phase 2 acceptance)', async () => {
    placeHook({ url: `http://127.0.0.1:${port}`, secret: ctx.hook.secret(), tickMs: 50, retryMs: 100, reconnectSeconds: 1 }, dir);
    const run = runHook(dir, JSON.stringify(permissionInput()));
    await until(() => openPrompt() !== undefined);
    await app.close();
    const out = await run.done;
    expect(out).toMatchObject({ code: 0, stdout: '', stderr: '' });
    // The prompt stays open in the database. The next start's sweep labels it.
    expect(openPrompt()).toBeDefined();
  });
});
