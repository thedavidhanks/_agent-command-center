// Model changes, slash commands, and the conversation list on Home (spec
// sections 6.6, item 10, 6.16, item 1, and 6.20, item 11a).
import { closingQuestion } from '../src/server/sessions/summaries.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { StaticRuntimeProvider } from '../src/server/sessions/runtime-port.js';
import { commandsFromInit } from '../src/server/sessions/session-options.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { ConversationSummaries, SessionOptions } from '../src/shared/sessions.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { fakeSdk, msg, until, type FakeSdk } from './helpers/fake-sdk.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

const says = (content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, session_id: 's', uuid: crypto.randomUUID() });

describe('session options and summaries', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let sdk: FakeSdk;
  let events: ServerEvent[];
  let pid: number;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    sdk = fakeSdk();
    events = [];
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime: new StaticRuntimeProvider({ container: 'acc-test-alpha', remoteUser: 'vscode', workdir: '/workspaces/alpha', arch: 'x64', libc: 'glibc' }),
        query: sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: 'x', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null }),
        worktreeRepair: async () => {},
      },
    });
    app = await buildApp(ctx);
    ctx.bus.subscribe((e) => events.push(e));
    await addProjects(ctx, STANDARD_PROJECTS);
    pid = ctx.store.list()[0]!.id;
  });
  afterEach(async () => {
    await app.close();
    ctx.close();
    f.cleanup();
  });

  const state = (id: number) => ctx.sessions.get(id)!.state;
  const put = (id: number, model: string) => app.inject({ method: 'PUT', url: `/api/conversations/${id}/model`, payload: { model } });
  const options = async () => (await app.inject(`/api/projects/${pid}/session-options`)).json() as SessionOptions;
  const summaries = async (q = '') => (await app.inject(`/api/conversation-summaries${q}`)).json() as ConversationSummaries;
  const start = async (taskId: number | null = null) => {
    const c = ctx.sessions.create({ projectId: pid, taskId });
    ctx.sessions.send(c.id, 'go');
    const q = await sdk.next();
    q.emit(msg.init(`sess-${c.id}`));
    await until(() => ctx.sessions.isLive(c.id));
    return { id: c.id, q };
  };
  const addTask = (title: string, status = 'active') =>
    Number(
      ctx.db.prepare("INSERT INTO tasks (project_id, title, status, created_at, updated_at) VALUES (?, ?, ?, '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')").run(pid, title, status)
        .lastInsertRowid,
    );

  it('changes the model of a running conversation, resolves an alias, and keeps the model for the next process', async () => {
    const { id, q } = await start();
    const r = await put(id, 'sonnet');
    expect(r.json()).toMatchObject({ conversation: { model: 'claude-sonnet-5-6' }, notice: null });
    expect(q.models).toEqual(['claude-sonnet-5-6']);
    expect(events.filter((e) => e.type === 'conversation.model').at(-1)!.data).toMatchObject({ conversationId: id, model: 'claude-sonnet-5-6' });
    q.emit(msg.result());
    await until(() => state(id) === 'idle');
    q.finish();
    await until(() => !ctx.sessions.isLive(id));
    ctx.sessions.send(id, 'again');
    expect((await sdk.next()).options.model).toBe('claude-sonnet-5-6');
  });

  it('keeps the model when Claude Code refuses the new one, and refuses a bad ID', async () => {
    const { id, q } = await start();
    q.refusedModels.add('claude-nonsense-9');
    const r = await put(id, 'claude-nonsense-9');
    expect(r.statusCode).toBe(409);
    expect(r.body).toContain('not found');
    expect(ctx.sessions.get(id)!.model).toBe('claude-opus-5-5');
    expect((await put(id, 'x; rm -rf /')).statusCode).toBe(400);
    expect((await put(9999, 'opus')).statusCode).toBe(404);
  });

  it('leaves auto mode when the new model has none', async () => {
    const { id } = await start();
    await ctx.sessions.setPermissionMode(id, 'auto');
    const r = (await put(id, 'claude-haiku-4-5')).json() as { conversation: { permissionMode: string }; notice: string };
    expect(r.conversation.permissionMode).toBe('acceptEdits');
    expect(r.notice).toContain('Auto mode is not available');
  });

  it("does not read Claude Code's echo of a model change as work", async () => {
    const { id, q } = await start();
    q.emit(msg.result());
    await until(() => state(id) === 'idle');
    q.emit({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Set model to x</local-command-stdout>' }, parent_tool_use_id: null, session_id: 's', uuid: crypto.randomUUID() });
    q.emit(msg.system('status', { status: null }));
    await until(() => ctx.sessions.messages(id).at(-1)!.subtype === 'status');
    expect(state(id)).toBe('idle');
  });

  it('does not call a task finished after a local command', async () => {
    const { id, q } = await start(addTask('Tidy up'));
    q.emit({ ...msg.result(), num_turns: 0 });
    await until(() => state(id) === 'idle');
    expect(events.some((e) => e.type === 'task.done')).toBe(false);
  });

  it('lists models and commands, with ACC in charge of /model and /clear', async () => {
    const before = await options();
    expect(before.commandsKnown).toBe(false);
    expect(before.commands.map((c) => c.name)).toEqual(['clear', 'model']);
    expect(before.models.map((m) => m.label)).toEqual(['Opus', 'Sonnet', 'Haiku']);
    expect(before.defaultModel).toBe('claude-opus-5-5');

    const { q } = await start();
    q.emit({ ...msg.system('commands_changed', { commands: ['context', 'color', '__remote-workflow', 'clear'].map((name) => ({ name, description: `Does ${name}`, argumentHint: '' })) }) });
    await until(() => events.filter((e) => e.type === 'session.options').length > 1);
    const after = await options();
    expect(after.commandsKnown).toBe(true);
    expect(after.commands.map((c) => c.name)).toEqual(['clear', 'context', 'model']);
    expect(after.commands[0]!.description).toContain('ACC keeps this one');
    expect(after.models).toContainEqual({ value: 'claude-fable-5-2', label: 'Fable' });
  });

  it('reads command names from a stored start message', () => {
    expect(commandsFromInit(null)).toBeNull();
    expect(commandsFromInit({ slash_commands: ['usage', 'focus', '__x'], terminal_slash_commands: ['focus'] })!.map((c) => c.name)).toEqual(['usage']);
  });

  it('summarizes open conversations with their latest words and waiting prompt, and counts finished ones', async () => {
    const { id, q } = await start(addTask('Fix the login'));
    const done = ctx.sessions.create({ projectId: pid, taskId: addTask('Old work', 'done') });
    q.emit(says([{ type: 'text', text: 'I read the\n\nlogin code.' }]));
    q.emit(says([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }]));
    await until(() => ctx.sessions.messages(id).length >= 4);
    let s = await summaries();
    expect(s.conversations.map((c) => c.id)).toEqual([id]);
    expect(s.conversations[0]).toMatchObject({ taskName: 'Fix the login', finished: false, latest: { who: 'agent', text: 'I read the login code.' }, prompt: null });
    expect(s.finishedCounts).toEqual({ [pid]: 1 });

    void q.canUseTool('Bash', { command: 'npm run deploy' });
    await until(() => state(id) === 'waiting');
    s = await summaries();
    expect(s.conversations[0]!.prompt).toMatchObject({ kind: 'permission', text: 'Bash: npm run deploy' });
    expect((await summaries(`?finishedIn=${pid}`)).conversations.map((c) => c.id)).toEqual([done.id]);
    expect((await summaries(`?id=${done.id}`)).conversations.map((c) => c.id)).toEqual([done.id]);

    // A finished conversation that needs Dave stays in the open list.
    ctx.alerts.raise({ kind: 'conversation_error', title: 'Stopped', projectId: pid, conversationId: done.id });
    expect((await summaries()).conversations.map((c) => c.id).sort()).toEqual([id, done.id].sort());
  });

  it('keeps the closing question of a long reply whole while the conversation waits for Dave', async () => {
    const { id, q } = await start();
    const question = `Should I commit this ${'with every changed file '.repeat(30)}and open a pull request against master?`;
    q.emit(says([{ type: 'text', text: `${'I changed the pins. '.repeat(200)}\n\n${question}` }]));
    await until(() => ctx.sessions.messages(id).length >= 3);
    // The agent still works, so nothing waits for an answer yet.
    expect((await summaries()).conversations[0]!.question).toBeNull();
    q.emit(msg.result());
    await until(() => state(id) === 'idle');
    let row = (await summaries()).conversations[0]!;
    expect(row.question).toBe(question);
    expect(row.latest!.text).toMatch(/^I changed the pins\..*…$/);
    // The question needs Dave, although the conversation has no task. Done needs no force.
    expect(ctx.alerts.list().needYou).toMatchObject([{ kind: 'question', conversationId: id, body: question }]);
    // A model change adds a note, and the question stays.
    await put(id, 'sonnet');
    expect((await summaries()).conversations[0]!.question).toBe(question);
    ctx.sessions.send(id, 'Yes, commit it.');
    expect(ctx.alerts.list().needYou).toEqual([]);
    row = (await summaries()).conversations[0]!;
    expect(row).toMatchObject({ question: null, latest: { who: 'dave', text: 'Yes, commit it.' } });
  });

  it('finds a closing question before its choices, and ignores one in a link or far up', () => {
    expect(closingQuestion('Done.\n\n**Which one?**\n\n1. Red\n2. Blue')).toEqual({ before: 'Done.', question: '**Which one?** 1. Red 2. Blue' });
    expect(closingQuestion('See https://example.com/?q=1 for more.')).toBeNull();
    expect(closingQuestion('Why did it fail?\n\nA.\n\nB.\n\nC.')).toBeNull();
  });
});
