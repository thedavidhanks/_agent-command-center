// Tests for the phone push channel through ntfy (Phase 7, milestone M25,
// GitHub issue #1). Every push call goes to a recording fake fetch, so no
// test reaches the network. The topic and the token are invented.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchLike } from '../src/server/asana/client.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { AlertService } from '../src/server/alerts/alert-service.js';
import { openDatabase, type Db } from '../src/server/db/index.js';
import { ProjectsStore } from '../src/server/projects-store.js';
import { NtfySender, sanitizeHeaderValue, sanitizeProjectName } from '../src/server/push/sender.js';
import { buildPushMessage } from '../src/server/push/messages.js';
import { PushBatcher } from '../src/server/push/batcher.js';
import { PushService } from '../src/server/push/service.js';
import { connectPushEvents } from '../src/server/push/wiring.js';
import { EventBus } from '../src/shared/events.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { insertProject } from './helpers/alerts.js';

const TOPIC = 'acc-e2e-made-up-topic';
const TOKEN = 'tk_fakeAccPushToken0123456789';

interface PushCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

class FakePush {
  calls: PushCall[] = [];
  status = 200;
  fail = false;
  fetch: FetchLike = async (url, init = {}) => {
    this.calls.push({ url, method: init.method ?? 'GET', headers: (init.headers as Record<string, string>) ?? {}, body: (init.body as string) ?? null });
    if (this.fail) throw new Error('fake network failure');
    const status = this.status;
    return { ok: status >= 200 && status < 300, status, json: async () => ({}), text: async () => '' };
  };
}

interface Env {
  f: Fixture;
  ctx: AppContext;
  app: FastifyInstance;
  push: FakePush;
  logs: { msg: string; extra?: Record<string, unknown> }[];
}

const envs: Env[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const e of envs.splice(0)) {
    await e.app.close();
    await e.ctx.close();
    e.f.cleanup();
  }
});

async function setup(opts: { collectWindowMs?: number; minIntervalMs?: number } = {}): Promise<Env> {
  const f = makeFixture();
  const push = new FakePush();
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const ctx = createContext(f.config, {
    pushFetch: push.fetch,
    push: { collectWindowMs: opts.collectWindowMs ?? 20, minIntervalMs: opts.minIntervalMs ?? 100 },
    log: (msg, extra) => logs.push({ msg, extra }),
  });
  const app = await buildApp(ctx);
  const env = { f, ctx, app, push, logs };
  envs.push(env);
  return env;
}

const put = (e: Env, payload: object) => e.app.inject({ method: 'PUT', url: '/api/settings/push', payload });

function dbBytes(e: Env): string {
  return ['', '-wal', '-shm']
    .map((s) => e.f.config.dbPath + s)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('');
}

const SETTINGS = { serverUrl: 'https://ntfy.example.test', topic: TOPIC, token: TOKEN, enabled: true, delayMinutes: 0 };

// ---- A minimal harness for the delay, dedupe, and batching tests ---------------
//
// These tests drive real setTimeout calls with Vitest's fake timers. The full
// app (buildApp/createContext) starts several of its own real background
// timers (the indexer, the hook, the review and trial tickers, the runtime's
// idle sweep, and the sign-in reminder clock), and advancing fake time past
// their intervals fires all of them too, which is slow and unrelated to what
// these tests check. So this harness wires only what the push channel needs:
// a real database and the alert service, the push service, and the wiring.
interface MiniEnv {
  dir: string;
  db: Db;
  alerts: AlertService;
  store: ProjectsStore;
  push: PushService;
  fake: FakePush;
  disconnect: () => void;
}

const miniEnvs: MiniEnv[] = [];

afterEach(() => {
  for (const e of miniEnvs.splice(0)) {
    e.disconnect();
    e.db.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});

function setupMini(opts: { collectWindowMs?: number; minIntervalMs?: number } = {}): MiniEnv {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-push-test-'));
  const db = openDatabase(path.join(dir, 'db.sqlite'));
  const bus = new EventBus();
  const alerts = new AlertService({ db, bus });
  const store = new ProjectsStore(db);
  const fake = new FakePush();
  const push = new PushService({ dataDir: dir, fetch: fake.fetch });
  const disconnect = connectPushEvents({
    bus,
    alerts,
    push,
    store,
    collectWindowMs: opts.collectWindowMs ?? 20,
    minIntervalMs: opts.minIntervalMs ?? 100,
  });
  const env: MiniEnv = { dir, db, alerts, store, push, fake, disconnect };
  miniEnvs.push(env);
  return env;
}

describe('push settings', () => {
  it('stores the topic and the token in a mode 600 file and never returns either', async () => {
    const e = await setup();
    const empty = await e.app.inject({ method: 'GET', url: '/api/settings/push' });
    expect(empty.json().settings).toMatchObject({
      configured: false,
      enabled: false,
      topicConfigured: false,
      topicLast3: null,
      tokenConfigured: false,
      delayMinutes: 2,
      noProjectNames: false,
    });

    const saved = await put(e, SETTINGS);
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(TOPIC);
    expect(saved.body).not.toContain(TOKEN);
    expect(saved.json().settings).toMatchObject({
      configured: true,
      enabled: true,
      topicConfigured: true,
      topicLast3: TOPIC.slice(-3),
      tokenConfigured: true,
      delayMinutes: 0,
    });

    const file = path.join(e.f.dataDir, 'push-ntfy.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk.topic).toBe(TOPIC);
    expect(onDisk.token).toBe(TOKEN);
    expect(dbBytes(e)).not.toContain(TOPIC);
    expect(dbBytes(e)).not.toContain(TOKEN);

    const got = await e.app.inject({ method: 'GET', url: '/api/settings/push' });
    expect(got.body).not.toContain(TOPIC);
    expect(got.body).not.toContain(TOKEN);

    // A save without a topic or a token keeps the saved ones.
    const again = await put(e, { delayMinutes: 5 });
    expect(again.statusCode).toBe(200);
    expect(again.body).not.toContain(TOPIC);
    expect(again.body).not.toContain(TOKEN);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ topic: TOPIC, token: TOKEN, delayMinutes: 5 });

    const del = await e.app.inject({ method: 'DELETE', url: '/api/settings/push' });
    expect(del.json()).toEqual({ removed: true });
    expect(existsSync(file)).toBe(false);
    const gone = await e.app.inject({ method: 'DELETE', url: '/api/settings/push' });
    expect(gone.json()).toEqual({ removed: false });
  });

  it('refuses bad input without quoting the topic or the token', async () => {
    const e = await setup();
    const cases: [object, RegExp][] = [
      [{ serverUrl: 'not a url' }, /must be a full URL/],
      [{ serverUrl: 'ftp://example.test' }, /must start with http/],
      [{ topic: 'bad topic!' }, /may hold only letters, digits/],
      [{ token: 'has space' }, /space or a control character/],
      [{ delayMinutes: -1 }, /whole number of minutes/],
      [{ delayMinutes: 1.5 }, /whole number of minutes/],
      [{ delayMinutes: 999999 }, /whole number of minutes/],
    ];
    for (const [body, re] of cases) {
      const res = await put(e, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error).toMatch(re);
      expect(res.body).not.toContain(TOPIC);
      expect(res.body).not.toContain(TOKEN);
    }
    expect(existsSync(path.join(e.f.dataDir, 'push-ntfy.json'))).toBe(false);
  });

  it('sends a test push with a Bearer token and reports only ok/message, never the token', async () => {
    const e = await setup();
    const none = await e.app.inject({ method: 'POST', url: '/api/settings/push/test' });
    expect(none.json().result).toEqual({ ok: false, message: 'Save a push topic first.' });
    expect(e.push.calls).toEqual([]);

    await put(e, SETTINGS);
    const res = await e.app.inject({ method: 'POST', url: '/api/settings/push/test' });
    expect(res.statusCode).toBe(200);
    expect(res.json().result).toMatchObject({ ok: true });
    expect(res.body).not.toContain(TOKEN);
    expect(e.push.calls).toHaveLength(1);
    const call = e.push.calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`https://ntfy.example.test/${TOPIC}`);
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.Title).toMatch(/^ACC alert/);

    const status = (await e.app.inject({ method: 'GET', url: '/api/settings/push' })).json().settings;
    expect(status.lastTest).toMatchObject({ ok: true });
  });

  it('reports a failed test without the token and logs nothing that names it', async () => {
    const e = await setup();
    await put(e, SETTINGS);
    e.push.status = 401;
    const res = await e.app.inject({ method: 'POST', url: '/api/settings/push/test' });
    const result = res.json().result;
    expect(result.ok).toBe(false);
    expect(res.body).not.toContain(TOKEN);
    for (const l of e.logs) {
      expect(JSON.stringify(l)).not.toContain(TOKEN);
      expect(JSON.stringify(l)).not.toContain(TOPIC);
    }
  });
});

describe('push delay, dedupe, and Later rules', () => {
  it('sends nothing for a repeat of the same open alert', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 0 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'permission', title: 'Permission needed', projectId, dedupeKey: 'perm:1' });
    // A second raise with the same dedupe key updates the existing alert
    // instead of publishing a new alert.raised event.
    e.alerts.raise({ kind: 'permission', title: 'Permission needed again', projectId, dedupeKey: 'perm:1' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(e.fake.calls).toHaveLength(1);
  });

  it('sends nothing for an alert that Dave answers within the delay', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 5 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    const a = e.alerts.raise({ kind: 'question', title: 'Q', projectId });
    await vi.advanceTimersByTimeAsync(60_000); // well within the 5-minute delay
    e.alerts.resolve(a.id);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(e.fake.calls).toHaveLength(0);
  });

  it('sends nothing for an alert that Dave postpones within the delay', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 5 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    const a = e.alerts.raise({ kind: 'runtime_failed', title: 'R', projectId });
    await vi.advanceTimersByTimeAsync(10_000);
    e.alerts.postpone(a.id);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(e.fake.calls).toHaveLength(0);
  });

  it('sends one push when the alert is still open and not postponed after the delay', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 5 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'permission', title: 'Permission needed', projectId });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    expect(e.fake.calls).toHaveLength(1);
    const call = e.fake.calls[0]!;
    expect(call.headers.Title).toMatch(/^ACC alert/);
    expect(call.body).toContain('Permission needed');
    expect(call.body).toContain('widget-app');
  });

  it('sends at once when the delay is 0', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 0 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'task_done', title: 'T', projectId });
    await vi.advanceTimersByTimeAsync(50); // just the batcher's small collect window
    expect(e.fake.calls).toHaveLength(1);
  });

  it('sends nothing while the channel is off, and nothing before it is saved', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'question', title: 'Q', projectId });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(e.fake.calls).toHaveLength(0);

    e.push.save({ ...SETTINGS, enabled: false, delayMinutes: 0 });
    e.alerts.raise({ kind: 'question', title: 'Q2', projectId });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(e.fake.calls).toHaveLength(0);
  });

  it('needs both the global switch and the project switch on (every combination)', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    const onProject = insertProject(e.db, 'on-project');
    const offProject = insertProject(e.db, 'off-project');
    e.store.setPhoneAlerts(onProject, true);
    e.store.setPhoneAlerts(offProject, false);

    // Global off, project on: nothing.
    e.push.save({ ...SETTINGS, enabled: false, delayMinutes: 0 });
    e.alerts.raise({ kind: 'question', title: 'Q', projectId: onProject, dedupeKey: 'g-off-p-on' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(0);

    // Global off, project off: nothing.
    e.alerts.raise({ kind: 'question', title: 'Q', projectId: offProject, dedupeKey: 'g-off-p-off' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(0);

    // Global on, project off: nothing.
    e.push.save({ ...SETTINGS, enabled: true, delayMinutes: 0 });
    e.alerts.raise({ kind: 'question', title: 'Q', projectId: offProject, dedupeKey: 'g-on-p-off' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(0);

    // Global on, project on: a push.
    e.alerts.raise({ kind: 'question', title: 'Q', projectId: onProject, dedupeKey: 'g-on-p-on' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(1);
  });

  it('follows only the global switch for an alert with no project', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, enabled: false, delayMinutes: 0 });
    e.alerts.raise({ kind: 'signin', title: 'Sign in' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(0);

    e.push.save({ ...SETTINGS, enabled: true, delayMinutes: 0 });
    e.alerts.raise({ kind: 'signin', title: 'Sign in again', dedupeKey: 'signin:x' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(e.fake.calls).toHaveLength(1);
  });

  it("turning a project's switch off during the delay stops the push", async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 5 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'permission', title: 'P', projectId });
    await vi.advanceTimersByTimeAsync(60_000);
    e.store.setPhoneAlerts(projectId, false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(e.fake.calls).toHaveLength(0);
  });

  it("turning a project's switch on during the delay still allows the push", async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 5 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, false);
    e.alerts.raise({ kind: 'permission', title: 'P', projectId });
    await vi.advanceTimersByTimeAsync(60_000);
    e.store.setPhoneAlerts(projectId, true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(e.fake.calls).toHaveLength(1);
  });

  it('never names the project when "no project names" is on', async () => {
    const e = setupMini();
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 0, noProjectNames: true });
    const projectId = insertProject(e.db, 'secret-project-name');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'question', title: 'Q', projectId });
    await vi.advanceTimersByTimeAsync(50);
    expect(e.fake.calls).toHaveLength(1);
    const call = e.fake.calls[0]!;
    expect(call.body).not.toContain('secret-project-name');
    expect(call.headers.Title).not.toContain('secret-project-name');
  });

  it('batches a burst of alerts into one message', async () => {
    const e = setupMini({ collectWindowMs: 200, minIntervalMs: 50 });
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 0 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'permission', title: 'P1', projectId, dedupeKey: 'a' });
    e.alerts.raise({ kind: 'question', title: 'P2', projectId, dedupeKey: 'b' });
    e.alerts.raise({ kind: 'task_done', title: 'P3', projectId, dedupeKey: 'c' });
    await vi.advanceTimersByTimeAsync(250);
    expect(e.fake.calls).toHaveLength(1);
    const call = e.fake.calls[0]!;
    expect(call.headers.Title).toMatch(/3 alerts need you/);
  });

  it('rate-limits sends that follow close together', async () => {
    const e = setupMini({ collectWindowMs: 10, minIntervalMs: 200 });
    vi.useFakeTimers();
    e.push.save({ ...SETTINGS, delayMinutes: 0 });
    const projectId = insertProject(e.db, 'widget-app');
    e.store.setPhoneAlerts(projectId, true);
    e.alerts.raise({ kind: 'permission', title: 'P1', projectId, dedupeKey: 'a' });
    await vi.advanceTimersByTimeAsync(20);
    expect(e.fake.calls).toHaveLength(1);

    e.alerts.raise({ kind: 'permission', title: 'P2', projectId, dedupeKey: 'b' });
    await vi.advanceTimersByTimeAsync(20);
    // Still inside the rate-limit window from the first send.
    expect(e.fake.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(e.fake.calls).toHaveLength(2);
  });
});

describe('push sender: sanitizing, retry, and failing closed', () => {
  it('sanitizes header values to printable ASCII and caps their length', () => {
    // Non-ASCII letters are stripped, and a plain ASCII space stays.
    expect(sanitizeHeaderValue('Héllo Wörld', 100)).toBe('Hllo Wrld');
    // A control character is stripped too, independent of the spaces around it.
    expect(sanitizeHeaderValue('Hello\u0007 World', 100)).toBe('Hello World');
    expect(sanitizeHeaderValue('a'.repeat(50), 10)).toHaveLength(10);
    expect(sanitizeProjectName('weird/name\\here')).toBe('weird-name-here');
    expect(sanitizeProjectName('')).toBe('a project');
  });

  it('builds a single-alert message with the kind and the project, or neither name when asked', () => {
    const msg = buildPushMessage([{ kind: 'permission', projectName: 'widget-app' }], false);
    expect(msg.title).toBe('ACC alert: Permission needed');
    expect(msg.body).toBe('Permission needed in widget-app');
    const quiet = buildPushMessage([{ kind: 'permission', projectName: 'widget-app' }], true);
    expect(quiet.body).toBe('Permission needed');
    expect(quiet.body).not.toContain('widget-app');
  });

  it('retries a failing send with backoff and then gives up without throwing', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchFn: FetchLike = async () => {
      calls++;
      return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
    };
    const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
    const sender = new NtfySender({
      config: () => ({ serverUrl: 'https://ntfy.example.test', topic: TOPIC, token: TOKEN }),
      fetch: fetchFn,
      maxAttempts: 3,
      backoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (msg, extra) => logs.push({ msg, extra }),
    });
    await expect(sender.send({ title: 'ACC alert: x', body: 'x' })).resolves.toBeUndefined();
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs[0])).not.toContain(TOPIC);
    expect(JSON.stringify(logs[0])).not.toContain(TOKEN);
  });

  it('succeeds on a retry after a network error, without a second attempt', async () => {
    let calls = 0;
    const fetchFn: FetchLike = async () => {
      calls++;
      if (calls === 1) throw new Error('network down');
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };
    const sender = new NtfySender({
      config: () => ({ serverUrl: 'https://ntfy.example.test', topic: TOPIC, token: null }),
      fetch: fetchFn,
      maxAttempts: 3,
      backoffMs: 5,
      sleep: async () => {},
    });
    await sender.send({ title: 'ACC alert: x', body: 'x' });
    expect(calls).toBe(2);
  });

  it('does nothing and never throws when push is unconfigured', async () => {
    const sender = new NtfySender({ config: () => null, fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) });
    await expect(sender.send({ title: 'ACC alert: x', body: 'x' })).resolves.toBeUndefined();
  });

  it('aborts a fetch that never resolves once the timeout elapses, and send() still completes without throwing', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const fetchFn: FetchLike = (_url, init = {}) =>
      new Promise((_resolve, reject) => {
        // A real fetch rejects once its AbortSignal fires. This fake never
        // settles on its own, so the test proves the sender's own timer,
        // not the fetch call, is what ends the attempt.
        init.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const sender = new NtfySender({
      config: () => ({ serverUrl: 'https://ntfy.example.test', topic: TOPIC, token: null }),
      fetch: fetchFn,
      maxAttempts: 1,
      timeoutMs: 1_000,
      sleep: async () => {},
    });
    const result = sender.send({ title: 'ACC alert: x', body: 'x' });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBeUndefined();
    expect(aborted).toBe(true);
  });
});

describe('push batcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces items added within the collect window into one send', async () => {
    const sent: number[][] = [];
    const batcher = new PushBatcher<number>({ send: (items) => void sent.push(items), collectWindowMs: 50, minIntervalMs: 10 });
    batcher.add(1);
    batcher.add(2);
    await vi.advanceTimersByTimeAsync(60);
    expect(sent).toEqual([[1, 2]]);
  });

  it('stop() clears the pending timer without sending', async () => {
    const sent: number[][] = [];
    const batcher = new PushBatcher<number>({ send: (items) => void sent.push(items), collectWindowMs: 50 });
    batcher.add(1);
    batcher.stop();
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([]);
  });
});
