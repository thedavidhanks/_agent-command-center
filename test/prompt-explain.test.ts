// Phase 9: explained permission prompts (main spec section 6.7, items 21 to
// 28, and section 8, Phase 9). Every test uses a fake explainer, so none
// calls Vertex.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Db } from '../src/server/db/index.js';
import { EXPLAIN_TIMEOUT_MS, PromptBroker } from '../src/server/prompts/broker.js';
import {
  agentDescription,
  checkExplanation,
  explainUserMessage,
  MAX_INPUT_CHARS,
  VertexPromptExplainer,
  type ExplainInput,
  type ExplainOutput,
  type PromptExplainer,
} from '../src/server/prompts/explainer.js';
import { LAST_WORDS_CHARS, resolveTranscript } from '../src/server/prompts/why.js';
import type { StructuredCaller } from '../src/server/review/vertex-call.js';
import { EventBus, type ServerEvent } from '../src/shared/events.js';
import type { PromptExplanation } from '../src/shared/sessions.js';

const EXPLANATION: PromptExplanation = {
  does: 'Lists the build folder, then deletes build/cache and everything in it.',
  changes: 'Deletes the build/cache folder.',
  risks: 'The deletion cannot be undone.',
  mismatch: 'The description says it lists files, but the command also deletes build/cache.',
};

class FakeExplainer implements PromptExplainer {
  calls: ExplainInput[] = [];
  fail: string | null = null;
  hang = false;
  async explain(input: ExplainInput): Promise<ExplainOutput> {
    this.calls.push(input);
    if (this.hang) return new Promise(() => {});
    if (this.fail) throw new Error(this.fail);
    return { explanation: EXPLANATION, model: 'claude-haiku-4-5', inputTokens: 120, outputTokens: 60 };
  }
}

let dir: string;
let db: Db;
let bus: EventBus;
let events: ServerEvent[];
let broker: PromptBroker;
let explainer: FakeExplainer;
let projectId: number;
let conversationId: number;
let seq = 0;

function insertMessage(m: { type: string; origin?: 'sdk' | 'dave' | 'acc'; parent?: string | null; content: unknown }): void {
  seq++;
  db.prepare(
    `INSERT INTO messages (conversation_id, seq, type, origin, parent_tool_use_id, content_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(conversationId, seq, m.type, m.origin ?? 'sdk', m.parent ?? null, JSON.stringify({ type: m.type, message: { role: m.type, content: m.content } }), new Date().toISOString());
}

const dave = (text: string) => insertMessage({ type: 'user', origin: 'dave', content: text });
const said = (text: string, parent: string | null = null) => insertMessage({ type: 'assistant', parent, content: [{ type: 'text', text }] });
const toolUse = (id: string, command: string, opts: { before?: string; parent?: string | null } = {}) =>
  insertMessage({
    type: 'assistant',
    parent: opts.parent ?? null,
    content: [...(opts.before ? [{ type: 'text', text: opts.before }] : []), { type: 'tool_use', id, name: 'Bash', input: { command } }],
  });
const toolResult = (id: string, parent: string | null = null) =>
  insertMessage({ type: 'user', parent, content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });

function ask(toolName: string, input: Record<string, unknown>, extra: { toolUseId?: string; agentId?: string } = {}) {
  void broker.request({ conversationId, projectId, toolName, input, toolUseId: extra.toolUseId ?? null, agentId: extra.agentId ?? null });
  return broker.list({ conversationId }).at(-1)!;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'acc-p9-'));
  db = openDatabase(path.join(dir, 'db.sqlite'));
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  broker = new PromptBroker(db, bus);
  explainer = new FakeExplainer();
  broker.setExplainer(explainer);
  const now = new Date().toISOString();
  projectId = Number(
    db
      .prepare("INSERT INTO projects (slug, name, rel_path, kind, container_path, discovered_at, last_seen_at, created_at, updated_at) VALUES ('alpha', 'Alpha', 'alpha', 'repo', '/workspace/alpha', ?, ?, ?, ?)")
      .run(now, now, now, now).lastInsertRowid,
  );
  const taskId = Number(
    db.prepare("INSERT INTO tasks (project_id, title, created_at, updated_at) VALUES (?, 'Speed up the build', ?, ?)").run(projectId, now, now).lastInsertRowid,
  );
  conversationId = Number(
    db
      .prepare("INSERT INTO conversations (project_id, task_id, title, cwd, created_at, updated_at) VALUES (?, ?, 'Cache cleanup', '/workspace/alpha/.claude/worktrees/speed', ?, ?)")
      .run(projectId, taskId, now, now).lastInsertRowid,
  );
  seq = 0;
});

afterEach(async () => {
  await broker.explanationsSettled();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("ACC's explanation (spec section 6.7, items 22 to 25)", () => {
  it('starts pending, then stores the explanation and tells the browser', async () => {
    const p = ask('Bash', { command: 'ls build && rm -rf build/cache', description: 'List the build files' });
    expect(p.explanation).toEqual({ state: 'pending', explanation: null, error: null });

    await broker.explanationsSettled();
    expect(broker.get(p.id)!.explanation).toEqual({ state: 'ready', explanation: EXPLANATION, error: null });
    expect(events.filter((e) => e.type === 'prompt.updated').map((e) => e.data)).toEqual([{ promptId: p.id, explanation: 'ready' }]);
    // The explainer received the agent's description and the working folder.
    expect(explainer.calls).toEqual([
      {
        toolName: 'Bash',
        input: { command: 'ls build && rm -rf build/cache', description: 'List the build files' },
        description: 'List the build files',
        cwd: '/workspace/alpha/.claude/worktrees/speed',
      },
    ]);
    const row = db.prepare('SELECT explanation_model, explanation_input_tokens, explanation_output_tokens FROM prompts WHERE id = ?').get(p.id);
    expect(row).toEqual({ explanation_model: 'claude-haiku-4-5', explanation_input_tokens: 120, explanation_output_tokens: 60 });
  });

  it('shows the stored explanation on a reload without a second call (item 25)', async () => {
    const p = ask('Bash', { command: 'npm test' });
    await broker.explanationsSettled();
    broker.get(p.id);
    broker.list();
    broker.get(p.id);
    expect(explainer.calls).toHaveLength(1);
  });

  it('says why it failed, and the prompt still takes an answer (item 24)', async () => {
    explainer.fail = 'No Vertex project is set, so ACC cannot call Claude.';
    const p = ask('Bash', { command: 'npm test' });
    await broker.explanationsSettled();
    expect(broker.get(p.id)!.explanation).toEqual({ state: 'failed', explanation: null, error: 'No Vertex project is set, so ACC cannot call Claude.' });
    expect(broker.answer(p.id, { decision: 'allow_once' }).status).toBe('allowed');
  });

  it('lets Dave answer before the explanation arrives', async () => {
    explainer.hang = true;
    vi.useFakeTimers();
    const p = ask('Bash', { command: 'npm test' });
    expect(broker.answer(p.id, { decision: 'allow_once' }).status).toBe('allowed');
    // A call that never returns becomes a failure after the time limit.
    await vi.advanceTimersByTimeAsync(EXPLAIN_TIMEOUT_MS + 10);
    await broker.explanationsSettled();
    expect(broker.get(p.id)!.explanation!.state).toBe('failed');
    expect(broker.get(p.id)!.explanation!.error).toMatch(/within 60 seconds/);
  });

  it('explains a tool other than Bash, with no agent description', async () => {
    const p = ask('WebFetch', { url: 'https://example.com', prompt: 'Read it' });
    await broker.explanationsSettled();
    expect(explainer.calls[0]!.description).toBeNull();
    expect(broker.get(p.id)!.explanation!.state).toBe('ready');
  });

  it('leaves out questions and plan approvals', () => {
    const q = ask('AskUserQuestion', { questions: [{ question: 'Which?', header: 'H', options: [], multiSelect: false }] });
    const plan = ask('ExitPlanMode', { plan: '1. Do it.' });
    expect(q.explanation!.state).toBe('none');
    expect(plan.explanation!.state).toBe('none');
    expect(explainer.calls).toHaveLength(0);
  });

  it('carries no explanation when no explainer is set', () => {
    broker.setExplainer(null);
    expect(ask('Bash', { command: 'npm test' }).explanation!.state).toBe('none');
  });

  it('explains an outside prompt with its own folder', async () => {
    const id = broker.requestOutside({
      projectId,
      toolName: 'Bash',
      input: { command: 'git status', description: 'Show the status' },
      sessionId: 'session-0001',
      cwd: '/workspaces/alpha',
      transcriptPath: null,
      location: 'container',
    });
    await broker.explanationsSettled();
    expect(explainer.calls[0]!.cwd).toBe('/workspaces/alpha');
    expect(broker.get(id)!.explanation!.state).toBe('ready');
  });

  it('after a restart, retries an open pending prompt and fails a closed one', async () => {
    explainer.hang = true;
    const open = broker.requestOutside({ projectId, toolName: 'Bash', input: { command: 'ls' }, sessionId: 'session-0002', cwd: '/w', transcriptPath: null, location: 'host' });
    const closed = ask('Bash', { command: 'pwd' });
    db.prepare("UPDATE prompts SET status = 'cancelled' WHERE id = ?").run(closed.id);

    const restarted = new PromptBroker(db, bus);
    const fresh = new FakeExplainer();
    restarted.setExplainer(fresh);
    restarted.resumeExplanations();
    await restarted.explanationsSettled();
    expect(fresh.calls.map((c) => c.input)).toEqual([{ command: 'ls' }]);
    expect(restarted.get(open)!.explanation!.state).toBe('ready');
    expect(restarted.get(closed.id)!.explanation).toEqual({ state: 'failed', explanation: null, error: 'ACC restarted before the explanation arrived.' });
    // The first broker's hung calls must not keep afterEach waiting.
    (broker as unknown as { explaining: Set<unknown> }).explaining.clear();
  });
});

describe('why the agent asks, in an ACC session (spec section 6.7, items 26 and 27)', () => {
  it("shows the task's title and the agent's words since Dave's last message", () => {
    dave('Clean up the old cache.');
    said('Earlier turn text that must not show.');
    dave('Now make the build faster.');
    said('The build reads a stale cache.');
    toolUse('t0', 'ls build', { before: 'First I look at the folder.' });
    toolResult('t0');
    toolUse('t1', 'rm -rf build/cache', { before: 'The cache is stale, so I delete it.' });
    const p = ask('Bash', { command: 'rm -rf build/cache' }, { toolUseId: 't1' });
    expect(p.context).toEqual({
      title: { kind: 'task', text: 'Speed up the build' },
      lastWords: 'The build reads a stale cache.\n\nFirst I look at the folder.\n\nThe cache is stale, so I delete it.',
      lastWordsClipped: false,
      lastWordsState: 'said',
      unreadableReason: null,
    });
  });

  it("uses the conversation's title when there is no task", () => {
    db.prepare('UPDATE conversations SET task_id = NULL WHERE id = ?').run(conversationId);
    expect(ask('Bash', { command: 'ls' }).context!.title).toEqual({ kind: 'conversation', text: 'Cache cleanup' });
  });

  it('says when the agent gave no reason (item 26.4)', () => {
    dave('Go.');
    toolUse('t1', 'ls');
    const c = ask('Bash', { command: 'ls' }, { toolUseId: 't1' }).context!;
    expect(c.lastWordsState).toBe('silent');
    expect(c.lastWords).toBeNull();
  });

  it("reads a helper's own words, not the lead's (item 26.2)", () => {
    dave('Review the build.');
    said('I will ask a helper.');
    insertMessage({ type: 'assistant', content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { prompt: 'Check the cache' } }] });
    insertMessage({ type: 'user', parent: 'task-1', content: [{ type: 'text', text: 'Check the cache' }] });
    said('The cache holds 2 GB of old files.', 'task-1');
    said('The lead keeps talking meanwhile.');
    toolUse('h1', 'du -sh build/cache', { parent: 'task-1', before: 'I measure it.' });
    const p = ask('Bash', { command: 'du -sh build/cache' }, { toolUseId: 'h1', agentId: 'agent-1' });
    expect(p.context!.lastWords).toBe('The cache holds 2 GB of old files.\n\nI measure it.');
  });

  it('keeps about the last 1,500 characters, word by word', () => {
    dave('Go.');
    said(`START ${'word '.repeat(600)}END`);
    toolUse('t1', 'ls');
    const c = ask('Bash', { command: 'ls' }, { toolUseId: 't1' }).context!;
    expect(c.lastWordsClipped).toBe(true);
    expect(c.lastWords!.length).toBeLessThanOrEqual(LAST_WORDS_CHARS);
    expect(c.lastWords!.endsWith('END')).toBe(true);
    expect(c.lastWords!.startsWith('word')).toBe(true);
  });

  it('reads the latest words when the tool call is not stored yet', () => {
    dave('Go.');
    said('I run the tests now.');
    expect(ask('Bash', { command: 'npm test' }, { toolUseId: 'not-stored' }).context!.lastWords).toBe('I run the tests now.');
  });

  it('gives a closed prompt no context', () => {
    const p = ask('Bash', { command: 'ls' });
    broker.answer(p.id, { decision: 'allow_once' });
    expect(broker.get(p.id)!.context).toBeUndefined();
  });
});

describe('why the agent asks, in an outside session (spec section 6.7, item 26.3)', () => {
  let roots: { container: string; host: string };
  const line = (rec: unknown) => JSON.stringify(rec);

  beforeEach(() => {
    roots = { container: path.join(dir, 'volume-projects'), host: path.join(dir, 'host-projects') };
    broker.setTranscriptRoots(roots);
  });

  function writeTranscript(root: string, folder: string, session: string, records: unknown[]): void {
    mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, folder, `${session}.jsonl`), `${records.map(line).join('\n')}\n`);
  }

  const outside = (transcriptPath: string | null, location: 'container' | 'host', input: Record<string, unknown> = { command: 'npm run lint' }) =>
    broker.get(broker.requestOutside({ projectId, toolName: 'Bash', input, sessionId: 'session-0003', cwd: '/workspaces/alpha', transcriptPath, location }))!.context!;

  it("reads the agent's last words from a dev container's transcript", () => {
    writeTranscript(roots.container, '-workspaces-alpha', 'session-0003', [
      { type: 'user', message: { role: 'user', content: 'Fix the lint errors.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'I check the lint output first.' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'npm run lint' } }] } },
      { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'A sidechain line.' }] } },
    ]);
    const c = outside('/home/vscode/.claude/projects/-workspaces-alpha/session-0003.jsonl', 'container');
    expect(c).toEqual({ title: null, lastWords: 'I check the lint output first.', lastWordsClipped: false, lastWordsState: 'said', unreadableReason: null });
  });

  it("reads a Windows host path under the host's projects folder", () => {
    writeTranscript(roots.host, 'C--Users-dave-workspace-alpha', 'session-0003', [
      { type: 'user', message: { role: 'user', content: 'Lint it.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Running the linter.' }, { type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'npm run lint' } }] } },
    ]);
    const c = outside('C:\\Users\\dave\\.claude\\projects\\C--Users-dave-workspace-alpha\\session-0003.jsonl', 'host');
    expect(c.lastWords).toBe('Running the linter.');
  });

  it('matches the call by its input, not only its name', () => {
    writeTranscript(roots.container, 'f', 'session-0003', [
      { type: 'user', message: { role: 'user', content: 'Go.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Lint first.' }, { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'npm run lint' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Then the tests.' }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'npm test' } }] } },
    ]);
    expect(outside('/home/vscode/.claude/projects/f/session-0003.jsonl', 'container', { command: 'npm run lint' }).lastWords).toBe('Lint first.');
  });

  it("says so when ACC can't read the transcript", () => {
    const missing = outside('/home/vscode/.claude/projects/f/session-0003.jsonl', 'container');
    expect(missing.lastWordsState).toBe('unreadable');
    expect(missing.unreadableReason).toMatch(/can't find/);
    expect(outside(null, 'container').lastWordsState).toBe('unreadable');
  });

  it('never leaves the projects folder', () => {
    const r = { container: '/v', host: '/h' };
    expect(resolveTranscript('/home/vscode/.claude/projects/../../etc/passwd.jsonl', 'container', r)).toHaveProperty('reason');
    expect(resolveTranscript('/home/vscode/.claude/projects/../x.jsonl', 'container', r)).toHaveProperty('reason');
    expect(resolveTranscript('/etc/passwd', 'container', r)).toHaveProperty('reason');
    expect(resolveTranscript('/home/vscode/.claude/projects/f/s.jsonl', 'host', { container: '/v', host: null })).toHaveProperty('reason');
    expect(resolveTranscript('/home/vscode/.claude/projects/f/s.jsonl', 'container', r)).toEqual({ path: path.join('/v', 'f', 's.jsonl') });
  });
});

describe('the explainer (spec section 6.7, item 23)', () => {
  it("sends the tool, the input, the folder, and the agent's description as data", () => {
    const msg = explainUserMessage({ toolName: 'Bash', input: { command: 'ls' }, description: 'List files', cwd: '/w' });
    expect(msg).toContain('<tool_name>Bash</tool_name>');
    expect(msg).toContain('<working_folder>/w</working_folder>');
    expect(msg).toContain('"command": "ls"');
    expect(msg).toContain('List files');
  });

  it('cuts a long input', () => {
    const msg = explainUserMessage({ toolName: 'Write', input: { content: 'x'.repeat(MAX_INPUT_CHARS * 2) }, description: null, cwd: null });
    expect(msg.length).toBeLessThan(MAX_INPUT_CHARS + 1000);
    expect(msg).toContain('more characters left out');
    expect(msg).toContain('(The agent gave no description.)');
  });

  it('checks the tool input that the model returns', () => {
    expect(checkExplanation({ does: ' Lists. ', changes: 'Nothing.', risks: '', mismatch: 7 })).toEqual({ does: 'Lists.', changes: 'Nothing.', risks: '', mismatch: '' });
    expect(() => checkExplanation({ changes: 'x' })).toThrow(/what the call does/);
  });

  it("takes only Bash's description as the agent's own (item 22)", () => {
    expect(agentDescription('Bash', { command: 'ls', description: ' List ' })).toBe('List');
    expect(agentDescription('mcp__x__y', { description: 'A field' })).toBeNull();
    expect(agentDescription('Bash', { command: 'ls' })).toBeNull();
  });

  it('calls the structured caller with the Haiku model', async () => {
    const call = vi.fn().mockResolvedValue({ input: EXPLANATION, model: 'claude-haiku-4-5', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 });
    const ex = new VertexPromptExplainer({ caller: { call } as unknown as StructuredCaller, model: () => 'claude-haiku-4-5' });
    const out = await ex.explain({ toolName: 'Bash', input: { command: 'ls' }, description: null, cwd: null });
    expect(out.explanation).toEqual(EXPLANATION);
    expect(call.mock.calls[0]![0]).toMatchObject({ model: 'claude-haiku-4-5', tool: { name: 'record_explanation' } });
  });
});
