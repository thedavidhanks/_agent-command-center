// The "Model provider" section of the Settings page (spec sections 6.14 and
// 6.16). Dave asked for a default provider with room to configure a
// different one (2026-12-24), and chose Vertex only for now (2026-12-24,
// 03:51 UTC). Every fixture project ID here is a placeholder value.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ProviderSettingsView } from '../src/shared/accounts.js';
import { parsePrivateDefaults } from '../src/server/settings.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

describe('provider settings route', () => {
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

  const get = () => app.inject({ method: 'GET', url: '/api/settings/provider' });
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/provider', payload });

  it('starts on the ship-time placeholder', async () => {
    const v = (await get()).json() as ProviderSettingsView;
    expect(v).toEqual({ kind: 'vertex', projectId: 'your-gcp-project', region: 'global', source: 'placeholder', isPlaceholder: true });
  });

  it('refuses the placeholder project ID explicitly', async () => {
    const res = await put({ kind: 'vertex', projectId: 'your-gcp-project', region: 'global' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('your-gcp-project is the placeholder Vertex project ID');
  });

  it('refuses an invalid project ID or region', async () => {
    expect((await put({ kind: 'vertex', projectId: 'UPPER_CASE', region: 'global' })).statusCode).toBe(400);
    expect((await put({ kind: 'vertex', projectId: 'example-project', region: 'Not A Region!' })).statusCode).toBe(400);
  });

  it('refuses a project ID over GCP\u2019s real 30-character limit', async () => {
    const tooLong = 'a' + 'b'.repeat(29) + 'c'; // 31 characters, otherwise shaped like a valid ID
    expect(tooLong).toHaveLength(31);
    const res = await put({ kind: 'vertex', projectId: tooLong, region: 'global' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('not valid');
  });

  it('saves a real project ID and region, which then wins as "saved"', async () => {
    const res = await put({ kind: 'vertex', projectId: 'example-project', region: 'us-east5' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ProviderSettingsView & { changes: { field: string; before: unknown; after: unknown }[] };
    expect(body).toMatchObject({ kind: 'vertex', projectId: 'example-project', region: 'us-east5', source: 'saved', isPlaceholder: false });
    expect(body.changes).toEqual([
      { field: 'projectId', before: 'your-gcp-project', after: 'example-project' },
      { field: 'region', before: 'global', after: 'us-east5' },
    ]);
    // Creation and the runtime's provider defaults read the saved value, not ACC's own environment.
    expect(ctx.settings.get('sessions.defaultProvider').env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('example-project');
    // A second save with no change reports no changes.
    const again = (await put({ kind: 'vertex', projectId: 'example-project', region: 'us-east5' })).json() as { changes: unknown[] };
    expect(again.changes).toEqual([]);
  });

  it('clears the placeholder warning after a real save', async () => {
    await put({ kind: 'vertex', projectId: 'example-project', region: 'global' });
    const warnings = await app.inject({ method: 'GET', url: '/api/settings/placeholders' });
    expect((warnings.json() as { vertexProjectId: boolean }).vertexProjectId).toBe(false);
  });

  it('ignores an unknown field instead of storing it, like Fastify\u2019s other PUT routes', async () => {
    const res = await put({ kind: 'vertex', projectId: 'example-project', region: 'global', model: 'claude-opus-5-5' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('model');
  });
});

describe('provider settings source, before any save', () => {
  it('reports "private-defaults" when the private defaults file names a project ID', async () => {
    const f = makeFixture();
    const ctx = createContext(f.config, { describer: new FakeDescriber(), privateDefaults: parsePrivateDefaults({ vertexProjectId: 'example-project' }) });
    const app = await buildApp(ctx);
    const v = (await app.inject({ method: 'GET', url: '/api/settings/provider' })).json() as ProviderSettingsView;
    expect(v).toMatchObject({ projectId: 'example-project', source: 'private-defaults', isPlaceholder: false });
    await app.close();
    await ctx.close();
    f.cleanup();
  });
});
