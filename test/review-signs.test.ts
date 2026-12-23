// Warning signs (spec section 6.19, items 1 to 5) and the first Phase 5
// acceptance item (spec section 8). Every conversation here is synthetic.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FlaggedConversation, WarningSign } from '../src/shared/review.js';
import { until } from './helpers/fake-sdk.js';
import { insertPrompt, insertTask, messages, reviewFixture, type ReviewFixture } from './helpers/review-fixture.js';

describe('warning signs', () => {
  let r: ReviewFixture;
  let m: ReturnType<typeof messages>;
  let alpha: number;

  beforeEach(async () => {
    r = await reviewFixture();
    m = messages(r.ctx);
    alpha = r.alphaId;
  });
  afterEach(async () => {
    await r.close();
  });

  const conv = (taskId: number | null = null) => r.ctx.sessions.create({ projectId: alpha, taskId }).id;
  const kinds = (signs: WarningSign[]) => signs.map((s) => s.kind).sort();

  it('flags a stop once, and an interruption in the VS Code part', async () => {
    const c = conv();
    m.dave(c, 'Refactor the parser.');
    m.agent(c, 'I will start with the tokenizer.');
    const stop = m.stop(c);
    m.interruptedByUser(c);
    m.dave(c, 'Only touch parser.ts.');
    m.agent(c, 'Understood.');
    const vscode = m.interruptedByUser(c);
    const signs = await r.ctx.review.check(c);
    const interrupted = signs.filter((s) => s.kind === 'interrupted');
    expect(interrupted.map((s) => s.messageId)).toEqual([stop.id, vscode.id]);
    expect(interrupted[0]!.link!.href).toBe(`/projects/${alpha}?conversation=${c}&message=${stop.id}`);
  });

  it('classifies each message of Dave once and flags corrections', async () => {
    const c = conv();
    m.dave(c, 'Add a dark mode toggle.');
    m.agent(c, 'I added the toggle to the footer.');
    const correction = m.dave(c, 'No, it belongs in the header.');
    m.agent(c, 'Moved it.');
    m.vscodeDave(c, 'Thanks, now add a test.');
    const signs = await r.ctx.review.check(c);
    expect(signs.filter((s) => s.kind === 'corrected').map((s) => s.messageId)).toEqual([correction.id]);
    // The first message has no agent reply before it, so only two calls ran.
    expect(r.classifier.calls).toHaveLength(2);
    expect(r.classifier.calls[0]).toEqual({ agentText: 'I added the toggle to the footer.', daveText: 'No, it belongs in the header.' });
    await r.ctx.review.check(c);
    expect(r.classifier.calls).toHaveLength(2);
    const usage = r.ctx.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE agent_type = 'classifier'").get() as { n: number };
    expect(usage.n).toBe(2);
  });

  it('flags a denied permission prompt at its tool call, and a rejected tool in VS Code', async () => {
    const c = conv();
    m.dave(c, 'Clean the build.');
    const use = m.toolUse(c, 'toolu_rm', 'Bash', { command: 'rm -rf /' });
    insertPrompt(r.ctx, { conversationId: c, projectId: alpha, toolUseId: 'toolu_rm', status: 'denied', answer: { decision: 'deny', message: 'Too broad.' } });
    m.toolResult(c, 'toolu_rm', 'Too broad.', true);
    m.toolUse(c, 'toolu_v', 'Bash', { command: 'git reset --hard' });
    const rejected = m.toolResult(c, 'toolu_v', "The user doesn't want to proceed with this tool use. The tool use was rejected.", true);
    const signs = (await r.ctx.review.check(c)).filter((s) => s.kind === 'denied');
    expect(signs.map((s) => s.messageId)).toEqual([use.id, rejected.id]);
    expect(signs[0]!.details).toMatchObject({ reason: 'Too broad.', toolName: 'Bash' });
  });

  it('flags a question where Dave picked the recommended option', async () => {
    const c = conv();
    const use = m.toolUse(c, 'toolu_q', 'AskUserQuestion', {});
    const input = {
      questions: [
        {
          question: 'Which database?',
          options: [{ label: 'SQLite (Recommended)', description: 'Simple' }, { label: 'Postgres', description: 'Bigger' }],
        },
      ],
    };
    insertPrompt(r.ctx, { conversationId: c, projectId: alpha, kind: 'question', tool: 'AskUserQuestion', toolUseId: 'toolu_q', input, status: 'answered', answer: { decision: 'answer', answers: { 'Which database?': 'SQLite (Recommended)' } } });
    insertPrompt(r.ctx, { conversationId: c, projectId: alpha, kind: 'question', tool: 'AskUserQuestion', input, status: 'answered', answer: { decision: 'answer', answers: { 'Which database?': 'Postgres' } } });
    const signs = (await r.ctx.review.check(c)).filter((s) => s.kind === 'needless_question');
    expect(signs).toHaveLength(1);
    expect(signs[0]!.messageId).toBe(use.id);
  });

  it('flags the same tool failing three times in a row', async () => {
    const c = conv();
    m.toolUse(c, 't1', 'Bash', { command: 'npm test' });
    m.toolResult(c, 't1', 'exit 1', true);
    m.toolUse(c, 'r1', 'Read', { file_path: 'a.ts' });
    m.toolResult(c, 'r1', 'contents');
    m.toolUse(c, 't2', 'Bash', { command: 'npm test' });
    m.toolResult(c, 't2', 'exit 1', true);
    m.toolUse(c, 't3', 'Bash', { command: 'npm test' });
    const third = m.toolResult(c, 't3', 'exit 1', true);
    m.toolUse(c, 't4', 'Bash', { command: 'npm test' });
    m.toolResult(c, 't4', 'exit 1', true);
    // A helper's failures count on their own: two are not enough.
    m.toolUse(c, 'h1', 'Edit', {}, 'task_1');
    m.toolResult(c, 'h1', 'no match', true, 'task_1');
    m.toolUse(c, 'h2', 'Edit', {}, 'task_1');
    m.toolResult(c, 'h2', 'no match', true, 'task_1');
    const signs = (await r.ctx.review.check(c)).filter((s) => s.kind === 'repeated_failure');
    expect(signs.map((s) => s.messageId)).toEqual([third.id]);
    expect(signs[0]!.detail).toBe('The Bash tool failed 3 times in a row.');
  });

  it('resets the failure count after a success', async () => {
    const c = conv();
    for (const [id, err] of [['a', true], ['b', true], ['c', false], ['d', true], ['e', true]] as const) {
      m.toolUse(c, id, 'Bash', { command: 'make' });
      m.toolResult(c, id, 'out', err);
    }
    expect(kinds(await r.ctx.review.check(c))).toEqual([]);
  });

  const finished = (cost: number, durationMs: number, minutesAgo: number) => {
    const id = conv();
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    r.ctx.db.prepare('UPDATE conversations SET cost_usd = ?, duration_ms = ?, created_at = ?, last_activity_at = ? WHERE id = ?').run(cost, durationMs, at, at, id);
    return id;
  };

  it('flags an outlier against the median of earlier conversations, with at least five', async () => {
    for (let i = 0; i < 4; i++) finished(0.1, 60_000, 100 - i);
    const big = conv();
    const res = m.result(big);
    r.ctx.db.prepare('UPDATE conversations SET cost_usd = 0.5, duration_ms = 60000 WHERE id = ?').run(big);
    expect(kinds(await r.ctx.review.check(big))).toEqual([]);
    finished(0.1, 60_000, 90);
    const signs = await r.ctx.review.check(big);
    expect(kinds(signs)).toEqual(['outlier']);
    expect(signs[0]!.messageId).toBe(res.id);
    expect(signs[0]!.details).toMatchObject({ reasons: ['cost'], compared: 5, medianCostUsd: 0.1 });
    // Cost at three times the median is not more than three times.
    r.ctx.db.prepare('UPDATE conversations SET cost_usd = 0.3 WHERE id = ?').run(big);
    const other = conv();
    r.ctx.db.prepare('UPDATE conversations SET cost_usd = 0.3, duration_ms = 1000 WHERE id = ?').run(other);
    expect(kinds(await r.ctx.review.check(other))).toEqual([]);
  });

  it('flags a restart in the same task within 30 minutes', async () => {
    const task = insertTask(r.ctx, alpha);
    const first = conv(task);
    m.dave(first, 'Start the fix.');
    m.agent(first, 'Done with step one.');
    const lastAt = new Date(Date.now() - 50 * 60_000);
    r.ctx.db.prepare('UPDATE messages SET created_at = ? WHERE conversation_id = ?').run(lastAt.toISOString(), first);
    r.ctx.db.prepare('UPDATE conversations SET created_at = ? WHERE id = ?').run(new Date(lastAt.getTime() - 60_000).toISOString(), first);

    const soon = conv(task);
    const opener = m.dave(soon, 'Try again from scratch.');
    r.ctx.db.prepare('UPDATE conversations SET created_at = ? WHERE id = ?').run(new Date(lastAt.getTime() + 10 * 60_000).toISOString(), soon);
    const signs = await r.ctx.review.check(soon);
    expect(kinds(signs)).toEqual(['restarted']);
    expect(signs[0]!.messageId).toBe(opener.id);

    const late = conv(task);
    m.dave(late, 'Another go.');
    r.ctx.db.prepare("UPDATE messages SET created_at = ? WHERE conversation_id = ?").run(new Date(lastAt.getTime() + 11 * 60_000).toISOString(), soon);
    r.ctx.db.prepare('UPDATE conversations SET created_at = ? WHERE id = ?').run(new Date(lastAt.getTime() + 45 * 60_000).toISOString(), late);
    expect(kinds(await r.ctx.review.check(late))).toEqual([]);
  });

  it('flags an automatic compaction while the task is active, not a manual one or one after done', async () => {
    const c = conv();
    const auto = m.compact(c, 'auto');
    m.compact(c, 'manual');
    const signs = await r.ctx.review.check(c);
    expect(signs.map((s) => [s.kind, s.messageId])).toEqual([['compacted', auto.id]]);

    const doneTask = insertTask(r.ctx, alpha, { status: 'done', doneAt: '2020-01-01T00:00:00.000Z' });
    const after = conv(doneTask);
    m.compact(after, 'auto');
    expect(kinds(await r.ctx.review.check(after))).toEqual([]);
  });

  it('is idempotent and never measures outside sessions', async () => {
    const c = conv();
    m.dave(c, 'Go.');
    m.stop(c);
    expect(await r.ctx.review.check(c)).toHaveLength(1);
    expect(await r.ctx.review.check(c)).toHaveLength(1);
    expect((r.ctx.db.prepare('SELECT COUNT(*) AS n FROM warning_signs').get() as { n: number }).n).toBe(1);

    const outside = Number(
      r.ctx.db
        .prepare("INSERT INTO conversations (project_id, origin, state, created_at, updated_at) VALUES (?, 'outside', 'idle', 'now', 'now')")
        .run(alpha).lastInsertRowid,
    );
    m.stop(outside);
    expect(await r.ctx.review.check(outside)).toEqual([]);
  });

  it('Phase 5 acceptance: an interrupted reply and a denied permission appear on the Review page with links', async () => {
    const c = r.ctx.sessions.create({ projectId: alpha });
    r.ctx.sessions.send(c.id, 'Clean up the build folder.');
    const q = await r.sdk.next();
    await r.ctx.sessions.settled(c.id);
    q.emit({ type: 'system', subtype: 'init', session_id: 'sess-acc', model: 'claude-opus-5-5', uuid: crypto.randomUUID() });
    q.emit({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_rm', name: 'Bash', input: { command: 'rm -rf build ../shared' } }] },
      parent_tool_use_id: null,
      session_id: 'sess-acc',
      uuid: crypto.randomUUID(),
    });
    const pending = q.canUseTool('Bash', { command: 'rm -rf build ../shared' }, { toolUseID: 'toolu_rm' });
    await until(() => r.ctx.broker.list().length === 1);
    const prompt = r.ctx.broker.list()[0]!;
    const deny = await r.app.inject({ method: 'POST', url: `/api/prompts/${prompt.id}/answer`, payload: { decision: 'deny', message: 'Stay inside build.' } });
    expect(deny.statusCode).toBe(200);
    await pending;
    q.emit({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'I will remove the files one by one instead.' }] },
      parent_tool_use_id: null,
      session_id: 'sess-acc',
      uuid: crypto.randomUUID(),
    });
    await until(() => r.ctx.sessions.messages(c.id).length >= 4);
    const stop = await r.app.inject({ method: 'POST', url: `/api/conversations/${c.id}/stop` });
    expect(stop.statusCode).toBe(200);
    // Going idle starts the sign check.
    await until(() => r.events.some((e) => e.type === 'review.signs'));
    await r.ctx.review.settled();

    const page = (await r.app.inject({ method: 'GET', url: '/api/review' })).json() as { conversations: FlaggedConversation[] };
    const entry = page.conversations.find((x) => x.conversationId === c.id)!;
    expect(entry).toBeDefined();
    expect(kinds(entry.signs)).toEqual(['denied', 'interrupted']);
    const stored = r.ctx.sessions.messages(c.id);
    const toolUse = stored.find((x) => x.type === 'assistant' && JSON.stringify(x.content).includes('toolu_rm'))!;
    const note = stored.find((x) => x.type === 'acc_note' && x.subtype === 'stop')!;
    const denied = entry.signs.find((s) => s.kind === 'denied')!;
    const interrupted = entry.signs.find((s) => s.kind === 'interrupted')!;
    expect(denied.link).toMatchObject({ conversationId: c.id, messageId: toolUse.id, href: `/projects/${alpha}?conversation=${c.id}&message=${toolUse.id}` });
    expect(interrupted.link).toMatchObject({ conversationId: c.id, messageId: note.id });
    // The conversation now waits for the judge.
    expect(entry.judgeStatus).toBe('due');
  });
});
