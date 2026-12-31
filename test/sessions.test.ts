import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { Prompt } from '../src/shared/sessions.js';
import { DEFAULT_RESUME_TEXT } from '../src/server/sessions/manager.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import type { RuntimeHandle as M2RuntimeHandle } from '../src/shared/runtime.js';
import type { RepoState } from '../src/server/sessions/repo-state.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { fakeSdk, msg, until, type FakeQuery, type FakeSdk } from './helpers/fake-sdk.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';
import { useAccount, WORK } from './helpers/accounts.js';
import { AccountsStore } from '../src/server/accounts/store.js';

const HANDLE: RuntimeHandle = { container: 'acc-test-alpha', remoteUser: 'vscode', workdir: '/workspaces/alpha', arch: 'x64', libc: 'glibc' };
const TOKEN = 'gho_FAKE_TOKEN_never_store_me';

describe('session manager', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let sdk: FakeSdk;
  let events: ServerEvent[];
  let repo: RepoState;
  let runtime: StaticRuntimeProvider;
  let alphaId: number;
  let repairs: string[];

  const open = async () => {
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime,
        query: sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => repo,
        ghToken: async () => ({ token: TOKEN }),
        worktreeRepair: async (_h, dir) => {
          repairs.push(dir);
        },
      },
    });
    app = await buildApp(ctx);
    ctx.bus.subscribe((e) => events.push(e));
  };

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    sdk = fakeSdk();
    events = [];
    repairs = [];
    repo = { currentBranch: 'issue-1', upstream: 'origin/issue-1', defaultBranch: 'main', salesforceDefaultTarget: null };
    runtime = new StaticRuntimeProvider(HANDLE);
    await open();
    await addProjects(ctx, STANDARD_PROJECTS);
    alphaId = ctx.store.getByRelPath('alpha')!.id;
  });

  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const start = async (text = 'hello'): Promise<{ id: number; q: FakeQuery }> => {
    const c = ctx.sessions.create({ projectId: alphaId });
    ctx.sessions.send(c.id, text);
    const q = await sdk.next();
    await ctx.sessions.settled(c.id);
    return { id: c.id, q };
  };

  const state = (id: number) => ctx.sessions.get(id)!.state;
  const ofType = (type: string) => events.filter((e) => e.type === type);

  it('streams queued messages into one query', async () => {
    const { id, q } = await start('first');
    expect(await q.nextUser()).toBe('first');
    ctx.sessions.send(id, 'second while running');
    expect(await q.nextUser()).toBe('second while running');
    expect(sdk.queries).toHaveLength(1);
    expect(runtime.activity).toContain(alphaId);
  });

  it('passes the spec options, environment, and model rules', async () => {
    ctx.broker.addPermissionRule(alphaId, 'allow', 'Bash(npm test:*)', 'dave');
    ctx.db.prepare("INSERT INTO project_rules (project_id, text, created_at, updated_at) VALUES (?, 'Use pnpm, not npm.', 'now', 'now')").run(alphaId);
    const { q } = await start();
    const o = q.options;
    expect(o.permissionMode).toBe('auto');
    expect(o.settingSources).toEqual(['user', 'project', 'local']);
    expect(o.settingsDelivery).toBe('initialize');
    expect(o.cwd).toBe('/workspaces/alpha');
    expect(o.model).toBe('claude-opus-5-6');
    expect(o.resume).toBeUndefined();
    expect(o.allowedTools).toEqual(['Bash(npm test:*)']);
    expect(o.disallowedTools).toContain('Bash(gh pr merge:*)');
    expect(o.disallowedTools).toContain('Bash(git push origin main:*)');
    expect(typeof o.spawnClaudeCodeProcess).toBe('function');
    const sp = o.systemPrompt as { type: string; preset: string; append: string };
    expect(sp.type).toBe('preset');
    expect(sp.preset).toBe('claude_code');
    expect(sp.append).toContain('Haiku helpers for searching and reading');
    expect(sp.append).toContain('1. Use pnpm, not npm.');
    expect(o.env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project',
      CLOUD_ML_REGION: 'global',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5-6',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-6',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
      ACC_MANAGED: '1',
      GH_TOKEN: TOKEN,
      GIT_AUTHOR_NAME: 'Jane Example',
      GIT_AUTHOR_EMAIL: 'jane@example.invalid',
      GIT_COMMITTER_EMAIL: 'jane@example.invalid',
    });
    expect(o.env!.PATH).toBeUndefined();
    expect(o.env!.HOME).toBeUndefined();
  });

  describe('permission mode (spec section 6.7, item 16)', () => {
    const mode = (id: number) => ctx.sessions.get(id)!.permissionMode;
    const notes = (id: number) => ctx.sessions.messages(id).filter((m) => m.type === 'acc_note').map((m) => (m.content as { text: string }).text);
    const status = (permissionMode: string) => msg.system('status', { status: null, permissionMode });
    const put = (id: number, permissionMode: string) =>
      app.inject({ method: 'PUT', url: `/api/conversations/${id}/permission-mode`, payload: { permissionMode } });

    it('starts a conversation in the mode of the request, and refuses a mode that ACC does not offer', async () => {
      const url = `/api/projects/${alphaId}/conversations`;
      const res = await app.inject({ method: 'POST', url, payload: { message: 'hi', permissionMode: 'plan' } });
      expect(res.statusCode).toBe(201);
      expect((res.json() as { conversation: { permissionMode: string } }).conversation.permissionMode).toBe('plan');
      expect((await sdk.next()).options.permissionMode).toBe('plan');
      for (const bad of ['bypassPermissions', 'dontAsk', 'manual']) {
        expect((await app.inject({ method: 'POST', url, payload: { permissionMode: bad } })).statusCode).toBe(400);
      }
    });

    it('changes a running conversation at once, and keeps the mode when it resumes', async () => {
      const { id, q } = await start();
      expect((await put(id, 'default')).json()).toMatchObject({ conversation: { permissionMode: 'default' }, notice: null });
      expect(q.modes).toEqual(['default']);
      expect(ofType('conversation.mode').at(-1)!.data).toEqual({ conversationId: id, permissionMode: 'default', permissionModes: ['acceptEdits', 'plan', 'default', 'auto'] });
      expect((await put(id, 'bypassPermissions')).statusCode).toBe(400);
      expect((await put(9999, 'plan')).statusCode).toBe(404);

      q.emit(msg.init('sess-1'));
      q.emit(msg.result());
      await until(() => state(id) === 'idle');
      q.finish();
      await until(() => !ctx.sessions.isLive(id));
      ctx.sessions.send(id, 'again');
      expect((await sdk.next()).options.permissionMode).toBe('default');
    });

    it('starts in Auto, or in Accept edits without a note when the model has no auto mode', async () => {
      expect(mode(ctx.sessions.create({ projectId: alphaId }).id)).toBe('auto');
      expect(mode(ctx.sessions.create({ projectId: alphaId, model: 'haiku' }).id)).toBe('acceptEdits');
      ctx.projectSettings.setLeadModel(alphaId, 'haiku');
      const pinned = ctx.sessions.create({ projectId: alphaId });
      ctx.sessions.send(pinned.id, 'go');
      expect((await sdk.next()).options.permissionMode).toBe('acceptEdits');
      expect(notes(pinned.id).join()).not.toContain('Auto mode is not available');
    });

    it.each([
      { model: 'opus', after: 'auto' },
      { model: 'haiku', after: 'acceptEdits' },
    ])('goes to $after once Dave approves the plan of a conversation that started in Plan on $model', async ({ model, after }) => {
      const c = ctx.sessions.create({ projectId: alphaId, model, permissionMode: 'plan' });
      ctx.sessions.send(c.id, 'go');
      const q = await sdk.next();
      const asked = q.canUseTool('ExitPlanMode', { plan: '1. Do it.' });
      await until(() => ctx.broker.openCount(c.id) === 1);
      const prompt = ctx.broker.list({ conversationId: c.id })[0]!;
      await app.inject({ method: 'POST', url: `/api/prompts/${prompt.id}/answer`, payload: { decision: 'allow_once' } });
      expect(await asked).toMatchObject({ updatedPermissions: [{ type: 'setMode', mode: after, destination: 'session' }] });
    });

    it('stores the mode of a conversation without a process', async () => {
      const c = ctx.sessions.create({ projectId: alphaId });
      await put(c.id, 'default');
      ctx.sessions.send(c.id, 'go');
      expect((await sdk.next()).options.permissionMode).toBe('default');
    });

    it('uses Accept edits and says why when the model has no auto mode', async () => {
      const { id, q } = await start();
      await put(id, 'default');
      q.refusedModes.add('auto');
      const r = (await put(id, 'auto')).json() as { conversation: { permissionMode: string }; notice: string };
      expect(r.conversation.permissionMode).toBe('acceptEdits');
      expect(r.notice).toContain('Auto mode is not available');
      expect(q.modes).toEqual(['default', 'auto', 'acceptEdits']);
    });

    it('keeps the old mode when Claude Code refuses another mode', async () => {
      const { id, q } = await start();
      q.refusedModes.add('plan');
      expect((await put(id, 'plan')).statusCode).toBe(409);
      expect(mode(id)).toBe('auto');
    });

    it('falls back with a note when a process starts without the auto mode that ACC asked for', async () => {
      // ACC does not know this model, so it asks for auto and learns from the answer.
      const c = ctx.sessions.create({ projectId: alphaId, model: 'new-model', permissionMode: 'auto' });
      ctx.sessions.send(c.id, 'go');
      const q = await sdk.next();
      expect(q.options.permissionMode).toBe('auto');
      q.emit({ ...msg.init('sess-1', 'new-model'), permissionMode: 'default' });
      await until(() => mode(c.id) === 'acceptEdits');
      expect(q.modes).toEqual(['acceptEdits']);
      expect(notes(c.id).join()).toContain('Auto mode is not available for new-model');
      expect(ctx.sessions.get(c.id)!.permissionModes).toEqual(['acceptEdits', 'plan', 'default']);
    });

    it('offers auto only when the model has it, before and after the start', async () => {
      const offered = async () =>
        ((await app.inject({ url: `/api/projects/${alphaId}/permission-modes` })).json() as { permissionModes: string[] }).permissionModes;
      const without = ['acceptEdits', 'plan', 'default'];
      expect(await offered()).toContain('auto');
      const early = ctx.sessions.create({ projectId: alphaId, permissionMode: 'auto' });
      ctx.projectSettings.setLeadModel(alphaId, 'haiku');
      expect(await offered()).toEqual(without);

      // Auto was chosen before the pin changed, so the start uses Accept edits.
      expect(ctx.sessions.get(early.id)).toMatchObject({ permissionMode: 'acceptEdits', permissionModes: without });
      ctx.sessions.send(early.id, 'go');
      expect((await sdk.next()).options.permissionMode).toBe('acceptEdits');
      expect(notes(early.id).join()).toContain('Auto mode is not available for claude-haiku-4-5');

      // A conversation's own model wins over the pin.
      expect(ctx.sessions.get(ctx.sessions.create({ projectId: alphaId, model: 'opus' }).id)!.permissionModes).toContain('auto');
      expect((await app.inject({ url: '/api/projects/9999/permission-modes' })).statusCode).toBe(404);
    });

    it('returns to the mode from before the plan once Dave approves it', async () => {
      const { id, q } = await start();
      await put(id, 'auto');
      await put(id, 'plan');
      const asked = q.canUseTool('ExitPlanMode', { plan: '1. Do it.' });
      await until(() => ctx.broker.openCount(id) === 1);
      const prompt = ctx.broker.list({ conversationId: id })[0]!;
      // A stored rule would approve every later plan.
      expect((await app.inject({ method: 'POST', url: `/api/prompts/${prompt.id}/answer`, payload: { decision: 'allow_always' } })).statusCode).toBe(400);
      await app.inject({ method: 'POST', url: `/api/prompts/${prompt.id}/answer`, payload: { decision: 'allow_once' } });
      expect(await asked).toMatchObject({ behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'auto', destination: 'session' }] });
      q.emit(status('default'));
      await until(() => mode(id) === 'auto');
      expect(q.modes).toEqual(['auto', 'plan', 'auto']);
    });

    it('stays in plan mode when Dave denies the plan', async () => {
      const { id, q } = await start();
      await put(id, 'plan');
      const asked = q.canUseTool('ExitPlanMode', { plan: '1. Do it.' });
      await until(() => ctx.broker.openCount(id) === 1);
      const prompt = ctx.broker.list({ conversationId: id })[0]!;
      await app.inject({ method: 'POST', url: `/api/prompts/${prompt.id}/answer`, payload: { decision: 'deny', message: 'Smaller steps.' } });
      expect(await asked).toEqual({ behavior: 'deny', message: 'Smaller steps.' });
      expect(mode(id)).toBe('plan');
    });

    it('never leaves plan mode on its own when a process starts in another mode', async () => {
      const c = ctx.sessions.create({ projectId: alphaId, permissionMode: 'plan' });
      ctx.sessions.send(c.id, 'go');
      const q = await sdk.next();
      q.emit({ ...msg.init('sess-1'), permissionMode: 'default' });
      await until(() => q.modes.length > 0);
      expect(q.modes).toEqual(['plan']);
      expect(mode(c.id)).toBe('plan');
    });

    it('follows the agent into plan mode, and refuses a mode that ACC does not offer', async () => {
      const { id, q } = await start();
      q.emit(status('plan'));
      await until(() => mode(id) === 'plan');
      q.emit(status('bypassPermissions'));
      await until(() => q.modes.length > 0);
      expect(q.modes).toEqual(['plan']);
      expect(mode(id)).toBe('plan');
    });

    it('blocks a merge in every mode', async () => {
      const { id, q } = await start();
      for (const m of ['auto', 'default', 'plan', 'acceptEdits']) {
        await put(id, m);
        expect(await q.preToolUse('gh pr merge 1')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
      }
    });
  });

  it('forces a provider choice through Options.settings.env too, so the project\u2019s own settings.json can\u2019t silently override it (spec section 6.14, item 3)', async () => {
    ctx.projectSettings.setProvider(alphaId, { kind: 'default' });
    const { q } = await start();
    expect(q.options.settings).toEqual({ env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'global' } });
    expect(q.options.env).toMatchObject({ ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project' });
  });

  it('merges a custom Vertex provider over the default\u2019s env for a field it leaves out, and forces both through settings', async () => {
    ctx.projectSettings.setProvider(alphaId, { kind: 'vertex', region: 'us-east5' });
    const { q } = await start();
    expect(q.options.settings).toEqual({ env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'us-east5' } });
  });

  it('sends no Options.settings and no own provider env for an "own setup" project, trusting the project\u2019s own files', async () => {
    const { q } = await start();
    expect(q.options.settings).toBeUndefined();
  });

  it('lets a repo dev container\u2019s own provider and model win, passing no --model of its own', async () => {
    runtime = new StaticRuntimeProvider({ ...HANDLE, kind: 'devcontainer', inheritedEnv: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-project', ANTHROPIC_MODEL: 'claude-own-model' } });
    await app.close();
    await ctx.close();
    await open();
    const { q } = await start();
    expect(q.options.model).toBe('claude-own-model');
    expect(q.options.settings).toBeUndefined();
    expect(q.options.env!.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
  });

  it('falls back to the default provider, with a real --model, when a repo dev container names no provider', async () => {
    runtime = new StaticRuntimeProvider({ ...HANDLE, kind: 'devcontainer' });
    await app.close();
    await ctx.close();
    await open();
    const { q } = await start();
    expect(q.options.model).toBe('claude-opus-5-6');
    expect(q.options.env!.CLAUDE_CODE_USE_VERTEX).toBe('1');
  });

  it('takes no token and no commit identity from an account that no longer fits the remote, and says why', async () => {
    useAccount(ctx, alphaId, WORK);
    ctx.db.prepare('UPDATE projects SET git_remote = ? WHERE id = ?').run('https://bitbucket.org/team-ws/a.git', alphaId);
    const { id, q } = await start();
    expect(q.options.env).not.toHaveProperty('GH_TOKEN');
    expect(JSON.stringify(q.options.env)).not.toContain(WORK.commitEmail);
    expect(JSON.stringify(ctx.sessions.messages(id))).toContain('needs a Bitbucket account');
  });

  it('omits the commit identity and notes why while the account has no commit name and email', async () => {
    new AccountsStore(ctx.db).update('personal', { commitName: null, commitEmail: null });
    const { id, q } = await start();
    expect(q.options.env!.GIT_AUTHOR_NAME).toBeUndefined();
    expect(q.options.env!.GIT_AUTHOR_EMAIL).toBeUndefined();
    expect(q.options.env!.GIT_COMMITTER_NAME).toBeUndefined();
    expect(q.options.env!.GIT_COMMITTER_EMAIL).toBeUndefined();
    const notes = ctx.sessions.messages(id).filter((m) => m.origin === 'acc' && m.type === 'acc_note');
    expect(JSON.stringify(notes)).toContain('commit name');
  });

  const insertTask = (relative = 0) =>
    Number(
      ctx.db
        .prepare(
          `INSERT INTO tasks (project_id, title, done_criteria, branch, base_branch, work_mode, worktree_rel_path, worktree_relative, model_pin, created_at, updated_at)
           VALUES (?, 'Fix it', 'All tests pass and the README explains the flag.', 'issue-1', 'develop', 'worktree', '.claude/worktrees/issue-1', ?, 'haiku', 'now', 'now')`,
        )
        .run(alphaId, relative).lastInsertRowid,
    );

  it('uses the task worktree, its pin, and its done criteria', async () => {
    const taskId = insertTask();
    const c = ctx.sessions.create({ projectId: alphaId, taskId });
    ctx.sessions.send(c.id, 'go');
    const q = await sdk.next();
    expect(q.options.cwd).toBe('/workspaces/alpha/.claude/worktrees/issue-1');
    // An absolute-path worktree gets git worktree repair first (spec 6.13, item 8c).
    expect(repairs).toEqual(['/workspaces/alpha/.claude/worktrees/issue-1']);
    expect(q.options.model).toBe('claude-haiku-4-5');
    expect((q.options.systemPrompt as { append: string }).append).toContain('All tests pass and the README explains the flag.');
    expect(q.options.disallowedTools).toContain('Bash(git push origin develop:*)');
  });

  it('lets the task pin win over the project lead model (milestone M23)', async () => {
    ctx.db.prepare('UPDATE projects SET model_pin = ? WHERE id = ?').run('sonnet', alphaId);
    const taskId = insertTask();
    const c = ctx.sessions.create({ projectId: alphaId, taskId });
    ctx.sessions.send(c.id, 'go');
    const q = await sdk.next();
    // The task's own pin ('haiku', from insertTask) wins over the project's ('sonnet').
    expect(q.options.model).toBe('claude-haiku-4-5');
  });

  it('uses the project lead model when the task has no pin of its own', async () => {
    ctx.db.prepare('UPDATE projects SET model_pin = ? WHERE id = ?').run('sonnet', alphaId);
    const { q } = await start();
    expect(q.options.model).toBe('claude-sonnet-5-6');
  });

  it('falls back to the project folder when the worktree is removed', async () => {
    const taskId = insertTask(1);
    ctx.db.prepare("UPDATE tasks SET worktree_removed_at = 'now' WHERE id = ?").run(taskId);
    const c = ctx.sessions.create({ projectId: alphaId, taskId });
    ctx.sessions.send(c.id, 'go');
    const q = await sdk.next();
    expect(q.options.cwd).toBe('/workspaces/alpha');
    expect(repairs).toEqual([]);
  });

  it('raises task.done when the agent finishes its work in a task', async () => {
    const taskId = insertTask(1);
    const c = ctx.sessions.create({ projectId: alphaId, taskId });
    ctx.sessions.send(c.id, 'go');
    const q = await sdk.next();
    q.emit(msg.init('sess-task'));
    q.emit(msg.result({ session_id: 'sess-task' }));
    await until(() => ofType('task.done').length === 1);
    expect(ofType('task.done')[0]!.data).toEqual({ taskId, projectId: alphaId, title: 'Fix it' });
    expect(ctx.tasks.task(taskId).status).toBe('waiting');
    // Dave answers, and the task is active again.
    ctx.sessions.send(c.id, 'one more thing');
    expect(ctx.tasks.task(taskId).status).toBe('active');
    // An error result does not count as finished.
    q.emit(msg.result({ session_id: 'sess-task', is_error: true, subtype: 'error_during_execution' }));
    await until(() => state(c.id) === 'error');
    expect(ofType('task.done')).toHaveLength(1);
  });

  it('rejects a task from another project', () => {
    const other = ctx.store.getByRelPath('sample-notes')!.id;
    const t = ctx.db.prepare("INSERT INTO tasks (project_id, title, created_at, updated_at) VALUES (?, 'x', 'now', 'now')").run(other);
    expect(() => ctx.sessions.create({ projectId: alphaId, taskId: Number(t.lastInsertRowid) })).toThrow(/Task not found/);
  });

  it('stores every message, tracks state, and sums usage', async () => {
    const { id, q } = await start('hi');
    expect(state(id)).toBe('running');
    q.emit(msg.init('sess-1'));
    q.emit(msg.text('Hello Dave'));
    q.emit(msg.result());
    await until(() => state(id) === 'idle');

    const c = ctx.sessions.get(id)!;
    expect(c.sdkSessionId).toBe('sess-1');
    expect(c.title).toBe('hi');
    expect(c.totals).toMatchObject({ inputTokens: 110, outputTokens: 22, cacheReadTokens: 5, cacheCreationTokens: 7, numTurns: 1, durationMs: 1200 });
    expect(c.totals.costUsd).toBeCloseTo(0.01);
    expect(c.modelUsage['claude-haiku-4-5']!.inputTokens).toBe(10);
    expect(c.live).toBe(true);

    const messages = ctx.sessions.messages(id);
    expect(messages.map((m) => [m.origin, m.type])).toEqual([
      ['dave', 'user'],
      ['sdk', 'system'],
      ['sdk', 'assistant'],
      ['sdk', 'result'],
    ]);
    expect(messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(ofType('conversation.message')).toHaveLength(4);
    expect(ofType('conversation.state').map((e) => (e.data as { state: string }).state)).toEqual(['running', 'idle']);
    expect(runtime.conversationEvents).toEqual([`active:${alphaId}:${id}`, `idle:${alphaId}:${id}`]);
    expect(ofType('conversation.usage').length).toBeGreaterThan(0);

    // A second turn in the same process: the result's counts start at the
    // process start, so they replace the earlier process-wide numbers.
    ctx.sessions.send(id, 'again');
    q.emit(
      msg.result({
        num_turns: 2,
        duration_ms: 800,
        total_cost_usd: 0.03,
        modelUsage: { 'claude-opus-5-5': { inputTokens: 300, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.03 } },
      }),
    );
    await until(() => ctx.sessions.get(id)!.totals.numTurns === 3);
    expect(ctx.sessions.get(id)!.totals).toMatchObject({ inputTokens: 300, outputTokens: 50, durationMs: 2000 });
  });

  it('does not double-count usage after a resume restores the session totals', async () => {
    const { id, q } = await start('hi');
    q.emit(msg.init('sess-u'));
    q.emit(msg.result({ session_id: 'sess-u' }));
    await until(() => state(id) === 'idle');
    const closing = ctx.sessions.close(id);
    q.finish();
    await closing;
    ctx.sessions.send(id, 'more');
    const q2 = await sdk.next();
    // The resumed process reports the whole session, including the first turn.
    q2.emit(
      msg.result({
        session_id: 'sess-u',
        total_cost_usd: 0.015,
        modelUsage: {
          'claude-opus-5-5': { inputTokens: 150, outputTokens: 30, cacheReadInputTokens: 5, cacheCreationInputTokens: 7, costUSD: 0.014 },
          'claude-haiku-4-5': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 },
        },
      }),
    );
    await until(() => ctx.sessions.get(id)!.totals.numTurns === 2);
    const t = ctx.sessions.get(id)!.totals;
    expect(t).toMatchObject({ inputTokens: 160, outputTokens: 32 });
    expect(t.costUsd).toBeCloseTo(0.015);
  });

  it('adds usage when a resumed process starts its counts again', async () => {
    const { id, q } = await start('hi');
    q.emit(msg.init('sess-v'));
    q.emit(msg.result({ session_id: 'sess-v' }));
    await until(() => state(id) === 'idle');
    const closing = ctx.sessions.close(id);
    q.finish();
    await closing;
    ctx.sessions.send(id, 'more');
    const q2 = await sdk.next();
    q2.emit(
      msg.result({
        session_id: 'sess-v',
        total_cost_usd: 0.002,
        modelUsage: { 'claude-opus-5-5': { inputTokens: 40, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002 } },
      }),
    );
    await until(() => ctx.sessions.get(id)!.totals.numTurns === 2);
    const t = ctx.sessions.get(id)!.totals;
    expect(t).toMatchObject({ inputTokens: 150, outputTokens: 26 });
    expect(t.costUsd).toBeCloseTo(0.012);
  });

  it('never stores the GitHub token', async () => {
    const { id, q } = await start('hi');
    q.emit(msg.init('sess-1'));
    q.emit(msg.result());
    await until(() => state(id) === 'idle');
    const dump = JSON.stringify([
      ctx.db.prepare('SELECT * FROM messages').all(),
      ctx.db.prepare('SELECT * FROM conversations').all(),
      ctx.db.prepare('SELECT * FROM settings').all(),
      ctx.db.prepare('SELECT * FROM prompts').all(),
    ]);
    expect(dump).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it('counts helpers and records their usage', async () => {
    const { id, q } = await start();
    q.emit(msg.toolUse('toolu_A', 'Agent', { subagent_type: 'Explore', description: 'Find files', prompt: 'look', model: 'haiku' }));
    await until(() => ctx.sessions.get(id)!.activeHelpers === 1);
    q.emit(msg.system('task_started', { task_id: 't1', tool_use_id: 'toolu_A', description: 'Find files', subagent_type: 'Explore' }));
    q.emit(msg.text('helper says hi', 'sess-1', 'toolu_A'));
    // A second helper whose start ACC never saw still counts.
    q.emit(msg.text('orphan helper', 'sess-1', 'toolu_B'));
    await until(() => ctx.sessions.get(id)!.activeHelpers === 2);
    q.emit(
      msg.toolResult('toolu_A', {
        status: 'completed',
        agentId: 'a1',
        agentType: 'Explore',
        resolvedModel: 'claude-haiku-4-5',
        totalTokens: 1234,
        totalDurationMs: 4567,
        totalToolUseCount: 3,
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 30, cache_creation_input_tokens: 4 },
        content: [],
        prompt: 'look',
      }),
    );
    q.emit(msg.system('task_notification', { task_id: 't2', tool_use_id: 'toolu_B', status: 'completed', summary: 's', output_file: '', usage: { total_tokens: 50, tool_uses: 1, duration_ms: 10 } }));
    await until(() => ctx.sessions.get(id)!.activeHelpers === 0);

    const helpers = ctx.sessions.store.listHelperUsage(id);
    const a = helpers.find((h) => h.toolUseId === 'toolu_A')!;
    expect(a).toMatchObject({
      agentType: 'Explore',
      model: 'claude-haiku-4-5',
      description: 'Find files',
      status: 'completed',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 30,
      cacheCreationTokens: 4,
      totalTokens: 1234,
      toolUses: 3,
      durationMs: 4567,
    });
    expect(helpers.find((h) => h.toolUseId === 'toolu_B')).toMatchObject({ totalTokens: 50, status: 'completed' });
    expect(ofType('usage.helper').length).toBeGreaterThan(0);
  });

  it('marks needs sign-in on an auth error and publishes it', async () => {
    const { id, q } = await start();
    q.emit(msg.text('API error', 'sess-1', null, 'cloud_credential_error'));
    q.emit(msg.result({ is_error: true, subtype: 'error_during_execution' }));
    await until(() => state(id) === 'needs_signin');
    await new Promise((r) => setTimeout(r, 20));
    expect(state(id)).toBe('needs_signin');
    const e = ofType('conversation.state').find((x) => (x.data as { state: string }).state === 'needs_signin')!.data;
    expect(e).toMatchObject({ conversationId: id, projectId: alphaId, errorCode: 'cloud_credential_error', runtimeId: 'acc-test-alpha', activeHelpers: 0 });
    expect((e as { error?: string }).error).toContain('cloud_credential_error');
    // Dave signs in and sends again: the conversation runs.
    ctx.sessions.send(id, 'try again');
    expect(state(id)).toBe('running');
  });

  it('marks an error result as error', async () => {
    const { id, q } = await start();
    q.emit(msg.result({ is_error: true, subtype: 'error_max_turns', errors: ['too many turns'] }));
    await until(() => state(id) === 'error');
    expect(ctx.sessions.get(id)!.lastError).toContain('too many turns');
  });

  describe('prompt broker', () => {
    const suggestion: PermissionUpdate = {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
      behavior: 'allow',
      destination: 'localSettings',
    };

    const ask = async (q: FakeQuery, tool: string, input: Record<string, unknown>, suggestions?: PermissionUpdate[]) => {
      const pending = q.canUseTool(tool, input, { suggestions });
      await until(() => ofType('prompt.created').length > 0);
      const prompt = ctx.broker.get((ofType('prompt.created').at(-1)!.data as { promptId: number }).promptId)!;
      return { pending, prompt };
    };

    const answer = (id: number, body: unknown) => app.inject({ method: 'POST', url: `/api/prompts/${id}/answer`, payload: body as object });

    it('waits for allow once and resumes running', async () => {
      const { id, q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'npm test' }, [suggestion]);
      expect(prompt).toMatchObject({ kind: 'permission', toolName: 'Bash', conversationId: id, projectId: alphaId, status: 'open' });
      expect(state(id)).toBe('waiting');

      const list = await app.inject({ method: 'GET', url: '/api/prompts' });
      expect((list.json() as { prompts: Prompt[] }).prompts.map((p) => p.id)).toEqual([prompt.id]);

      const res = await answer(prompt.id, { decision: 'allow_once' });
      expect(res.statusCode).toBe(200);
      expect(await pending).toEqual({ behavior: 'allow', updatedInput: { command: 'npm test' } });
      expect(state(id)).toBe('running');
      expect(ctx.broker.get(prompt.id)!.status).toBe('allowed');
      expect((await answer(prompt.id, { decision: 'allow_once' })).statusCode).toBe(409);
    });

    it('stores allow always as a session rule and loads it into new sessions', async () => {
      const { q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'npm test -- --watch=false' }, [suggestion]);
      await answer(prompt.id, { decision: 'allow_always' });
      expect(await pending).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'npm test -- --watch=false' },
        updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'session' }],
      });
      expect(ctx.broker.permissionRules(alphaId).allow).toEqual(['Bash(npm test:*)']);
      const rules = await app.inject({ method: 'GET', url: `/api/projects/${alphaId}/permission-rules` });
      expect(rules.json()).toEqual({ allow: ['Bash(npm test:*)'], deny: [] });

      const second = await start('another');
      expect(second.q.options.allowedTools).toEqual(['Bash(npm test:*)']);
    });

    it('uses a rule that Dave names for allow always', async () => {
      const { q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'make build' });
      await answer(prompt.id, { decision: 'allow_always', rule: 'Bash(make:*)' });
      const r = (await pending) as { updatedPermissions: PermissionUpdate[] };
      expect(r.updatedPermissions[0]).toMatchObject({ rules: [{ toolName: 'Bash', ruleContent: 'make:*' }], destination: 'session' });
      expect(ctx.broker.permissionRules(alphaId).allow).toEqual(['Bash(make:*)']);
    });

    it('needs a reason to deny', async () => {
      const { q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'rm -rf build' });
      expect((await answer(prompt.id, { decision: 'deny' })).statusCode).toBe(400);
      expect((await answer(prompt.id, { decision: 'deny', message: '  ' })).statusCode).toBe(400);
      expect((await answer(prompt.id, { decision: 'answer', answers: {} })).statusCode).toBe(400);
      expect((await answer(prompt.id, { decision: 'deny', message: 'Keep the build folder.' })).statusCode).toBe(200);
      expect(await pending).toEqual({ behavior: 'deny', message: 'Keep the build folder.' });
      expect(ctx.broker.get(prompt.id)!.status).toBe('denied');
    });

    it('answers AskUserQuestion with answers keyed by question text', async () => {
      const { q } = await start();
      const input = {
        questions: [
          { question: 'Which color do you prefer?', header: 'Color', options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }], multiSelect: false },
          { question: 'Which sizes?', header: 'Size', options: [{ label: 'S', description: '' }, { label: 'M', description: '' }, { label: 'L', description: '' }], multiSelect: true },
        ],
      };
      const { pending, prompt } = await ask(q, 'AskUserQuestion', input);
      expect(prompt.kind).toBe('question');
      expect((await answer(prompt.id, { decision: 'allow_once' })).statusCode).toBe(400);
      expect((await answer(prompt.id, { decision: 'answer', answers: { 'Not a question': 'x' } })).statusCode).toBe(400);
      const res = await answer(prompt.id, {
        decision: 'answer',
        answers: { 'Which color do you prefer?': 'Blue', 'Which sizes?': ['S', 'L'] },
        notes: { 'Which sizes?': 'L for the winter' },
      });
      expect(res.statusCode).toBe(200);
      expect(await pending).toEqual({
        behavior: 'allow',
        updatedInput: {
          ...input,
          answers: { 'Which color do you prefer?': 'Blue', 'Which sizes?': 'S, L' },
          annotations: { 'Which sizes?': { notes: 'L for the winter' } },
        },
      });
      expect(ctx.broker.get(prompt.id)!.status).toBe('answered');
    });

    it("publishes main's prompt events with a summary and an outcome", async () => {
      const { id, q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'npm test', description: 'Run the tests' });
      expect(ofType('prompt.created').at(-1)!.data).toEqual({
        promptId: prompt.id,
        conversationId: id,
        projectId: alphaId,
        kind: 'permission',
        helpersActive: false,
        source: 'acc',
        summary: 'Run `npm test` (Run the tests)',
        toolName: 'Bash',
      });
      // A helper starts while the prompt is open.
      q.emit(msg.toolUse('toolu_H', 'Agent', { subagent_type: 'Explore', description: 'look', prompt: 'p' }));
      await until(() => ofType('prompt.updated').length === 1);
      expect(ofType('prompt.updated')[0]!.data).toEqual({ promptId: prompt.id, helpersActive: true });
      expect(ofType('conversation.helpers').at(-1)!.data).toEqual({ conversationId: id, activeHelpers: 1 });
      expect(ctx.broker.get(prompt.id)!.helpersActive).toBe(true);
      await answer(prompt.id, { decision: 'allow_once' });
      await pending;
      expect(ofType('prompt.answered').at(-1)!.data).toEqual({ promptId: prompt.id, outcome: 'allowed' });

      const second = await ask(q, 'AskUserQuestion', { questions: [{ question: 'Pick one?', header: 'P', options: [], multiSelect: false }] });
      expect((ofType('prompt.created').at(-1)!.data as { summary: string; kind: string }).summary).toBe('Pick one?');
      q.controller.abort();
      await second.pending;
      expect(ofType('prompt.answered').at(-1)!.data).toEqual({ promptId: second.prompt.id, outcome: 'cancelled' });
    });

    it('cancels prompts that the SDK aborts', async () => {
      const { id, q } = await start();
      const { pending, prompt } = await ask(q, 'Bash', { command: 'ls /' });
      q.controller.abort();
      expect(await pending).toMatchObject({ behavior: 'deny' });
      expect(ctx.broker.get(prompt.id)!.status).toBe('cancelled');
      expect(state(id)).toBe('running');
    });

    it('stop interrupts the reply and denies open prompts', async () => {
      const { id, q } = await start();
      const { pending } = await ask(q, 'Bash', { command: 'sleep 100' });
      const res = await app.inject({ method: 'POST', url: `/api/conversations/${id}/stop` });
      expect(res.statusCode).toBe(200);
      expect(q.interrupts).toBe(1);
      expect(await pending).toMatchObject({ behavior: 'deny', interrupt: true });
      expect(state(id)).toBe('idle');
      // The interrupted turn's error result does not turn into an error state.
      q.emit(msg.result({ is_error: true, subtype: 'error_during_execution' }));
      await new Promise((r) => setTimeout(r, 20));
      expect(state(id)).toBe('idle');
    });
  });

  it('marks running conversations interrupted at startup and resumes them', async () => {
    const { id, q } = await start();
    q.emit(msg.init('sess-restart'));
    const pending = q.canUseTool('Bash', { command: 'npm run build' });
    await until(() => state(id) === 'waiting');
    void pending;

    // Simulate a crash: the old context goes away without a clean shutdown.
    await app.close();
    const oldDb = ctx.db;
    (ctx.sessions as unknown as { live: Map<number, unknown> }).live.clear();
    oldDb.close();
    await open();

    const c = ctx.sessions.get(id)!;
    expect(c.state).toBe('interrupted');
    expect(c.canResume).toBe(true);
    expect(ctx.broker.list({ status: 'cancelled' })).toHaveLength(1);
    expect(ctx.broker.list()).toHaveLength(0);

    const res = await app.inject({ method: 'POST', url: `/api/conversations/${id}/resume`, payload: {} });
    expect(res.statusCode).toBe(202);
    const q2 = await sdk.next();
    expect(q2.options.resume).toBe('sess-restart');
    expect(q2.options.cwd).toBe('/workspaces/alpha');
    expect(await q2.nextUser()).toBe(DEFAULT_RESUME_TEXT);
    expect(state(id)).toBe('running');
  });

  it('turns an unexpected process exit into an error and resumes on the next message', async () => {
    const { id, q } = await start();
    q.emit(msg.init('sess-x'));
    q.finish(new Error('Claude Code process exited with code 1'));
    await until(() => state(id) === 'error');
    expect(ctx.sessions.get(id)!.lastError).toContain('exited with code 1');
    expect(ctx.sessions.get(id)!.live).toBe(false);
    ctx.sessions.send(id, 'are you there?');
    const q2 = await sdk.next();
    expect(q2.options.resume).toBe('sess-x');
    expect(await q2.nextUser()).toBe('are you there?');
  });

  it("uses M2's runtime manager and runs the auth checks before the first conversation", async () => {
    await app.close();
    await ctx.close();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        query: sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => repo,
        ghToken: async () => ({ token: TOKEN }),
      },
    });
    app = await buildApp(ctx);
    ctx.bus.subscribe((e) => events.push(e));
    const m2Handle: M2RuntimeHandle = {
      projectId: alphaId,
      kind: 'devcontainer',
      containerId: 'abc123',
      containerName: 'alpha-dev',
      remoteUser: 'node',
      remoteHome: '/home/node',
      workspaceFolder: '/workspaces',
      projectFolder: '/workspaces/alpha',
      arch: 'arm64',
      libc: 'glibc',
      gitVersion: '2.50.0',
      gitSupportsRelativeWorktrees: true,
      startedByAcc: true,
    };
    const order: string[] = [];
    vi.spyOn(ctx.runtime, 'ensureRunning').mockImplementation(async () => {
      order.push('ensureRunning');
      return m2Handle;
    });
    const active = vi.spyOn(ctx.runtime, 'conversationActive');
    const fakeRuntime = { id: 'alpha-dev' } as never;
    vi.spyOn(ctx.runtimeMonitor, 'forProject').mockResolvedValue(fakeRuntime);
    const checks = vi.spyOn(ctx.auth.monitor, 'beforeFirstConversation').mockImplementation(async () => {
      order.push('auth checks');
      return [];
    });

    const { id, q } = await start();
    expect(order).toEqual(['ensureRunning', 'auth checks']);
    expect(checks).toHaveBeenCalledWith(fakeRuntime);
    expect(q.options.cwd).toBe('/workspaces/alpha');
    expect(await q.nextUser()).toBe('hello');
    expect(active).toHaveBeenCalledWith(alphaId, id);
    expect(ctx.sessions.get(id)!.state).toBe('running');
  });

  it('starts the conversation when the auth checks fail', async () => {
    await app.close();
    await ctx.close();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime,
        query: sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => repo,
        ghToken: async () => ({ token: TOKEN }),
        beforeConversation: async () => {
          throw new Error('gh is missing');
        },
      },
    });
    app = await buildApp(ctx);
    const { q } = await start();
    expect(await q.nextUser()).toBe('hello');
  });

  it('records a failure to start as an error note', async () => {
    runtime = new StaticRuntimeProvider(() => {
      throw new Error('no container');
    });
    await app.close();
    await ctx.close();
    await open();
    const c = ctx.sessions.create({ projectId: alphaId });
    ctx.sessions.send(c.id, 'hi');
    await ctx.sessions.settled(c.id);
    expect(state(c.id)).toBe('error');
    expect(JSON.stringify(ctx.sessions.messages(c.id).at(-1)!.content)).toContain('no container');
  });

  it('blocks baseline commands in the PreToolUse hook even with a broad allow rule', async () => {
    ctx.broker.addPermissionRule(alphaId, 'allow', 'Bash(gh:*)', 'dave');
    const { id, q } = await start();
    expect(q.options.allowedTools).toContain('Bash(gh:*)');
    const out = (await q.preToolUse('gh pr merge 12 --squash')) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('gh pr merge');
    expect(await q.preToolUse('npm test')).toEqual({ continue: true });
    expect(await q.preToolUse('git push')).toEqual({ continue: true });
    repo = { ...repo, upstream: 'origin/main' };
    expect(((await q.preToolUse('git push')) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(ctx.sessions.messages(id).filter((m) => m.type === 'acc_baseline_block')).toHaveLength(2);
    expect(ofType('conversation.baseline_blocked')).toHaveLength(2);
  });

  it('closes an idle session and resumes it on the next message', async () => {
    const { id, q } = await start();
    expect(await q.nextUser()).toBe('hello');
    q.emit(msg.init('sess-close'));
    q.emit(msg.result({ session_id: 'sess-close' }));
    await until(() => state(id) === 'idle');
    const closing = ctx.sessions.close(id);
    expect(await q.nextUser()).toBeNull();
    q.finish();
    await closing;
    expect(ctx.sessions.get(id)!.live).toBe(false);
    expect(state(id)).toBe('idle');
    ctx.sessions.send(id, 'next');
    const q2 = await sdk.next();
    expect(q2.options.resume).toBe('sess-close');
  });
});
