// Tests for the read-only Asana integration (spec sections 6.10, items 8 to
// 10, and 6.13, item 1.2) and CLAUDE.md rule 7, "ACC never writes to Asana".
// A fake fetch answers every request and records it. No test contacts Asana.
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  AsanaClient,
  AsanaTokenRefusedError,
  AsanaWriteRefusedError,
  readOnlyFetch,
  type FetchLike,
} from '../src/server/asana/client.js';
import { asanaRoutes } from '../src/server/asana/routes.js';
import { AsanaService } from '../src/server/asana/service.js';
import { ASANA_TOKEN_FILE, AsanaTokenStore } from '../src/server/asana/tokens.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { InvalidInputError } from '../src/server/git/errors.js';
import type { AsanaTaskSource } from '../src/server/tasks/asana-source.js';
import { GhIssueSource } from '../src/server/tasks/issues.js';
import { FixedRuntimeGit } from '../src/server/tasks/runtime-git.js';
import { TaskService, firstMessageSeed } from '../src/server/tasks/service.js';
import { TaskStore } from '../src/server/tasks/store.js';
import type { AsanaTask } from '../src/shared/asana.js';
import type { Project } from '../src/shared/types.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture } from './helpers/git-fixture.js';
import { addProjects } from './helpers/add-projects.js';

// Obviously fake tokens. The repo is public.
const WORK_TOKEN = 'test-asana-token-not-real-123';
const PERSONAL_TOKEN = 'test-asana-token-personal-not-real-456';
const REFUSED_TOKEN = 'test-asana-token-refused-not-real-789';
const ALL_TOKENS = [WORK_TOKEN, PERSONAL_TOKEN, REFUSED_TOKEN];

// Node's global fetch must fit FetchLike, so main.ts can pass it as it is.
const globalFetchFits: FetchLike = fetch;
void globalFetchFits;

interface Call {
  url: string;
  init: Parameters<FetchLike>[1];
}

const WORK_WS = '1001';
const HOME_WS = '2001';
const SIDE_WS = '2002';

const TASKS: Record<string, { gid: string; name: string; notes: string; workspace: string }> = {
  '5001': { gid: '5001', name: 'Renew the SSL certificate', notes: 'The cert expires on Friday.', workspace: WORK_WS },
  '5002': { gid: '5002', name: 'Answer the RT ticket', notes: '', workspace: WORK_WS },
  '6001': { gid: '6001', name: 'Plan the garden', notes: 'Tomatoes and basil.', workspace: HOME_WS },
};

function asanaTaskJson(t: (typeof TASKS)[string], extra: Record<string, unknown> = {}) {
  return {
    gid: t.gid,
    name: t.name,
    notes: t.notes,
    permalink_url: `https://app.asana.com/0/0/${t.gid}`,
    due_on: '2026-12-31',
    completed: false,
    workspace: { gid: t.workspace },
    ...extra,
  };
}

/** A fake Asana API. It records every call and never touches the network. */
function fakeAsana() {
  const calls: Call[] = [];
  let failNext: number | null = null;
  const respond = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (failNext !== null) {
      const status = failNext;
      failNext = null;
      return respond(status, { errors: [{ message: `token ${init?.headers?.Authorization}` }] });
    }
    const auth = init?.headers?.Authorization ?? '';
    const token = auth.replace(/^Bearer /, '');
    if (token !== WORK_TOKEN && token !== PERSONAL_TOKEN) return respond(401, { errors: [{ message: 'Not Authorized' }] });
    const u = new URL(url);
    const p = u.pathname.replace(/^\/api\/1\.0/, '');
    if (p === '/users/me') {
      return respond(200, {
        data:
          token === WORK_TOKEN
            ? { gid: '9001', name: 'Work Dave', email: 'work@example.invalid', workspaces: [{ gid: WORK_WS, name: 'Example Co' }] }
            : {
                gid: '9002',
                name: 'Home Dave',
                email: 'home@example.invalid',
                workspaces: [
                  { gid: HOME_WS, name: 'Home' },
                  { gid: SIDE_WS, name: 'Side' },
                ],
              },
      });
    }
    if (p === '/tasks') {
      const ws = u.searchParams.get('workspace');
      const list = Object.values(TASKS).filter((t) => t.workspace === ws);
      if (!u.searchParams.get('offset')) {
        return respond(200, { data: list.slice(0, 1).map((t) => asanaTaskJson(t)), next_page: list.length > 1 ? { offset: 'page2' } : null });
      }
      return respond(200, {
        data: [...list.slice(1).map((t) => asanaTaskJson(t)), { gid: '5999', name: 'Done already', completed: true, workspace: { gid: ws } }],
        next_page: null,
      });
    }
    const m = /^\/tasks\/(\d+)$/.exec(p);
    if (m) {
      const t = TASKS[m[1]!];
      return t ? respond(200, { data: asanaTaskJson(t, { assignee: { gid: '9001' } }) }) : respond(404, { errors: [] });
    }
    return respond(404, { errors: [] });
  };
  return {
    calls,
    fetch: fetchFn,
    failNextWith(status: number) {
      failNext = status;
    },
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function fixture(): Fixture {
  const f = makeFixture();
  cleanups.push(() => f.cleanup());
  return f;
}

describe('the read-only fetch wrapper', () => {
  it('refuses every write method and any body before calling fetch', async () => {
    const fake = fakeAsana();
    const ro = readOnlyFetch(fake.fetch);
    const url = 'https://asana.invalid/api/1.0/tasks';
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'Delete', 'HEAD', 'OPTIONS']) {
      await expect(ro(url, { method })).rejects.toBeInstanceOf(AsanaWriteRefusedError);
    }
    await expect(ro(url, { body: '{"name":"x"}' })).rejects.toBeInstanceOf(AsanaWriteRefusedError);
    await expect(ro(url, { method: 'GET', body: '' })).rejects.toBeInstanceOf(AsanaWriteRefusedError);
    await expect(ro(url, { method: 'GET', body: { name: 'x' } as unknown as string })).rejects.toBeInstanceOf(
      AsanaWriteRefusedError,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('sends GET explicitly, even when the caller names no method', async () => {
    const fake = fakeAsana();
    const ro = readOnlyFetch(fake.fetch);
    await ro('https://asana.invalid/api/1.0/users/me');
    await ro('https://asana.invalid/api/1.0/users/me', { method: 'get' });
    expect(fake.calls.map((c) => c.init?.method)).toEqual(['GET', 'GET']);
    expect(fake.calls.every((c) => c.init?.body === undefined)).toBe(true);
  });
});

/** Runs fn and returns the error that it throws. */
async function errorOf(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('The call did not fail.');
}

describe('the Asana client', () => {
  const base = 'https://asana.invalid/api/1.0';

  it('has no public method other than me, openTasks, and task', () => {
    expect(Object.getOwnPropertyNames(AsanaClient.prototype).sort()).toEqual(['constructor', 'me', 'openTasks', 'task']);
    const client = new AsanaClient({ token: WORK_TOKEN, fetch: fakeAsana().fetch, baseUrl: base });
    expect(Object.keys(client)).toEqual([]);
    expect(JSON.stringify(client)).not.toContain(WORK_TOKEN);
  });

  it('reads the user, open tasks across pages, and one task with GET only', async () => {
    const fake = fakeAsana();
    const client = new AsanaClient({ token: WORK_TOKEN, fetch: fake.fetch, baseUrl: base });
    const me = await client.me();
    expect(me).toEqual({ gid: '9001', name: 'Work Dave', email: 'work@example.invalid', workspaces: [{ gid: WORK_WS, name: 'Example Co' }] });
    const tasks = await client.openTasks(WORK_WS);
    expect(tasks.map((t) => t.gid)).toEqual(['5001', '5002']);
    expect(tasks[0]).toEqual({
      gid: '5001',
      name: 'Renew the SSL certificate',
      notes: 'The cert expires on Friday.',
      url: 'https://app.asana.com/0/0/5001',
      dueOn: '2026-12-31',
      workspaceGid: WORK_WS,
    });
    const one = await client.task('5001');
    expect(one.assigneeGid).toBe('9001');

    expect(fake.calls.every((c) => c.init?.method === 'GET' && c.init.body === undefined)).toBe(true);
    const urls = fake.calls.map((c) => new URL(c.url));
    expect(urls[0]!.pathname).toBe('/api/1.0/users/me');
    expect(urls[0]!.searchParams.get('opt_fields')).toBe('name,email,workspaces.name');
    expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({
      assignee: 'me',
      workspace: WORK_WS,
      completed_since: 'now',
      limit: '100',
      opt_fields: 'name,notes,permalink_url,due_on,completed,workspace.gid',
    });
    expect(urls[2]!.searchParams.get('offset')).toBe('page2');
    expect(urls[3]!.pathname).toBe('/api/1.0/tasks/5001');
    expect(urls[3]!.searchParams.get('opt_fields')).toBe('name,notes,permalink_url,due_on,completed,workspace.gid,assignee.gid');
    expect(fake.calls[0]!.init?.headers?.Authorization).toBe(`Bearer ${WORK_TOKEN}`);
  });

  it('stops after five pages and cuts long notes', async () => {
    const calls: string[] = [];
    const endless: FetchLike = async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ gid: String(7000 + calls.length), name: 'Long', notes: 'x'.repeat(30000), workspace: { gid: WORK_WS } }],
          next_page: { offset: `o${calls.length}` },
        }),
        text: async () => '',
      };
    };
    const tasks = await new AsanaClient({ token: WORK_TOKEN, fetch: endless, baseUrl: base }).openTasks(WORK_WS);
    expect(calls).toHaveLength(5);
    expect(tasks).toHaveLength(5);
    expect(tasks[0]!.notes).toHaveLength(20000);
  });

  it('refuses a gid that is not digits before any request', async () => {
    const fake = fakeAsana();
    const client = new AsanaClient({ token: WORK_TOKEN, fetch: fake.fetch, baseUrl: base });
    await expect(client.task('5001/stories')).rejects.toThrow(/only digits/);
    await expect(client.task('../users/me')).rejects.toThrow(/only digits/);
    await expect(client.openTasks('1001&assignee=x')).rejects.toThrow(/only digits/);
    expect(fake.calls).toHaveLength(0);
  });

  it('reports a refused token and other failures without the token', async () => {
    const fake = fakeAsana();
    const refused = new AsanaClient({ token: REFUSED_TOKEN, fetch: fake.fetch, baseUrl: base });
    const err = await errorOf(() => refused.me());
    expect(err).toBeInstanceOf(AsanaTokenRefusedError);
    expect(err.message).toMatch(/The Asana token was refused/);

    const client = new AsanaClient({ token: WORK_TOKEN, fetch: fake.fetch, baseUrl: base });
    fake.failNextWith(500);
    const e500 = await errorOf(() => client.me());
    expect(e500.message).toBe('Asana answered with status 500.');

    const throwing: FetchLike = async (_url, init) => {
      throw new Error(`connect failed with ${init?.headers?.Authorization}`);
    };
    const eNet = await errorOf(() => new AsanaClient({ token: WORK_TOKEN, fetch: throwing, baseUrl: base }).me());
    expect(eNet.message).toBe('ACC could not reach Asana.');
    for (const e of [err, e500, eNet]) {
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toContain('test-asana-token');
    }
  });
});

describe('the Asana token store', () => {
  it('keeps tokens in a 0600 file in the data folder and never reports them', () => {
    const f = fixture();
    const store = new AsanaTokenStore(f.dataDir);
    store.save('work', { token: WORK_TOKEN });
    const file = path.join(f.dataDir, ASANA_TOKEN_FILE);
    expect(store.file).toBe(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(store.get('work')).toMatchObject({ token: WORK_TOKEN, workspaceGid: null });
    store.setWorkspace('work', WORK_WS, 'Example Co');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(store.status())).not.toContain(WORK_TOKEN);
    expect(store.status()).toEqual([
      expect.objectContaining({ account: 'work', configured: true, workspaceGid: WORK_WS, workspaceName: 'Example Co' }),
      expect.objectContaining({ account: 'personal', configured: false, workspaceGid: null }),
    ]);
    // No temp file stays behind.
    expect(readdirSync(f.dataDir)).toEqual([ASANA_TOKEN_FILE]);
    expect(store.remove('work')).toBe(true);
    expect(store.remove('work')).toBe(false);
    expect(store.get('work')).toBeNull();
  });

  it('rejects tokens that are empty, too long, or hold spaces or control characters', () => {
    const store = new AsanaTokenStore(fixture().dataDir);
    for (const bad of ['', '   ', 'a'.repeat(501), 'has space', 'tab\there', 'nl\nhere', 'nul\u0000x']) {
      expect(() => store.save('work', { token: bad })).toThrow(InvalidInputError);
    }
  });
});

describe('the Asana service, routes, and task start', () => {
  interface Env {
    f: Fixture;
    ctx: AppContext;
    app: FastifyInstance;
    asana: AsanaService;
    fake: ReturnType<typeof fakeAsana>;
    logs: string[];
    responses: string[];
    work: Project;
    personal: Project;
    none: Project;
  }

  async function setup(): Promise<Env> {
    const f = fixture();
    const g = makeGitFixture(f.root);
    for (const name of ['workproj', 'homeproj', 'plainproj']) g.initRepo(path.join(f.workspace, name), { 'CLAUDE.md': `# ${name}\n` });
    const logs: string[] = [];
    const log = (msg: string, extra?: Record<string, unknown>) => logs.push(JSON.stringify({ msg, extra }));
    const ctx = createContext(f.config, { describer: new FakeDescriber(), gitRunner: g.runner, runtimeGit: new FixedRuntimeGit('git version 2.56.1'), log });
    cleanups.push(() => ctx.close());
    await addProjects(ctx, ['workproj', 'homeproj', 'plainproj']);
    const work = ctx.store.patch(ctx.store.getByRelPath('workproj')!.id, { account: 'work' })!;
    const personal = ctx.store.patch(ctx.store.getByRelPath('homeproj')!.id, { account: 'personal' })!;
    const none = ctx.store.patch(ctx.store.getByRelPath('plainproj')!.id, { account: 'none' })!;

    const fake = fakeAsana();
    const asana = new AsanaService({ dataDir: f.dataDir, fetch: fake.fetch, projects: ctx.store, log, baseUrl: 'https://asana.invalid/api/1.0' });

    // Fastify logs every request at the most detailed level into the captured lines.
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logs.push(String(chunk));
        cb();
      },
    });
    const app = Fastify({ logger: { level: 'trace', stream: sink } });
    await app.register(asanaRoutes, { asana });
    await app.ready();
    cleanups.push(() => app.close());
    return { f, ctx, app, asana, fake, logs, responses: [], work, personal, none };
  }

  async function call(e: Env, method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) {
    const res = await e.app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    e.responses.push(res.body);
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }

  /** Every file in the data folder except the token file, including SQLite's WAL. */
  function dataFilesWithoutTokenFile(e: Env): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p !== e.asana.tokenFile) out.push(p);
      }
    };
    walk(e.f.dataDir);
    return out;
  }

  function expectNoTokenAnywhere(e: Env) {
    const files = dataFilesWithoutTokenFile(e);
    expect(files.some((p) => p.endsWith('.db'))).toBe(true);
    for (const token of ALL_TOKENS) {
      for (const body of e.responses) expect(body).not.toContain(token);
      for (const line of e.logs) expect(line).not.toContain(token);
      for (const file of files) expect(readFileSync(file).includes(token), file).toBe(false);
    }
    expect(e.logs.join('\n')).not.toMatch(/Bearer|authorization/i);
  }

  it('saves tokens, picks workspaces, tests, lists tasks, and never reveals a token', async () => {
    const e = await setup();

    // Work has one workspace, so ACC picks it.
    const saved = await call(e, 'PUT', '/api/settings/asana/work', { token: WORK_TOKEN });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      account: { account: 'work', configured: true, workspaceGid: WORK_WS, workspaceName: 'Example Co', lastTest: { ok: true } },
      workspaces: [{ gid: WORK_WS, name: 'Example Co' }],
    });
    const file = path.join(e.f.dataDir, ASANA_TOKEN_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Personal has two workspaces, so Dave picks one.
    const two = await call(e, 'PUT', '/api/settings/asana/personal', { token: PERSONAL_TOKEN });
    expect(two.body).toMatchObject({ account: { configured: true, workspaceGid: null }, workspaces: [{ gid: HOME_WS }, { gid: SIDE_WS }] });
    const notYet = await call(e, 'GET', `/api/projects/${e.personal.id}/asana/tasks`);
    expect(notYet.status).toBe(409);
    expect(notYet.body.error).toMatch(/settings page/);
    const wrongWs = await call(e, 'PUT', '/api/settings/asana/personal/workspace', { workspaceGid: WORK_WS });
    expect(wrongWs.status).toBe(400);
    const picked = await call(e, 'PUT', '/api/settings/asana/personal/workspace', { workspaceGid: HOME_WS });
    expect(picked.body).toMatchObject({ account: { workspaceGid: HOME_WS, workspaceName: 'Home' } });

    const status = await call(e, 'GET', '/api/settings/asana');
    expect(status.body.accounts).toEqual([
      expect.objectContaining({ account: 'work', configured: true, workspaceGid: WORK_WS }),
      expect.objectContaining({ account: 'personal', configured: true, workspaceGid: HOME_WS }),
    ]);
    const tested = await call(e, 'POST', '/api/settings/asana/work/test');
    expect(tested.body).toMatchObject({ ok: true, userName: 'Work Dave', workspaces: [{ gid: WORK_WS }] });

    // Each project lists the tasks of the workspace that matches its account.
    const workTasks = await call(e, 'GET', `/api/projects/${e.work.id}/asana/tasks`);
    expect(workTasks.status).toBe(200);
    expect(workTasks.body.workspace).toEqual({ gid: WORK_WS, name: 'Example Co' });
    expect((workTasks.body.tasks as AsanaTask[]).map((t) => t.gid)).toEqual(['5001', '5002']);
    const homeTasks = await call(e, 'GET', `/api/projects/${e.personal.id}/asana/tasks`);
    expect((homeTasks.body.tasks as AsanaTask[]).map((t) => t.gid)).toEqual(['6001']);
    const byAccount = await call(e, 'GET', '/api/asana/tasks?account=work');
    expect((byAccount.body.tasks as AsanaTask[]).map((t) => t.gid)).toEqual(['5001', '5002']);
    const noneProj = await call(e, 'GET', `/api/projects/${e.none.id}/asana/tasks`);
    expect(noneProj.status).toBe(400);
    expect(noneProj.body.error).toMatch(/has the account "none"/);
    expect((await call(e, 'GET', '/api/asana/tasks?account=none')).status).toBe(400);
    expect((await call(e, 'GET', '/api/asana/tasks')).status).toBe(400);
    expect((await call(e, 'GET', '/api/projects/99999/asana/tasks')).status).toBe(404);

    // A refused token is saved but fails its test, and listing reports it.
    const refused = await call(e, 'PUT', '/api/settings/asana/work', { token: REFUSED_TOKEN });
    expect(refused.body).toMatchObject({ account: { configured: true, lastTest: { ok: false } }, workspaces: [] });
    expect((refused.body.account as { lastTest: { message: string } }).lastTest.message).toMatch(/The Asana token was refused/);
    const refusedList = await call(e, 'GET', '/api/asana/tasks?account=work');
    expect(refusedList.status).toBe(409);
    expect(refusedList.body.error).toMatch(/The Asana token was refused/);

    // A broken JSON body that holds a token gets a 400 that does not quote it.
    const broken = await e.app.inject({
      method: 'PUT',
      url: '/api/settings/asana/work',
      headers: { 'content-type': 'application/json' },
      // Node's parse error would quote "test-asana-" from this body.
      payload: `{"token": ${WORK_TOKEN}}`,
    });
    e.responses.push(broken.body);
    expect(broken.statusCode).toBe(400);
    expect(broken.body).not.toContain('test-asana');
    const spaced = await call(e, 'PUT', '/api/settings/asana/work', { token: `${WORK_TOKEN} x` });
    expect(spaced.status).toBe(400);
    expect((await call(e, 'PUT', '/api/settings/asana/none', { token: WORK_TOKEN })).status).toBe(400);

    // Every request that reached the fake was a GET without a body.
    expect(e.fake.calls.length).toBeGreaterThan(0);
    expect(e.fake.calls.every((c) => c.init?.method === 'GET' && c.init.body === undefined)).toBe(true);

    const removed = await call(e, 'DELETE', '/api/settings/asana/personal');
    expect(removed.body).toEqual({ removed: true });
    expect(e.asana.status()[1]).toMatchObject({ account: 'personal', configured: false });

    expectNoTokenAnywhere(e);
  });

  it('refuses an Asana task from a workspace other than the project account', async () => {
    const e = await setup();
    await e.asana.saveToken('work', WORK_TOKEN);
    await e.asana.saveToken('personal', PERSONAL_TOKEN, HOME_WS);
    await expect(e.asana.getTaskForProject(e.work, '6001')).rejects.toThrow(/workspace other than the work workspace/);
    await expect(e.asana.getTaskForProject(e.personal, '5001')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(e.asana.getTaskForProject(e.none, '5001')).rejects.toThrow(/has the account "none"/);
    expect((await e.asana.getTaskForProject(e.work, '5001')).name).toBe('Renew the SSL certificate');
    await expect(e.asana.getTaskForProject(e.work, '12x')).rejects.toThrow(/only digits/);
  });

  function taskService(e: Env, asana?: AsanaTaskSource) {
    return new TaskService({
      store: e.ctx.store,
      tasks: new TaskStore(e.ctx.db),
      git: e.ctx.git,
      bus: e.ctx.bus,
      runtimeGit: new FixedRuntimeGit('git version 2.56.1'),
      issues: new GhIssueSource({ run: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }) }),
      asana,
    });
  }

  it('previews and starts a task from an injected Asana source', async () => {
    const e = await setup();
    const asked: string[] = [];
    const source: AsanaTaskSource = {
      getTaskForProject: async (project, gid) => {
        asked.push(`${project.id}:${gid}`);
        return {
          gid,
          name: 'Fix the login redirect',
          notes: 'Safari loops on /login.',
          url: `https://app.asana.com/0/0/${gid}`,
          dueOn: null,
          workspaceGid: WORK_WS,
        };
      },
    };
    const tasks = taskService(e, source);
    const p = await tasks.preview(e.work.id, { name: '', asanaTaskGid: '4242', doneCriteria: 'Safari signs in.' });
    expect(p.problems).toEqual([]);
    expect(p.branch).toBe('fix-login-redirect');
    expect(p.asanaTask).toEqual({ gid: '4242', name: 'Fix the login redirect', url: 'https://app.asana.com/0/0/4242' });
    expect(p.actions[0]).toMatch(/copies the title and notes of the Asana task "Fix the login redirect" into the first message/);
    expect(p.firstMessageSeed).toBe(
      'Fix the login redirect\n\nSafari loops on /login.\n\nWhat done looks like:\nSafari signs in.\n\nAsana task: https://app.asana.com/0/0/4242',
    );

    const task = await tasks.create(e.work.id, { name: '', asanaTaskGid: '4242', doneCriteria: 'Safari signs in.', planKey: p.planKey });
    expect(task).toMatchObject({
      name: 'Fix the login redirect',
      description: 'Safari loops on /login.',
      source: 'asana',
      asanaUrl: 'https://app.asana.com/0/0/4242',
      branch: 'fix-login-redirect',
    });
    const row = e.ctx.db.prepare('SELECT source_ref, source_url FROM tasks WHERE id = ?').get(task.id) as Record<string, string>;
    expect(row).toEqual({ source_ref: '4242', source_url: 'https://app.asana.com/0/0/4242' });
    expect(asked).toEqual([`${e.work.id}:4242`, `${e.work.id}:4242`]);

    // Dave's own name and description win over the Asana task's.
    const own = await tasks.preview(e.work.id, { name: 'My name', description: 'My words', asanaTaskGid: '4243' });
    expect(own.firstMessageSeed).toBe('My name\n\nMy words\n\nAsana task: https://app.asana.com/0/0/4243');
    const ownTask = await tasks.create(e.work.id, { name: 'My name', description: 'My words', asanaTaskGid: '4243', planKey: own.planKey });
    expect(ownTask).toMatchObject({ name: 'My name', description: 'My words', source: 'asana' });

    // A bad gid is a 400. A fetch failure is a preview problem, not a thrown error.
    await expect(tasks.preview(e.work.id, { name: 'x', asanaTaskGid: 'abc' })).rejects.toBeInstanceOf(InvalidInputError);
    const failing = taskService(e, {
      getTaskForProject: async () => {
        throw new Error('Asana answered with status 500.');
      },
    });
    const bad = await failing.preview(e.work.id, { name: '', asanaTaskGid: '4244' });
    expect(bad.problems.join(' ')).toMatch(/could not read the Asana task\. Asana answered with status 500\./);
    expect(bad.problems).toContain('The task needs a name.');
    // Without an Asana source, the preview explains that Asana is not connected.
    const unwired = await taskService(e).preview(e.work.id, { name: 'y', asanaTaskGid: '4245' });
    expect(unwired.problems.join(' ')).toMatch(/Asana service is not connected/);
  });

  it('starts a task through the real service and keeps the token out of the database', async () => {
    const e = await setup();
    await e.asana.saveToken('work', WORK_TOKEN);
    const tasks = taskService(e, e.asana);
    const p = await tasks.preview(e.work.id, { name: '', asanaTaskGid: '5001' });
    expect(p.problems).toEqual([]);
    const task = await tasks.create(e.work.id, { name: '', asanaTaskGid: '5001', planKey: p.planKey });
    expect(task).toMatchObject({ name: 'Renew the SSL certificate', description: 'The cert expires on Friday.', source: 'asana' });
    const cross = await tasks.preview(e.work.id, { name: 'z', asanaTaskGid: '6001' });
    expect(cross.problems.join(' ')).toMatch(/workspace other than the work workspace/);
    expect(existsSync(e.asana.tokenFile)).toBe(true);
    expectNoTokenAnywhere(e);
  });

  it('builds the first message seed in a fixed order', () => {
    expect(firstMessageSeed({ name: ' Title ', description: null, doneCriteria: '' })).toBe('Title');
    expect(firstMessageSeed({ name: 'T', description: 'D', doneCriteria: 'C', asanaUrl: 'https://app.asana.com/0/0/1' })).toBe(
      'T\n\nD\n\nWhat done looks like:\nC\n\nAsana task: https://app.asana.com/0/0/1',
    );
  });
});
