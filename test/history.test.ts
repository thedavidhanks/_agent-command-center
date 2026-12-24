// Host conversations and the VS Code handoff (milestone M11, spec section 6.15).
// Every record here is synthetic. The runtime's Claude storage is a temp
// folder that the real storage scripts reach through a local shell.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { HistoryList, VscodeHandoff } from '../src/shared/history.js';
import type { Conversation, ConversationMessage } from '../src/shared/sessions.js';
import { encodeRecordFolderName } from '../src/server/claude-records.js';
import { liveReasons } from '../src/server/history/live.js';
import { completeLines, recordLinesToMessages, summarizeRecord } from '../src/server/history/records.js';
import { RuntimeClaudeStorage } from '../src/server/history/runtime-storage.js';
import { attachedContainerLink, devContainerLink, hostPathToUriPath } from '../src/server/history/vscode-links.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { fakeSdk, msg, until, type FakeSdk } from './helpers/fake-sdk.js';
import { appendTurns, localShell, recordLines, setMtime, writeRecord } from './helpers/history-fixture.js';
import { addProjects } from './helpers/add-projects.js';

const HOST_ID = 'a1a1a1a1-1111-4111-8111-111111111111';
const HOST_OLD_ID = 'a2a2a2a2-2222-4222-8222-222222222222';
const CONTAINER_ID = 'c3c3c3c3-3333-4333-8333-333333333333';
const SDK_ID = 'd4d4d4d4-4444-4444-8444-444444444444';
const ACC_ID = 'e5e5e5e5-5555-4555-8555-555555555555';
const NESTED_ID = 'f6f6f6f6-6666-4666-8666-666666666666';
const HOST_DEMO = `${HOST_ROOT}\\demo`;
const HANDLE: RuntimeHandle = { container: 'acc-test-demo', remoteUser: 'vscode', workdir: '/workspaces/demo', arch: 'x64', libc: 'glibc', kind: 'acc' };

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const hours = (n: number) => new Date(Date.now() - n * 3600_000);

describe('history records', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });
  afterEach(() => f.cleanup());

  it('summarizes a record with the first typed prompt, title, entrypoint, and start time', () => {
    const file = writeRecord(f.records, 'x', {
      sessionId: HOST_ID,
      cwd: HOST_DEMO,
      turns: [{ user: 'Plan a trip to Lisbon', assistant: 'Sure.' }],
      ideNoise: true,
      toolCall: true,
      title: 'Lisbon trip',
      entrypoint: 'claude-vscode',
      startedAt: new Date('2026-12-01T10:00:00Z'),
    });
    const s = summarizeRecord(file)!;
    expect(s.sessionId).toBe(HOST_ID);
    expect(s.firstPrompt).toBe('Plan a trip to Lisbon');
    expect(s.title).toBe('Lisbon trip');
    expect(s.entrypoint).toBe('claude-vscode');
    expect(s.cwd).toBe(HOST_DEMO);
    expect(s.startedAt).toBe('2026-12-01T10:00:01.000Z');
  });

  it('turns record lines into SDK-shaped messages and skips helpers and meta lines', () => {
    const lines = recordLines({
      sessionId: HOST_ID,
      cwd: HOST_DEMO,
      turns: [
        { user: 'first', assistant: 'one' },
        { user: 'second', assistant: 'two' },
      ],
      ideNoise: true,
      toolCall: true,
      sidechain: true,
    });
    const m = recordLinesToMessages(lines, 'host');
    expect(m.map((x) => `${x.origin}:${x.type}`)).toEqual(['dave:user', 'sdk:assistant', 'sdk:user', 'sdk:assistant', 'dave:user', 'sdk:assistant']);
    expect(m[0]!.content).toMatchObject({ type: 'user', parent_tool_use_id: null, session_id: HOST_ID, acc_import: { source: 'host' } });
    expect(m[0]!.sdkUuid).toBeTruthy();
  });

  it('keeps an incomplete last line for the next read', () => {
    const r = completeLines('{"a":1}\n{"b":2}\n{"c":');
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(r.consumedBytes).toBe(16);
  });

  it('applies the live rule of spec 6.15, item 4', () => {
    expect(liveReasons({ ageMs: 60_000, openOutsidePrompts: 0 })).toHaveLength(1);
    expect(liveReasons({ ageMs: 11 * 60_000, openOutsidePrompts: 0 })).toEqual([]);
    expect(liveReasons({ ageMs: 11 * 60_000, openOutsidePrompts: 1 })[0]).toMatch(/waiting in the hook/);
    expect(liveReasons({ ageMs: 60_000, changedSinceHandoff: false, openOutsidePrompts: 0 })).toEqual([]);
    expect(liveReasons({ ageMs: null, openOutsidePrompts: 0, probeReasons: ['The hook waits.'] })).toEqual(['The hook waits.']);
  });
});

describe('vscode links (spike 8)', () => {
  const decode = (url: string, prefix: string) => {
    const rest = url.slice(prefix.length);
    const hex = rest.slice(0, rest.indexOf('/'));
    return { json: Buffer.from(hex, 'hex').toString('utf8'), path: rest.slice(hex.length) };
  };

  it('builds the dev container link from hex-encoded JSON with the host path', () => {
    const l = devContainerLink({ hostPath: 'c:\\Users\\example\\workspace\\demo', folder: '/workspaces/demo/.claude/worktrees/fix 1', containerName: 'vsc-demo' });
    const d = decode(l.url, 'vscode://vscode-remote/dev-container+');
    expect(JSON.parse(d.json)).toEqual({
      hostPath: 'c:\\Users\\example\\workspace\\demo',
      configFile: { $mid: 1, path: '/c:/Users/example/workspace/demo/.devcontainer/devcontainer.json', scheme: 'file' },
    });
    expect(d.path).toBe('/workspaces/demo/.claude/worktrees/fix%201');
    expect(decode(l.alternateUrl!, 'vscode://vscode-remote/dev-container+').json).toBe('c:\\Users\\example\\workspace\\demo');
    expect(l.verified).toBe(false);
    expect(l.note).toBe('This link format has not been tested on your machines yet.');
  });

  it('builds the attached container link with the leading slash', () => {
    const l = attachedContainerLink({ containerName: 'acc-demo', folder: '/workspaces/demo' });
    const d = decode(l.url, 'vscode://vscode-remote/attached-container+');
    expect(JSON.parse(d.json)).toEqual({ containerName: '/acc-demo' });
    expect(d.path).toBe('/workspaces/demo');
    expect(l.containerName).toBe('acc-demo');
  });

  it('turns host paths into file URI paths', () => {
    expect(hostPathToUriPath('C:\\Users\\example\\x\\')).toBe('/c:/Users/example/x');
    expect(hostPathToUriPath('/Users/dave/workspace/x')).toBe('/Users/dave/workspace/x');
  });
});

describe('history service', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let sdk: FakeSdk;
  let events: ServerEvent[];
  let volume: string;
  let runtimeClaude: string;
  let demoId: number;
  let calls: string[][];

  beforeEach(async () => {
    f = makeFixture();
    f.write('demo/CLAUDE.md', '# Demo');
    f.write('demo/sub/CLAUDE.md', '# Nested');
    // The shared claude-code-config volume. ACC sees its projects folder, and
    // the runtime sees the same folder as its own Claude storage.
    runtimeClaude = path.join(f.root, 'volume');
    volume = path.join(runtimeClaude, 'projects');
    mkdirSync(volume, { recursive: true });
    sdk = fakeSdk();
    events = [];
    calls = [];
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null }),
      },
      history: {
        volumeRoot: volume,
        storageFor: () => new RuntimeClaudeStorage(localShell(runtimeClaude, calls)),
        claudeBinaryPath: '/tmp/acc/claude-test',
      },
    });
    app = await buildApp(ctx);
    ctx.bus.subscribe((e) => events.push(e));
    await addProjects(ctx, ['demo', 'demo/sub']);
    demoId = ctx.store.getByRelPath('demo')!.id;
  });

  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const hostFolder = encodeRecordFolderName(HOST_DEMO);
  const writeHost = (sessionId: string, user: string, mtime: Date, extra: Partial<Parameters<typeof writeRecord>[2]> = {}) =>
    writeRecord(f.records, hostFolder, { sessionId, cwd: HOST_DEMO, turns: [{ user, assistant: `answer to ${user}` }], ...extra }, mtime);

  const list = async (): Promise<HistoryList> => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history` });
    expect(res.statusCode).toBe(200);
    return res.json() as HistoryList;
  };

  describe('listing', () => {
    it('lists host conversations by date with their first prompt', async () => {
      writeHost(HOST_OLD_ID, 'older question', hours(48));
      writeHost(HOST_ID, 'newer question', hours(2));
      // A folder with the same name but another cwd is not confirmed (spec 6.2, item 4.3).
      writeRecord(f.records, 'c--Users-example-workspace-demo-other', { sessionId: SDK_ID, cwd: `${HOST_ROOT}\\demo-other`, turns: [{ user: 'x', assistant: 'y' }] });
      const l = await list();
      expect(l.hostAvailable).toBe(true);
      expect(l.conversations.map((c) => [c.source, c.sessionId, c.firstPrompt])).toEqual([
        ['host', HOST_ID, 'newer question'],
        ['host', HOST_OLD_ID, 'older question'],
      ]);
      expect(l.conversations[0]!.live).toBe(false);
    });

    it('lists dev container conversations from the shared volume and maps them by container folder', async () => {
      writeRecord(volume, '-workspaces-demo', { sessionId: CONTAINER_ID, cwd: '/workspaces/demo', turns: [{ user: 'from vs code', assistant: 'ok' }], entrypoint: 'claude-vscode' });
      // The nested project's folder wins for its own records.
      writeRecord(volume, '-workspaces-demo-sub', { sessionId: NESTED_ID, cwd: '/workspaces/demo/sub', turns: [{ user: 'nested', assistant: 'ok' }] });
      // ACC's own SDK sessions are left out.
      writeRecord(volume, '-workspaces-demo', { sessionId: SDK_ID, cwd: '/workspaces/demo', turns: [{ user: 'sdk', assistant: 'ok' }], entrypoint: 'sdk-ts' });
      writeRecord(volume, '-workspaces-demo', { sessionId: ACC_ID, cwd: '/workspaces/demo', turns: [{ user: 'acc', assistant: 'ok' }], entrypoint: 'cli' });
      const c = ctx.sessions.create({ projectId: demoId });
      ctx.sessions.store.update(c.id, { sdkSessionId: ACC_ID });
      // A different project whose path only starts with the same text.
      writeRecord(volume, '-workspaces-demo-other', { sessionId: HOST_OLD_ID, cwd: '/workspaces/demo-other', turns: [{ user: 'other', assistant: 'ok' }] });

      const l = await list();
      expect(l.conversations.map((x) => [x.source, x.sessionId])).toEqual([['container', CONTAINER_ID]]);
      expect(l.conversations[0]!.entrypoint).toBe('claude-vscode');
      expect(l.conversations[0]!.sharedPath).toBe(false);

      const nestedId = ctx.store.getByRelPath('demo/sub')!.id;
      const nested = (await app.inject({ method: 'GET', url: `/api/projects/${nestedId}/history` })).json() as HistoryList;
      expect(nested.conversations.map((x) => x.sessionId)).toEqual([NESTED_ID]);

      const withSdk = (await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history?includeSdk=1` })).json() as HistoryList;
      expect(withSdk.conversations.map((x) => x.sessionId).sort()).toEqual([CONTAINER_ID, SDK_ID].sort());
    });

    it('marks a conversation live when its record changed recently or a hook prompt waits', async () => {
      writeHost(HOST_ID, 'recent', new Date(Date.now() - 2 * 60_000));
      writeHost(HOST_OLD_ID, 'old', hours(5));
      ctx.db
        .prepare("INSERT INTO prompts (source, kind, outside_session_id, status, created_at) VALUES ('outside', 'permission', ?, 'open', ?)")
        .run(HOST_OLD_ID, new Date().toISOString());
      const l = await list();
      const byId = new Map(l.conversations.map((c) => [c.sessionId, c]));
      expect(byId.get(HOST_ID)!.live).toBe(true);
      expect(byId.get(HOST_ID)!.liveReasons[0]).toMatch(/changed about 2 minutes ago/);
      expect(byId.get(HOST_OLD_ID)!.live).toBe(true);
      expect(byId.get(HOST_OLD_ID)!.liveReasons[0]).toMatch(/waiting in the hook/);
    });
  });

  describe('continuing a conversation', () => {
    it('warns before continuing a live conversation', async () => {
      writeHost(HOST_ID, 'still open', new Date(Date.now() - 60_000));
      const res = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: HOST_ID } });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'live', needsConfirmation: true });
      expect(ctx.sessions.list({ projectId: demoId })).toHaveLength(0);
      const ok = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: HOST_ID, confirmLive: true } });
      expect(ok.statusCode).toBe(201);
    });

    it('copies a host record into the runtime under its encoded folder, imports it, and resumes the same session', async () => {
      const hostFile = writeHost(HOST_ID, 'Plan the garden', hours(3), { toolCall: true, title: 'Garden plan' });
      const before = sha(hostFile);
      const res = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: HOST_ID } });
      expect(res.statusCode).toBe(201);
      const body = res.json() as { conversation: Conversation; copied: boolean; imported: number; runtimeRecordPath: string };
      // The runtime works in /workspaces/demo, so the folder is -workspaces-demo.
      const copy = path.join(volume, '-workspaces-demo', `${HOST_ID}.jsonl`);
      expect(body.copied).toBe(true);
      expect(body.runtimeRecordPath).toBe(copy);
      expect(readFileSync(copy, 'utf8')).toBe(readFileSync(hostFile, 'utf8'));
      // The host copy stays unchanged (spec 6.15, item 3).
      expect(sha(hostFile)).toBe(before);
      // No temporary file stays behind.
      expect(existsSync(path.join(volume, '-workspaces-demo'))).toBe(true);
      expect(readdirSync(path.join(volume, '-workspaces-demo'))).toEqual([`${HOST_ID}.jsonl`]);

      const c = body.conversation;
      expect(c.origin).toBe('imported');
      expect(c.sdkSessionId).toBe(HOST_ID);
      expect(c.cwd).toBe('/workspaces/demo');
      expect(c.title).toBe('Garden plan');
      expect(c.firstPrompt).toBe('Plan the garden');
      expect(c.canResume).toBe(true);
      expect(body.imported).toBe(4);
      const stored = ctx.sessions.messages(c.id);
      expect(stored.map((m) => `${m.origin}:${m.type}`)).toEqual(['dave:user', 'sdk:assistant', 'sdk:user', 'sdk:assistant', 'acc:acc_note']);
      expect(events.some((e) => e.type === 'conversation.history_imported')).toBe(true);
      expect(ctx.history.store.get(c.id)).toMatchObject({ source: 'host', copied: true, importedMessages: 4 });

      // The list now links the record to the ACC conversation.
      expect((await list()).conversations[0]!.continuedConversationId).toBe(c.id);
      // A second continue returns the same conversation.
      const again = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: HOST_ID } });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ alreadyContinued: true, conversation: { id: c.id } });

      // The next message resumes the same session ID through the session manager.
      const send = await app.inject({ method: 'POST', url: `/api/conversations/${c.id}/messages`, payload: { text: 'What did we plan?' } });
      expect(send.statusCode).toBe(202);
      const q = await sdk.next();
      expect(q.options.resume).toBe(HOST_ID);
      expect(q.options.cwd).toBe('/workspaces/demo');
      expect(await q.nextUser()).toBe('What did we plan?');
    });

    it('resumes a dev container record in place without a copy', async () => {
      const file = writeRecord(volume, '-workspaces-demo', { sessionId: CONTAINER_ID, cwd: '/workspaces/demo', turns: [{ user: 'from vs code', assistant: 'ok' }] });
      const before = sha(file);
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${demoId}/history/continue`,
        payload: { source: 'container', sessionId: CONTAINER_ID, message: 'carry on' },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json() as { conversation: Conversation; copied: boolean; runtimeRecordPath: string };
      expect(body.copied).toBe(false);
      expect(body.runtimeRecordPath).toBe(file);
      expect(sha(file)).toBe(before);
      expect(calls.some((a) => a.join(' ').includes('cat >'))).toBe(false);
      const q = await sdk.next();
      expect(q.options.resume).toBe(CONTAINER_ID);
      expect(await q.nextUser()).toBe('carry on');
    });

    it('answers 404 for a session that the project does not hold', async () => {
      const res = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: HOST_ID } });
      expect(res.statusCode).toBe(404);
      const bad = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'host', sessionId: '../../etc/passwd' } });
      expect(bad.statusCode).toBe(400);
    });
  });

  describe('handing a conversation to VS Code and back', () => {
    const SID = 'b7b7b7b7-7777-4777-8777-777777777777';
    let runtimeRecord: string;

    /** Starts an ACC conversation whose Claude session is sess-1 and whose record sits in the runtime. */
    const startAcc = async () => {
      const c = ctx.sessions.create({ projectId: demoId });
      ctx.sessions.send(c.id, 'hello');
      const q = await sdk.next();
      await ctx.sessions.settled(c.id);
      await q.nextUser();
      q.emit(msg.init(SID));
      q.emit(msg.text('hi there', SID));
      runtimeRecord = writeRecord(volume, '-workspaces-demo', { sessionId: SID, cwd: '/workspaces/demo', turns: [{ user: 'hello', assistant: 'hi there' }] }, hours(1));
      return { id: c.id, q };
    };

    it('waits for the reply, hands off with a link and a resume command, and brings back the new part', async () => {
      const { id, q } = await startAcc();
      await until(() => ctx.sessions.get(id)!.state === 'running');
      const pending = app.inject({ method: 'POST', url: `/api/conversations/${id}/vscode`, payload: { whenBusy: 'wait' } });
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.sessions.get(id)!.state).toBe('running');
      q.emit(msg.result({ session_id: SID }));
      const res = await pending;
      expect(res.statusCode).toBe(200);
      const h = res.json() as VscodeHandoff;
      expect(h.conversation.state).toBe('in_vscode');
      expect(h.conversation.live).toBe(false);
      expect(q.closed || ctx.sessions.isLive(id) === false).toBe(true);
      expect(h.vscode.kind).toBe('attached-container');
      expect(h.vscode.folder).toBe('/workspaces/demo');
      expect(h.vscode.verified).toBe(false);
      expect(h.resumeCommand).toBe(`claude --resume ${SID}`);
      expect(h.resumeCommandFallback === null || h.resumeCommandFallback === `/tmp/acc/claude-test --resume ${SID}`).toBe(true);
      expect(events.some((e) => e.type === 'conversation.state' && e.data.conversationId === id && e.data.state === 'in_vscode')).toBe(true);
      const rec = ctx.history.store.get(id)!;
      expect(rec.runtimeRecordPath).toBe(runtimeRecord);
      expect(rec.recordOffset).toBe(readFileSync(runtimeRecord).length);

      // While in VS Code, ACC refuses messages.
      expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, payload: { text: 'x' } })).statusCode).toBe(409);
      // The handoff info stays available.
      expect((await app.inject({ method: 'GET', url: `/api/conversations/${id}/vscode` })).json()).toMatchObject({ resumeCommand: `claude --resume ${SID}` });
      // A second press returns the same handoff.
      expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/vscode` })).statusCode).toBe(200);

      // VS Code appends a turn. The record just changed, so it counts as live.
      appendTurns(runtimeRecord, { sessionId: SID, cwd: '/workspaces/demo', turns: [{ user: 'done in vs code?', assistant: 'yes, finished' }] }, new Date());
      const live = await app.inject({ method: 'POST', url: `/api/conversations/${id}/bring-back`, payload: {} });
      expect(live.statusCode).toBe(409);
      expect(live.json()).toMatchObject({ code: 'live' });

      setMtime(runtimeRecord, hours(1));
      const before = ctx.sessions.messages(id).length;
      const back = await app.inject({ method: 'POST', url: `/api/conversations/${id}/bring-back`, payload: {} });
      expect(back.statusCode).toBe(200);
      expect(back.json()).toMatchObject({ imported: 2, conversation: { state: 'idle' } });
      const added = ctx.sessions.messages(id).slice(before) as ConversationMessage[];
      expect(added.map((m) => `${m.origin}:${m.type}`)).toEqual(['dave:user', 'sdk:assistant', 'acc:acc_note']);
      expect((added[1]!.content as { acc_import: { source: string } }).acc_import.source).toBe('vscode');
      expect(ctx.history.store.get(id)!.recordOffset).toBe(readFileSync(runtimeRecord).length);

      // The next message resumes the same session ID (spec 6.15, item 9.3).
      ctx.sessions.send(id, 'continue here');
      const q2 = await sdk.next();
      expect(q2.options.resume).toBe(SID);
    });

    it('stops the reply on request and refuses while a prompt waits', async () => {
      const { id, q } = await startAcc();
      await until(() => ctx.sessions.get(id)!.state === 'running');
      void q.canUseTool('Bash', { command: 'ls' });
      await until(() => ctx.sessions.get(id)!.state === 'waiting');
      const refused = await app.inject({ method: 'POST', url: `/api/conversations/${id}/vscode`, payload: {} });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'prompt_open' });
      const stopped = await app.inject({ method: 'POST', url: `/api/conversations/${id}/vscode`, payload: { whenBusy: 'stop' } });
      expect(stopped.statusCode).toBe(200);
      expect(q.interrupts).toBeGreaterThan(0);
      expect(ctx.sessions.get(id)!.state).toBe('in_vscode');
    });

    it('refuses a conversation without a Claude session and brings back only from VS Code', async () => {
      const c = ctx.sessions.create({ projectId: demoId });
      expect((await app.inject({ method: 'POST', url: `/api/conversations/${c.id}/vscode` })).statusCode).toBe(409);
      expect((await app.inject({ method: 'POST', url: `/api/conversations/${c.id}/bring-back` })).statusCode).toBe(409);
    });

    it('builds the dev container link for a repo dev container', async () => {
      await ctx.close();
      await app.close();
      sdk = fakeSdk();
      ctx = createContext(f.config, {
        describer: new FakeDescriber(),
        sessions: {
          runtime: new StaticRuntimeProvider({ ...HANDLE, container: 'vsc-demo-1', kind: 'devcontainer' }),
          query: sdk.queryFn,
          binaries: { ensure: async () => '/tmp/acc/claude-test' },
          repoState: async () => ({ currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null }),
          ghToken: async () => ({ token: null }),
        },
        history: { volumeRoot: volume, storageFor: () => new RuntimeClaudeStorage(localShell(runtimeClaude)) },
      });
      app = await buildApp(ctx);
      await ctx.indexer.run('test');
      const { id, q } = await startAcc();
      q.emit(msg.result({ session_id: SID }));
      await until(() => ctx.sessions.get(id)!.state === 'idle');
      const h = (await app.inject({ method: 'POST', url: `/api/conversations/${id}/vscode` })).json() as VscodeHandoff;
      expect(h.vscode.kind).toBe('dev-container');
      expect(h.vscode.containerName).toBe('vsc-demo-1');
      const hex = h.vscode.url.slice('vscode://vscode-remote/dev-container+'.length).split('/')[0]!;
      expect(JSON.parse(Buffer.from(hex, 'hex').toString('utf8')).hostPath).toBe(HOST_DEMO);
    });
  });

  it('lists conversations without a task (spec 6.16, item 2)', async () => {
    const free = ctx.sessions.create({ projectId: demoId });
    ctx.db.prepare("INSERT INTO tasks (project_id, title, created_at, updated_at) VALUES (?, 't', 'now', 'now')").run(demoId);
    const taskId = (ctx.db.prepare('SELECT id FROM tasks').get() as { id: number }).id;
    ctx.sessions.create({ projectId: demoId, taskId });
    const res = await app.inject({ method: 'GET', url: `/api/conversations?projectId=${demoId}&taskId=none` });
    expect((res.json() as { conversations: Conversation[] }).conversations.map((c) => c.id)).toEqual([free.id]);
  });
});

