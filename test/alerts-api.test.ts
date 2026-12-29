// The alert and sign-in routes (spec sections 6.8 and 6.9), driven with Fastify inject.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/server/app.js';
import { FakeClock } from '../src/server/alerts/clock.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { FakeExec, FakeRuntimes, fail, ok } from './helpers/alerts.js';

describe('alert API', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let clock: FakeClock;
  let exec: FakeExec;

  beforeEach(async () => {
    f = makeFixture();
    clock = new FakeClock('2026-12-23T15:00:00.000Z');
    exec = new FakeExec();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      clock,
      runtimeExec: exec,
      runtimeSource: new FakeRuntimes([{ id: 'acc-alpha', projects: [], volumes: { gcloud: 'gcloud-config' } }]),
    });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    ctx.close();
    f.cleanup();
  });

  const post = (url: string) => app.inject({ method: 'POST', url });

  it('lists the "needs you" list in order with counts', async () => {
    const task = ctx.alerts.raise({ kind: 'container_choice', title: 'T' });
    clock.advanceMinutes(1);
    const signin = ctx.alerts.raise({ kind: 'signin', title: 'S' });
    const res = await app.inject({ method: 'GET', url: '/api/alerts' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.needYou.map((a: { id: number }) => a.id)).toEqual([signin.id, task.id]);
    expect(body.later).toEqual([]);
    expect(body.counts).toEqual({ needYou: 2, later: 0, openFindings: 0 });
    expect((await app.inject({ method: 'GET', url: '/api/alerts/counts' })).json()).toEqual({ needYou: 2, later: 0, openFindings: 0 });
    expect((await app.inject({ method: 'GET', url: '/api/alerts/next' })).json().alert.id).toBe(signin.id);
    expect((await app.inject({ method: 'GET', url: `/api/alerts/${task.id}` })).json().alert.title).toBe('T');
  });

  it('postpones with Later, opens from Later, and resolves with the next alert', async () => {
    const q = ctx.alerts.raise({ kind: 'runtime_failed', title: 'R' });
    const t = ctx.alerts.raise({ kind: 'container_choice', title: 'T' });

    const later = await post(`/api/alerts/${q.id}/later`);
    expect(later.json()).toMatchObject({ alert: { postponed: true }, nextAlertId: t.id, counts: { needYou: 1, later: 1 } });

    const resolved = await post(`/api/alerts/${t.id}/resolve`);
    expect(resolved.json()).toMatchObject({ alert: { status: 'resolved' }, nextAlertId: null, counts: { needYou: 0, later: 1 } });

    const opened = await post(`/api/alerts/${q.id}/open`);
    expect(opened.json()).toMatchObject({ alert: { postponed: false }, counts: { needYou: 1, later: 0 } });

    expect((await post(`/api/alerts/${t.id}/resolve`)).statusCode).toBe(409);
    expect((await post(`/api/alerts/${t.id}/later`)).statusCode).toBe(409);
    expect((await post('/api/alerts/9999/resolve')).statusCode).toBe(404);
    expect((await post('/api/alerts/9999/open')).statusCode).toBe(404);
    expect((await post('/api/alerts/abc/open')).statusCode).toBe(400);
  });

  it('opens the next alert after Dave answers (spec 6.9, item 7)', async () => {
    ctx.bus.publish('prompt.created', { promptId: 1, conversationId: null, projectId: null, kind: 'question', helpersActive: false });
    ctx.bus.publish('prompt.created', { promptId: 2, conversationId: null, projectId: null, kind: 'permission', helpersActive: false });
    const first = ctx.alerts.findOpen('prompt:1')!;
    const second = ctx.alerts.findOpen('prompt:2')!;
    // A prompt alert resolves when its prompt is answered, not by dismissal.
    expect((await post(`/api/alerts/${first.id}/resolve`)).statusCode).toBe(409);
    const events: unknown[] = [];
    ctx.bus.subscribe((e) => events.push(e));
    ctx.bus.publish('prompt.answered', { promptId: 1 });
    expect(events).toContainEqual(expect.objectContaining({ type: 'alert.resolved', data: expect.objectContaining({ nextAlertId: second.id }) }));
    const forced = await post(`/api/alerts/${second.id}/resolve?force=1`);
    expect(forced.statusCode).toBe(200);
  });

  it('reads and writes sign-in settings', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/signin' });
    expect(res.json()).toMatchObject({
      settings: { lifetimeHours: 16, eveningTime: '17:00', morningTime: '08:00', timeZone: '', checkIntervalMinutes: 15 },
      lastSignInAt: null,
      signInEndsAt: null,
      reminder: null,
    });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings/signin',
      payload: { eveningTime: '18:00', morningTime: '7:30', timeZone: 'America/Chicago' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ settings: { eveningTime: '18:00', morningTime: '07:30' }, effectiveTimeZone: 'America/Chicago' });
    expect((await app.inject({ method: 'PUT', url: '/api/settings/signin', payload: { eveningTime: '25:00' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings/signin', payload: { timeZone: 'Nowhere/Land' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings/signin', payload: { bogus: 1 } })).statusCode).toBe(400);
  });

  it('records a manual sign-in and runs the checks on request', async () => {
    const signed = await post('/api/settings/signin/signed-in');
    expect(signed.json()).toMatchObject({ lastSignInAt: '2026-12-23T15:00:00.000Z', signInEndsAt: '2026-12-24T07:00:00.000Z' });

    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail('Reauthentication failed.') : ok());
    const check = await post('/api/settings/signin/check');
    expect(check.statusCode).toBe(200);
    expect(check.json().outcomes).toHaveLength(2);
    const list = (await app.inject({ method: 'GET', url: '/api/alerts' })).json();
    expect(list.needYou[0]).toMatchObject({ kind: 'signin', fixCommand: 'gcloud auth login --update-adc', runtimeId: 'acc-alpha' });
  });
});

describe('alert events over /ws', () => {
  it('sends alert events and counts to the browser', async () => {
    const f = makeFixture();
    const ctx = createContext(f.config, { describer: new FakeDescriber() });
    const app = await buildApp(ctx);
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      if (!addr || typeof addr === 'string') throw new Error('no address');
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
      const types: string[] = [];
      const counts: unknown[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on('message', (m) => {
          const e = JSON.parse(String(m)) as { type: string; data: unknown };
          types.push(e.type);
          if (e.type === 'alerts.counts') {
            counts.push(e.data);
            resolve();
          }
        });
        ws.on('open', () => setTimeout(() => ctx.alerts.raise({ kind: 'container_choice', title: 'T' }), 50));
        ws.on('error', reject);
      });
      ws.close();
      expect(types).toEqual(['hello', 'alert.raised', 'alerts.counts']);
      expect(counts[0]).toEqual({ needYou: 1, later: 0, openFindings: 0 });
    } finally {
      await app.close();
      ctx.close();
      f.cleanup();
    }
  });
});
