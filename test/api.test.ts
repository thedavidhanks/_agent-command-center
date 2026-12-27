import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import WebSocket from 'ws';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { loadConfig } from '../src/server/config.js';
import type { Project, SearchResult } from '../src/shared/types.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

describe('HTTP API', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    ctx = createContext(f.config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
    await addProjects(ctx, STANDARD_PROJECTS);
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  it('reports health', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, instance: 'dev' });
  });

  it('reports the About section: version, commit, and project counts', async () => {
    const ids = ['alpha', 'sample-notes/trip-assistant'].map((rel) => ctx.store.getByRelPath(rel)!.id);
    // No container ID, so status() keeps the stored state without asking Docker.
    ctx.runtime.store.update(ids[0]!, { state: 'running' });
    ctx.runtime.store.update(ids[1]!, { state: 'stopped' });
    const res = await app.inject({ method: 'GET', url: '/api/about' });
    expect(res.statusCode).toBe(200);
    const about = res.json();
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string };
    expect(about).toMatchObject({ instance: 'dev', version: pkg.version, projects: { connected: 7, running: 1 } });
    expect(about.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isNaN(Date.parse(about.commitDate))).toBe(false);
  });

  it('lists projects', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/projects' });
    const { projects } = res.json() as { projects: Project[] };
    expect(projects.map((p) => p.relPath)).toContain('sample-notes/trip-assistant');
    expect(projects).toHaveLength(7);
  });

  it('gets one project and returns 404 for an unknown one', async () => {
    const id = ctx.store.getByRelPath('alpha')!.id;
    expect((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).json().project.relPath).toBe('alpha');
    expect((await app.inject({ method: 'GET', url: '/api/projects/9999' })).statusCode).toBe(404);
  });

  it('searches', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/search?q=fligh' });
    const { results } = res.json() as { results: SearchResult[] };
    expect(results[0]!.project.relPath).toBe('sample-notes/trip-assistant');
    const empty = await app.inject({ method: 'GET', url: '/api/search' });
    expect(empty.json().results).toEqual([]);
  });

  it('patches a description, which locks it', async () => {
    const id = ctx.store.getByRelPath('alpha')!.id;
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      payload: { description: 'Climbing log', keywords: ['Bouldering', 'bouldering'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().project).toMatchObject({ description: 'Climbing log', keywords: ['bouldering'], descriptionLocked: true });
    const bad = await app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: { keywords: ['x'.repeat(61)] } });
    expect(bad.statusCode).toBe(400);
    const unlock = await app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: { descriptionLocked: false } });
    expect(unlock.json().project.descriptionLocked).toBe(false);
  });

  it('has no route that starts a full index run, and still reports index status', async () => {
    // Milestone M19 removed POST /api/index. ACC indexes a project when Dave adds it.
    const res = await app.inject({ method: 'POST', url: '/api/index' });
    expect(res.statusCode).toBe(404);
    const status = await app.inject({ method: 'GET', url: '/api/index' });
    expect(status.json()).toHaveProperty('running');
  });

  it('rejects a foreign Host or Origin header', async () => {
    const rebind = await app.inject({ method: 'GET', url: '/api/projects', headers: { host: 'evil.example:4318' } });
    expect(rebind.statusCode).toBe(403);
    const cross = await app.inject({
      method: 'POST',
      url: '/api/tasks/1/done',
      headers: { host: '127.0.0.1:4318', origin: 'https://evil.example' },
    });
    expect(cross.statusCode).toBe(403);
    const vite = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { host: '127.0.0.1:5173', origin: 'http://localhost:5173' },
    });
    expect(vite.statusCode).toBe(200);
  });
});

describe('server on a socket', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  it('listens on 127.0.0.1, broadcasts events over /ws, and serves the front end', async () => {
    f = makeFixture();
    const web = path.join(f.root, 'web');
    mkdirSync(web);
    writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>ACC</title>');
    const config = { ...loadConfig({ ACC_DATA_DIR: f.dataDir, ACC_WORKSPACE_DIR: f.workspace, ACC_HOST_CLAUDE_PROJECTS: f.records }), webDistDir: web };
    ctx = createContext(config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
    await app.listen({ host: config.host, port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    expect(addr.address).toBe('127.0.0.1');

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    const received: { type: string; data: unknown }[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('message', (m) => {
        received.push(JSON.parse(String(m)));
        if (received.length === 2) resolve();
      });
      ws.on('open', () => {
        // Wait until the server has subscribed this socket before publishing.
        setTimeout(() => ctx.bus.publish('project.updated', { projectId: 42 }), 50);
      });
      ws.on('error', reject);
    });
    ws.close();
    expect(received[0]).toMatchObject({ type: 'hello', data: { instance: 'dev' } });
    expect(received[1]).toMatchObject({ type: 'project.updated', data: { projectId: 42 } });

    const page = await fetch(`http://127.0.0.1:${addr.port}/projects/some/page`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>ACC</title>');
    const api404 = await fetch(`http://127.0.0.1:${addr.port}/api/nope`);
    expect(api404.status).toBe(404);
  });

  it('closes while a browser holds a connection that never sent a request', async () => {
    f = makeFixture();
    ctx = createContext(f.config, { describer: new FakeDescriber() });
    app = await buildApp(ctx);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as net.AddressInfo;
    const accepted = new Promise((r) => app.server.once('connection', r));
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    try {
      await accepted;
      const late = new Promise((r) => setTimeout(() => r('still open'), 4000));
      expect(await Promise.race([app.close().then(() => 'closed'), late])).toBe('closed');
    } finally {
      socket.destroy();
    }
  });
});
