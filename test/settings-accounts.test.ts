// The model settings on the Settings page (milestone M18, spec sections 6.16
// item 7, and 6.20 items 7 to 10). test/accounts-volumes.test.ts covers the
// login volumes.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ModelSettingsView } from '../src/shared/accounts.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

describe('model settings', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  beforeEach(async () => {
    f = makeFixture();
    ctx = createContext(f.config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/models', payload });

  it('returns the stored values, the defaults, and the default guidance', async () => {
    const v = (await app.inject({ method: 'GET', url: '/api/settings/models' })).json() as ModelSettingsView;
    expect(v.settings).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5', subagentModel: 'sonnet', modelGuidance: '' });
    expect(v.defaults).toEqual(v.settings);
    expect(v.defaultModelGuidance).toContain('Haiku helpers for searching and reading');
  });

  it('saves valid values, reports each change, and the sessions read them', async () => {
    const res = await put({ opus: ' claude-opus-6-0 ', haiku: 'claude-haiku-4-5', subagentModel: 'Haiku', modelGuidance: '  Use Haiku helpers for everything.  ' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ModelSettingsView & { changes: { field: string; before: string; after: string }[] };
    expect(body.settings).toMatchObject({ opus: 'claude-opus-6-0', subagentModel: 'haiku', modelGuidance: 'Use Haiku helpers for everything.' });
    // The haiku ID did not change, so it has no entry.
    expect(body.changes).toEqual([
      { field: 'opus', before: 'claude-opus-5-5', after: 'claude-opus-6-0' },
      { field: 'subagentModel', before: 'sonnet', after: 'haiku' },
      { field: 'modelGuidance', before: '', after: 'Use Haiku helpers for everything.' },
    ]);
    // The session manager and ACC's own calls read these keys.
    expect(ctx.settings.get('models.opus')).toBe('claude-opus-6-0');
    expect(ctx.settings.get('sessions.subagentModel')).toBe('haiku');
    expect(ctx.settings.get('sessions.modelGuidance')).toBe('Use Haiku helpers for everything.');
  });

  it('accepts a dated Vertex ID and a model ID as the helper model', async () => {
    const res = await put({ sonnet: 'claude-sonnet-4-5@20250929', subagentModel: 'claude-haiku-4-5' });
    expect(res.statusCode).toBe(200);
    expect(ctx.settings.get('models.sonnet')).toBe('claude-sonnet-4-5@20250929');
    expect(ctx.settings.get('sessions.subagentModel')).toBe('claude-haiku-4-5');
  });

  it('refuses bad IDs, aliases as IDs, and long guidance', async () => {
    for (const payload of [{ opus: 'claude opus' }, { sonnet: "x'; rm -rf /" }, { haiku: 'haiku' }, { subagentModel: 'two words' }, { modelGuidance: 'x'.repeat(4001) }, { opus: '' }]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    }
    expect(ctx.settings.get('models.opus')).toBe('claude-opus-5-5');
    // Fastify drops unknown fields, as on every other route, so they change nothing.
    const other = await put({ other: 'x' });
    expect(other.statusCode).toBe(200);
    expect((other.json() as { changes: unknown[] }).changes).toEqual([]);
  });
});
