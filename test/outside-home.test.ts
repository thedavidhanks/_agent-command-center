// Outside conversations on Home (spec section 6.16, item 1.7). Every record
// here is synthetic. Host records sit in the fixture's host folder, and dev
// container records sit in the shared volume folder.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { OutsideList, OutsideTranscript } from '../src/shared/history.js';
import { encodeRecordFolderName } from '../src/server/claude-records.js';
import { readRecordTail, readRecordWindow } from '../src/server/history/records.js';
import { RuntimeClaudeStorage } from '../src/server/history/runtime-storage.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { fakeSdk } from './helpers/fake-sdk.js';
import { appendTurns, localShell, writeRecord } from './helpers/history-fixture.js';
import { addProjects } from './helpers/add-projects.js';

const RECENT = 'a1a1a1a1-1111-4111-8111-111111111111';
const OLD = 'a2a2a2a2-2222-4222-8222-222222222222';
const BOX = 'c3c3c3c3-3333-4333-8333-333333333333';
const LIVE = 'c4c4c4c4-4444-4444-8444-444444444444';
const SDK = 'd5d5d5d5-5555-4555-8555-555555555555';
const HANDLE: RuntimeHandle = { container: 'acc-test-demo', remoteUser: 'vscode', workdir: '/workspaces/demo', arch: 'x64', libc: 'glibc', kind: 'acc' };
const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000);

describe('outside conversations for Home', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let volume: string;
  let demoId: number;
  let otherId: number;
  const hostFolder = encodeRecordFolderName(`${HOST_ROOT}\\demo`);

  beforeEach(async () => {
    f = makeFixture();
    f.write('demo/CLAUDE.md', '# Demo');
    f.write('other/CLAUDE.md', '# Other');
    const runtimeClaude = path.join(f.root, 'volume');
    volume = path.join(runtimeClaude, 'projects');
    mkdirSync(volume, { recursive: true });
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: fakeSdk().queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null }),
      },
      history: { volumeRoot: volume, storageFor: () => new RuntimeClaudeStorage(localShell(runtimeClaude)) },
    });
    app = await buildApp(ctx);
    await addProjects(ctx, ['demo', 'other']);
    demoId = ctx.store.getByRelPath('demo')!.id;
    otherId = ctx.store.getByRelPath('other')!.id;
  });

  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const recent = async (): Promise<OutsideList> => {
    const res = await app.inject({ method: 'GET', url: '/api/outside-conversations' });
    expect(res.statusCode).toBe(200);
    return res.json() as OutsideList;
  };

  it('lists the last 7 days of outside conversations in every project, newest first', async () => {
    writeRecord(f.records, hostFolder, { sessionId: RECENT, cwd: `${HOST_ROOT}\\demo`, turns: [{ user: 'host question', assistant: 'host answer' }] }, hoursAgo(30));
    writeRecord(f.records, hostFolder, { sessionId: OLD, cwd: `${HOST_ROOT}\\demo`, turns: [{ user: 'old question', assistant: 'old answer' }] }, hoursAgo(8 * 24));
    writeRecord(volume, '-workspaces-other', { sessionId: BOX, cwd: '/workspaces/other', turns: [{ user: 'box question', assistant: 'box answer' }], entrypoint: 'claude-vscode' }, hoursAgo(2));
    writeRecord(volume, '-workspaces-demo', { sessionId: LIVE, cwd: '/workspaces/demo', turns: [{ user: 'first', assistant: 'one' }, { user: 'second', assistant: 'two' }] }, new Date());
    // ACC's own SDK sessions stay out.
    writeRecord(volume, '-workspaces-demo', { sessionId: SDK, cwd: '/workspaces/demo', turns: [{ user: 'sdk', assistant: 'ok' }], entrypoint: 'sdk-ts' }, hoursAgo(1));

    const l = await recent();
    expect(l.days).toBe(7);
    expect(l.conversations.map((c) => [c.projectId, c.source, c.sessionId])).toEqual([
      [demoId, 'container', LIVE],
      [otherId, 'container', BOX],
      [demoId, 'host', RECENT],
    ]);
    const live = l.conversations[0]!;
    expect(live.live).toBe(true);
    expect(live.projectName).toBe('demo');
    expect(live.firstPrompt).toBe('first');
    expect(live.latest).toEqual({ who: 'agent', text: 'two' });
    expect(l.conversations[1]!.live).toBe(false);
  });

  it('names the open outside prompts of each conversation', async () => {
    writeRecord(volume, '-workspaces-demo', { sessionId: LIVE, cwd: '/workspaces/demo', turns: [{ user: 'q', assistant: 'a' }] }, new Date());
    const r = ctx.db
      .prepare("INSERT INTO prompts (source, kind, outside_session_id, status, created_at) VALUES ('outside', 'permission', ?, 'open', ?)")
      .run(LIVE, new Date().toISOString());
    ctx.db
      .prepare("INSERT INTO prompts (source, kind, outside_session_id, status, created_at) VALUES ('outside', 'permission', ?, 'allowed', ?)")
      .run(LIVE, new Date().toISOString());
    // A prompt whose hook gave up keeps its alert open, so it still belongs to the conversation.
    const gaveUp = ctx.db
      .prepare("INSERT INTO prompts (source, kind, outside_session_id, status, created_at) VALUES ('outside', 'permission', ?, 'answer_in_vscode', ?)")
      .run(LIVE, new Date().toISOString());
    const l = await recent();
    expect(l.conversations[0]!.openPromptIds).toEqual([Number(r.lastInsertRowid), Number(gaveUp.lastInsertRowid)]);
  });

  it('leaves out a conversation that Dave already continued in ACC', async () => {
    writeRecord(volume, '-workspaces-demo', { sessionId: BOX, cwd: '/workspaces/demo', turns: [{ user: 'q', assistant: 'a' }] }, hoursAgo(1));
    const res = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'container', sessionId: BOX } });
    expect(res.statusCode).toBe(201);
    expect((await recent()).conversations).toEqual([]);
  });

  it('returns one conversation as read-only messages', async () => {
    const file = writeRecord(volume, '-workspaces-demo', { sessionId: BOX, cwd: '/workspaces/demo', turns: [{ user: 'hello there', assistant: 'hi back' }], toolCall: true }, hoursAgo(1));
    const res = await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history/container/${BOX}/messages` });
    expect(res.statusCode).toBe(200);
    const t = res.json() as OutsideTranscript;
    expect(t.entry.sessionId).toBe(BOX);
    expect(t.truncated).toBe(false);
    const ids = t.messages.map((m) => m.id);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    expect(t.messages[0]).toMatchObject({ origin: 'dave', type: 'user' });
    expect(t.messages.some((m) => m.type === 'assistant')).toBe(true);

    // The IDs stay the same when the record grows, so the chat keeps its entries.
    appendTurns(file, { sessionId: BOX, cwd: '/workspaces/demo', turns: [{ user: 'one more', assistant: 'sure' }] }, hoursAgo(1));
    const again = (await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history/container/${BOX}/messages` })).json() as OutsideTranscript;
    expect(again.messages.slice(0, ids.length).map((m) => m.id)).toEqual(ids);
    expect(again.messages.length).toBeGreaterThan(ids.length);
  });

  it('reads only the end of a very long record and says so', () => {
    const file = writeRecord(volume, '-workspaces-demo', { sessionId: BOX, cwd: '/workspaces/demo', turns: Array.from({ length: 50 }, (_, i) => ({ user: `q${i}`, assistant: 'x'.repeat(200) })) });
    const whole = readRecordWindow(file, 10_000_000);
    expect(whole.start).toBe(0);
    const end = readRecordWindow(file, 2_000);
    expect(end.start).toBeGreaterThan(0);
    // The window starts at a whole line, which parses on its own.
    expect(() => JSON.parse(end.text.split('\n')[0]!)).not.toThrow();
    expect(whole.text.endsWith(end.text)).toBe(true);
  });

  it('answers 404 for an unknown record and 400 for a bad source', async () => {
    const missing = await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history/container/${OLD}/messages` });
    expect(missing.statusCode).toBe(404);
    const wrongProject = await app.inject({ method: 'GET', url: `/api/projects/9999/history/host/${OLD}/messages` });
    expect(wrongProject.statusCode).toBe(404);
    const bad = await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history/disk/${OLD}/messages` });
    expect(bad.statusCode).toBe(400);
  });
});

describe('readRecordTail', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });
  afterEach(() => f.cleanup());

  it('finds the newest typed prompt or agent text, skipping tool lines', () => {
    const file = writeRecord(f.records, 'x', { sessionId: RECENT, cwd: '/w', turns: [{ user: 'first', assistant: 'one' }, { user: 'last prompt', assistant: '' }], toolCall: true, title: 'A title' });
    const tail = readRecordTail(file);
    expect(tail.latest).toEqual({ who: 'dave', text: 'last prompt' });
    expect(tail.title).toBe('A title');
  });

  it('gives nothing for a missing file', () => {
    expect(readRecordTail(path.join(f.root, 'nope.jsonl'))).toEqual({ latest: null, title: null });
  });
});
