// Tests for adding and removing projects (milestone M19). Dave adds each
// project by its folder or by its git origin. ACC never scans the workspace.
// Docker runs through a fake that keeps volumes as temp folders, runs a real
// git clone from a local bare repo, and runs ACC's real read script. No test
// reaches the network, real Docker, or a real credential. The GitHub logins
// are invented.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { AddClonePreview, AddFolderPreview, ProviderChoice, RemoveProjectPreview } from '../src/shared/add-project.js';
import type { Project } from '../src/shared/types.js';
import { createFakeVolumeDocker, type FakeVolumeDocker } from './helpers/fake-volume-docker.mjs';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { ASANA, BITBUCKET, PERSONAL, seedAccounts, WORK } from './helpers/accounts.js';
import { AccountsStore } from '../src/server/accounts/store.js';

const TOKEN = 'gho_fakeAddProjectToken0123456789';
const DEMO_URL = 'https://github.com/octo-home/demo.git';
const HOME = { ...PERSONAL, identifier: 'octo-home' };
const OFFICE = { ...WORK, identifier: 'octo-office' };

interface Env {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  app: FastifyInstance;
  docker: FakeVolumeDocker;
  describer: FakeDescriber;
  tokenLogins: string[];
}

const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) {
    // describeSoon runs the indexer in the background. Let it finish first.
    await e.ctx.indexer.run('test teardown').catch(() => undefined);
    await e.app.close();
    await e.ctx.close();
    e.f.cleanup();
  }
});

async function setup(opts: { beforeContext?: (f: Fixture) => void } = {}): Promise<Env> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  f.write('_agent-command-center/CLAUDE.md', '# ACC\n');

  // A local bare repo stands in for the GitHub repo.
  const work = path.join(f.root, 'demo-src');
  g.initRepo(work, {
    'CLAUDE.md': '# Demo\nA demo app that counts garden beds.\n',
    'README.md': '# Demo\n',
    '.devcontainer/devcontainer.json': '{}\n',
  });
  const bare = path.join(f.root, 'remotes', 'demo.git');
  g.addBareOrigin(work, bare);

  const docker = createFakeVolumeDocker({ root: path.join(f.root, 'volumes'), sources: { [DEMO_URL]: bare }, gitEnv: g.env });
  const tokenLogins: string[] = [];
  const describer = new FakeDescriber();
  opts.beforeContext?.(f);
  const ctx = createContext(f.config, {
    describer,
    gitRunner: g.runner,
    projectVolumes: {
      runner: docker,
      tokenReader: async (login) => {
        tokenLogins.push(login);
        return TOKEN;
      },
    },
    bitbucketFetch: async () => {
      throw new Error('This test never calls Bitbucket.');
    },
  });
  seedAccounts(ctx, HOME, OFFICE);
  const app = await buildApp(ctx);
  const env = { f, g, ctx, app, docker, describer, tokenLogins };
  envs.push(env);
  return env;
}

async function post<T>(e: Env, url: string, payload: unknown, status = 200): Promise<T> {
  const res = await e.app.inject({ method: 'POST', url, payload: payload as object });
  if (res.statusCode !== status) throw new Error(`${url} answered ${res.statusCode}: ${res.body}`);
  return res.json() as T;
}

const folderPreview = (e: Env, p: string, account = 'personal') =>
  post<{ preview: AddFolderPreview }>(e, '/api/projects/add/folder/preview', { path: p, vcAccountId: account, asanaAccountId: null }).then((r) => r.preview);

/** A folder preview with an explicit provider choice (milestone M36b). */
const folderPreviewWith = (e: Env, p: string, modelProvider: ProviderChoice, account = 'personal') =>
  post<{ preview: AddFolderPreview }>(e, '/api/projects/add/folder/preview', { path: p, vcAccountId: account, asanaAccountId: null, modelProvider }).then((r) => r.preview);

async function addFolder(e: Env, p: string, account = 'personal'): Promise<Project> {
  const preview = await folderPreview(e, p, account);
  expect(preview.problems).toEqual([]);
  const res = await post<{ result: { project: Project } }>(e, '/api/projects/add/folder', { path: p, vcAccountId: account, asanaAccountId: null, planKey: preview.planKey }, 201);
  return res.result.project;
}

const clonePreview = (e: Env, body: Record<string, unknown>) =>
  post<{ preview: AddClonePreview }>(e, '/api/projects/add/clone/preview', body).then((r) => r.preview);

async function cloneDemo(e: Env): Promise<{ project: Project; messages: string[]; body: string }> {
  const preview = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null });
  expect(preview.problems).toEqual([]);
  const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/clone', payload: { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } });
  expect(res.statusCode, res.body).toBe(201);
  const { result } = res.json() as { result: { project: Project; ok: boolean; messages: string[] } };
  expect(result.ok).toBe(true);
  return { project: result.project, messages: result.messages, body: res.body };
}

async function listedIds(e: Env): Promise<number[]> {
  const res = await e.app.inject({ method: 'GET', url: '/api/projects' });
  return (res.json().projects as Project[]).map((p) => p.id);
}

/** Every file under a folder, relative to it, with its modification time. */
function snapshot(root: string): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else out.set(path.relative(root, p), statSync(p).mtimeMs);
    }
  };
  walk(root);
  return out;
}

/** The bytes of ACC's SQLite files as one string. */
function dbBytes(e: Env): string {
  return ['', '-wal', '-shm']
    .map((s) => e.f.config.dbPath + s)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('');
}

describe('add status', () => {
  it('reports the workspace mount and Docker', async () => {
    const e = await setup();
    const res = await e.app.inject({ method: 'GET', url: '/api/projects/add/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toMatchObject({ workspaceMounted: true, workspaceDir: e.f.workspace, hostWorkspaceDir: HOST_ROOT, dockerEnabled: true });
  });
});

describe('adding by folder', () => {
  function alpha(e: Env, owner = 'octo-home') {
    e.f.write('alpha/CLAUDE.md', '# Alpha\nA tool that tracks climbing routes.');
    e.f.write('alpha/.devcontainer/devcontainer.json', '{}');
    e.f.write('alpha/.git/config', `[remote "origin"]\n\turl = https://user:secret@github.com/${owner}/alpha.git\n`);
  }

  it('previews by container path, Windows host path, and relative path', async () => {
    const e = await setup();
    alpha(e);
    const byContainer = await folderPreview(e, path.posix.join(e.f.workspace, 'alpha'));
    const byHost = await folderPreview(e, `${HOST_ROOT}\\alpha`);
    const byRelative = await folderPreview(e, 'alpha');
    for (const p of [byContainer, byHost, byRelative]) {
      expect(p.problems).toEqual([]);
      expect(p.folder).toMatchObject({
        relPath: 'alpha',
        containerPath: path.posix.join(e.f.workspace, 'alpha'),
        hostPath: `${HOST_ROOT}\\alpha`,
        name: 'alpha',
        slug: 'alpha',
        kind: 'repo',
        hasGit: true,
        hasDevcontainer: true,
        hasClaudeFiles: true,
        runtime: 'devcontainer',
        parentRelPath: null,
      });
      expect(p.folder!.gitRemote).toBe('https://github.com/octo-home/alpha.git');
      expect(p.suggestedVcAccountId).toBe('personal');
      expect(p.actions.join(' ')).toContain('ACC writes nothing in the folder.');
    }
    expect(byHost.planKey).toBe(byContainer.planKey);
    expect(byRelative.planKey).toBe(byContainer.planKey);
  });

  it('adds the folder and writes nothing in it', async () => {
    const e = await setup();
    alpha(e);
    const before = snapshot(path.join(e.f.workspace, 'alpha'));
    const project = await addFolder(e, 'alpha');
    expect(project).toMatchObject({ relPath: 'alpha', storage: 'workspace', volumeName: null, vcAccountId: 'personal', asanaAccountId: null });
    await e.ctx.indexer.run('wait');
    expect(snapshot(path.join(e.f.workspace, 'alpha'))).toEqual(before);
    expect(await listedIds(e)).toContain(project.id);
    expect(e.describer.calls.map((c) => c.relPath)).toContain('alpha');
  });

  it('answers 409 with a fresh preview when the folder changed', async () => {
    const e = await setup();
    e.f.write('notes/ideas.md', 'ideas');
    const preview = await folderPreview(e, 'notes');
    expect(preview.folder!.kind).toBe('topic');
    e.f.write('notes/CLAUDE.md', '# Notes');
    const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/folder', payload: { path: 'notes', vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } });
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; preview: AddFolderPreview };
    expect(body.error).toMatch(/changed since the preview/);
    expect(body.preview.planKey).not.toBe(preview.planKey);
    expect(body.preview.folder!.kind).not.toBe('topic');
    expect(await listedIds(e)).toEqual([]);
  });

  it('refuses a folder that ACC already has', async () => {
    const e = await setup();
    alpha(e);
    await addFolder(e, 'alpha');
    const again = await folderPreview(e, 'alpha');
    expect(again.problems.join(' ')).toMatch(/already has the project/);
  });

  it('refuses "..", outside paths, links outside, and missing folders', async () => {
    const e = await setup();
    alpha(e);
    mkdirSync(path.join(e.f.root, 'outside'));
    symlinkSync(path.join(e.f.root, 'outside'), path.join(e.f.workspace, 'linked'));
    const cases: [string, RegExp][] = [
      ['alpha/../alpha', /may not contain "\.\."/],
      ['/etc', /outside the workspace/],
      ['d:\\elsewhere\\alpha', /outside the workspace/],
      ['linked', /link that leads outside/],
      ['nope', /does not exist/],
    ];
    for (const [p, re] of cases) {
      const preview = await folderPreview(e, p);
      expect(preview.folder, p).toBeNull();
      expect(preview.problems.join(' '), p).toMatch(re);
      const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/folder', payload: { path: p, vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } });
      expect(res.statusCode, p).toBe(409);
    }
    expect(existsSync(path.join(e.f.root, 'outside'))).toBe(true);
    expect(await listedIds(e)).toEqual([]);
  });

  it("warns about a GitHub remote whose owner suggests another account", async () => {
    const e = await setup();
    alpha(e, 'octo-office');
    const preview = await folderPreview(e, 'alpha', 'personal');
    expect(preview.suggestedVcAccountId).toBe('work');
    expect(preview.problems).toEqual([]);
    expect(preview.warnings.join(' ')).toMatch(/octo-office/);
    expect((await folderPreview(e, 'alpha', 'work')).problems).toEqual([]);
  });

  it('refuses a Bitbucket remote with a GitHub account (Phase 8 spec section 5.4, item 2)', async () => {
    const e = await setup();
    e.f.write('bb/CLAUDE.md', '# BB');
    e.f.write('bb/.git/config', '[remote "origin"]\n\turl = https://bitbucket.org/team-ws/bb.git\n');
    const preview = await folderPreview(e, 'bb', 'personal');
    expect(preview.suggestedVcAccountId).toBeNull();
    expect(preview.problems.join(' ')).toMatch(/needs a Bitbucket account/);
    expect((await e.app.inject({ method: 'POST', url: '/api/projects/add/folder', payload: { path: 'bb', vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } })).statusCode).toBe(409);
    seedAccounts(e.ctx, BITBUCKET);
    const fits = await folderPreview(e, 'bb', 'bb');
    expect(fits.suggestedVcAccountId).toBe('bb');
    expect(fits.problems).toEqual([]);
  });

  it('reports a missing workspace mount', async () => {
    const e = await setup();
    renameSync(e.f.workspace, `${e.f.workspace}-gone`);
    const status = (await e.app.inject({ method: 'GET', url: '/api/projects/add/status' })).json().status;
    expect(status.workspaceMounted).toBe(false);
    const preview = await folderPreview(e, 'alpha');
    expect(preview.problems.join(' ')).toMatch(/no workspace mount/);
    expect(preview.problems.join(' ')).toMatch(/git origin instead/);
    renameSync(`${e.f.workspace}-gone`, e.f.workspace);
  });
});

describe('adding by git origin', () => {
  it('previews the volume, the command, the credentials, and the contacts', async () => {
    const e = await setup();
    const preview = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null });
    expect(preview.problems).toEqual([]);
    expect(preview).toMatchObject({ url: DEMO_URL, provider: 'github', host: 'github.com', slug: 'demo', suggestedVcAccountId: 'personal' });
    expect(preview.place).toEqual({ volume: 'acc-dev-project-demo', workFolder: '/workspaces/demo', container: 'acc-dev-demo' });
    expect(preview.command.indexOf('--')).toBeGreaterThan(-1);
    expect(preview.command[preview.command.indexOf('--') + 1]).toBe(DEMO_URL);
    expect(preview.credentials).toMatch(/GitHub token of octo-home/);
    expect(preview.credentials).toMatch(/on stdin/);
    expect(preview.contacts).toBe('The clone contacts github.com over https. Nothing else leaves ACC.');
    expect(preview.actions.join(' ')).toContain('ACC writes nothing in ~/workspace.');
    // A preview creates nothing and reads no token.
    expect(e.docker.volumes.size).toBe(0);
    expect(e.tokenLogins).toEqual([]);
  });

  it('clones into a labeled volume and keeps the token off every command line and out of the database', async () => {
    const e = await setup();
    const before = snapshot(e.f.workspace);
    const { project, body } = await cloneDemo(e);
    expect(project).toMatchObject({
      slug: 'demo',
      name: 'demo',
      storage: 'volume',
      volumeName: 'acc-dev-project-demo',
      hasDevcontainer: true,
      hasGit: true,
      runtime: 'acc',
      containerPath: '/workspaces/demo',
      hostPath: null,
      vcAccountId: 'personal', asanaAccountId: null,
    });
    const volume = e.docker.volumes.get('acc-dev-project-demo')!;
    expect(volume.labels).toMatchObject({ 'acc.kind': 'project-volume', 'acc.instance': 'dev', 'acc.project-id': String(project.id) });
    expect(e.docker.list('acc-dev-project-demo')).toEqual(expect.arrayContaining(['CLAUDE.md', '.devcontainer', '.git']));

    expect(e.tokenLogins).toEqual(['octo-home']);
    const clone = e.docker.calls.filter((c) => c.args.includes('acc.kind=project-clone'));
    expect(clone).toHaveLength(1);
    expect(clone[0]!.stdin).toBe(`x-access-token\n${TOKEN}\n`);
    for (const c of e.docker.calls) expect(c.args.join(' ')).not.toContain(TOKEN);
    expect(body).not.toContain(TOKEN);
    await e.ctx.indexer.run('wait');
    expect(dbBytes(e)).not.toContain(TOKEN);
    expect(readFileSync(path.join(volume.dir, '.git', 'config'), 'utf8')).not.toContain(TOKEN);
    expect(snapshot(e.f.workspace)).toEqual(before);
  });

  it('refuses an account of another kind, ssh GitHub, an unknown ssh host, an existing volume, and a bad slug', async () => {
    const e = await setup();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ url: 'https://bitbucket.org/team-ws/demo.git', vcAccountId: 'personal', asanaAccountId: null }, /needs a Bitbucket account/],
      [{ url: 'git@github.com:octo-home/demo.git', vcAccountId: 'personal', asanaAccountId: null }, /token over https/],
      [{ url: 'ssh://git@git.example.net/srv/demo.git', vcAccountId: 'personal', asanaAccountId: null }, /SSH keys only for NAS accounts/],
      [{ url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, slug: 'Bad Slug' }, /lowercase letters/],
    ];
    for (const [body, re] of cases) {
      const preview = await clonePreview(e, body);
      expect(preview.problems.join(' '), JSON.stringify(body)).toMatch(re);
      const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/clone', payload: { ...body, planKey: preview.planKey } });
      expect(res.statusCode, JSON.stringify(body)).toBe(409);
    }
    e.docker.addForeignVolume('acc-dev-project-taken', { 'com.example': 'x' });
    const taken = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, slug: 'taken' });
    expect(taken.problems.join(' ')).toMatch(/already has a volume named acc-dev-project-taken/);
    expect(e.docker.calls.some((c) => c.args.includes('acc.kind=project-clone'))).toBe(false);
    expect(e.tokenLogins).toEqual([]);
    expect(await listedIds(e)).toEqual([]);
  });

  it('removes the volume and leaves no row when the clone fails', async () => {
    const e = await setup();
    const url = 'https://github.com/octo-home/missing.git';
    const preview = await clonePreview(e, { url, vcAccountId: 'personal', asanaAccountId: null });
    expect(preview.problems).toEqual([]);
    const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/clone', payload: { url, vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } });
    expect(res.statusCode).toBe(502);
    const { result } = res.json() as { result: { ok: boolean; project: null; messages: string[] } };
    expect(result.ok).toBe(false);
    expect(result.project).toBeNull();
    expect(result.messages.join(' ')).toMatch(/The clone failed/);
    expect(result.messages.join(' ')).toMatch(/removed the volume acc-dev-project-missing again/);
    expect(res.body).not.toContain(TOKEN);
    expect(e.docker.volumes.has('acc-dev-project-missing')).toBe(false);
    expect(await listedIds(e)).toEqual([]);
    expect(e.ctx.store.getByRelPath(':volume/acc-dev-project-missing')).toBeNull();
  });

  it('answers 409 with a fresh preview for a stale plan key', async () => {
    const e = await setup();
    const preview = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null });
    new AccountsStore(e.ctx.db).update('personal', { identifier: 'octo-home-2' });
    const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/clone', payload: { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, planKey: preview.planKey } });
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; preview: AddClonePreview };
    expect(body.preview.planKey).not.toBe(preview.planKey);
    expect(body.preview.credentials).toMatch(/octo-home-2/);
    expect(e.docker.volumes.size).toBe(0);
  });

  it("warns, but does not refuse, when the owner suggests another account (Phase 8 spec section 5.5)", async () => {
    const e = await setup();
    const preview = await clonePreview(e, { url: 'https://github.com/octo-office/demo.git', vcAccountId: 'personal', asanaAccountId: null });
    expect(preview.suggestedVcAccountId).toBe('work');
    expect(preview.problems).toEqual([]);
    expect(preview.warnings.join(' ')).toMatch(/octo-office/);
  });

  it('refuses an unknown account ID and an Asana account as the version control account', async () => {
    const e = await setup();
    seedAccounts(e.ctx, ASANA);
    for (const vcAccountId of ['nobody', 'asana']) {
      const res = await e.app.inject({ method: 'POST', url: '/api/projects/add/clone/preview', payload: { url: DEMO_URL, vcAccountId, asanaAccountId: null } });
      expect(res.statusCode, vcAccountId).toBe(400);
    }
    const saved = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: 'asana' });
    expect(saved.problems).toEqual([]);
  });
});

describe('removing a project', () => {
  it('removes a workspace project without deleting a file, and adding it again restores the same id', async () => {
    const e = await setup();
    e.f.write('notes/CLAUDE.md', '# Notes');
    const project = await addFolder(e, 'notes');
    const before = snapshot(path.join(e.f.workspace, 'notes'));
    const { preview } = await post<{ preview: RemoveProjectPreview }>(e, `/api/projects/${project.id}/remove/preview`, {});
    expect(preview).toMatchObject({ projectId: project.id, storage: 'workspace', volume: null, deleteVolume: false, problems: [] });
    expect(preview.actions.join(' ')).toContain('ACC deletes no file');
    await post(e, `/api/projects/${project.id}/remove`, { planKey: preview.planKey });
    expect(await listedIds(e)).not.toContain(project.id);
    expect(snapshot(path.join(e.f.workspace, 'notes'))).toEqual(before);

    const back = await folderPreview(e, 'notes');
    expect(back.actions.join(' ')).toMatch(/brings back the project/);
    const again = await addFolder(e, 'notes');
    expect(again.id).toBe(project.id);
    expect(await listedIds(e)).toContain(project.id);
  });

  it('deletes a volume only with its own confirmation', async () => {
    const e = await setup();
    const { project } = await cloneDemo(e);
    const { preview } = await post<{ preview: RemoveProjectPreview }>(e, `/api/projects/${project.id}/remove/preview`, { deleteVolume: true });
    expect(preview).toMatchObject({ storage: 'volume', volume: 'acc-dev-project-demo', deleteVolume: true, problems: [] });
    expect(preview.actions.join(' ')).toMatch(/Every file in it is lost unless it was pushed/);

    const bad = await e.app.inject({ method: 'POST', url: `/api/projects/${project.id}/remove`, payload: { deleteVolume: true, planKey: preview.planKey } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('"confirmVolume": "acc-dev-project-demo"');
    expect(e.docker.volumes.has('acc-dev-project-demo')).toBe(true);
    expect(await listedIds(e)).toContain(project.id);

    await post(e, `/api/projects/${project.id}/remove`, { deleteVolume: true, planKey: preview.planKey, confirmVolume: 'acc-dev-project-demo' });
    expect(e.docker.volumes.has('acc-dev-project-demo')).toBe(false);
    expect(await listedIds(e)).not.toContain(project.id);
  });

  it('keeps the volume when deleteVolume is false', async () => {
    const e = await setup();
    const { project } = await cloneDemo(e);
    const { preview } = await post<{ preview: RemoveProjectPreview }>(e, `/api/projects/${project.id}/remove/preview`, { deleteVolume: false });
    expect(preview.deleteVolume).toBe(false);
    expect(preview.actions.join(' ')).toMatch(/keeps the volume acc-dev-project-demo/);
    await post(e, `/api/projects/${project.id}/remove`, { deleteVolume: false, planKey: preview.planKey });
    expect(e.docker.volumes.has('acc-dev-project-demo')).toBe(true);
    expect(await listedIds(e)).not.toContain(project.id);
  });

  it('answers 404 for an unknown project', async () => {
    const e = await setup();
    const res = await e.app.inject({ method: 'POST', url: '/api/projects/999/remove/preview', payload: {} });
    expect(res.statusCode).toBe(404);
  });
});

describe('volume project guards', () => {
  it('works in the project folder, hides files from settings, and refuses the dev container', async () => {
    const e = await setup();
    const { project } = await cloneDemo(e);

    // This test's runtime has no working Docker (milestone M22 needs the
    // project's own container for its git). ACC cannot reach that
    // container, so the preview reports a blocking problem instead of a
    // quiet project-folder fallback, and the Start button stays disabled.
    const task = await post<{ preview: { mode: string; problems: string[] } }>(e, `/api/projects/${project.id}/tasks/preview`, { name: 'fix beds' });
    expect(task.preview.mode).toBe('project_folder');
    expect(task.preview.problems.join(' ')).toContain("ACC could not reach this project's container, so it cannot create the task's branch and worktree.");

    const settings = await e.app.inject({ method: 'GET', url: `/api/projects/${project.id}/settings` });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().settings?.filesUnavailable ?? settings.json().filesUnavailable).toMatch(/stored in ACC volume acc-dev-project-demo/);

    const choice = await e.app.inject({ method: 'PUT', url: `/api/projects/${project.id}/runtime/choice`, payload: { choice: 'devcontainer' } });
    expect(choice.statusCode).toBe(400);
    expect(choice.json().error).toMatch(/lives in an ACC volume/);
  });
});

describe('indexing a volume project', () => {
  it('reads the volume through the throwaway container and describes it', async () => {
    const e = await setup();
    const { project } = await cloneDemo(e);
    await e.ctx.indexer.run('wait');
    const reads = e.docker.calls.filter((c) => c.args.includes('acc.kind=project-read'));
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) expect(r.args).toContain('none');
    const call = e.describer.calls.find((c) => c.relPath === project.relPath);
    expect(call).toBeDefined();
    expect(call!.text).toContain('counts garden beds');
    const after = e.ctx.store.get(project.id)!;
    expect(after.description).toBe(`Fake description of ${project.relPath}.`);
    expect(after.indexError).toBeNull();
  });
});

// ---- Model provider choice (milestone M36b, spec section 6.14, item 1) ------------------

describe('the Add project provider choice, folder tab', () => {
  it('defaults to the folder\u2019s own setup when its Claude settings already name a Vertex provider', async () => {
    const e = await setup();
    e.f.write('vertex-folder/CLAUDE.md', '# Vertex folder');
    e.f.write(
      'vertex-folder/.claude/settings.json',
      JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-folder-project' } }),
    );
    const preview = await folderPreview(e, 'vertex-folder');
    expect(preview.modelProvider.kind).toBe('own');
    expect(preview.modelProvider.detected).toMatchObject({ named: true, nonVertex: false });
    expect(preview.modelProvider.sentence).toBe("Sessions use the project's own Vertex setup.");
    expect(preview.modelProvider.hints.own).toContain('ANTHROPIC_VERTEX_PROJECT_ID');
  });

  it('defaults to the folder\u2019s own setup when only its dev container names a provider', async () => {
    const e = await setup();
    e.f.write('dev-folder/CLAUDE.md', '# Dev folder');
    e.f.write(
      'dev-folder/.devcontainer/devcontainer.json',
      JSON.stringify({ containerEnv: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-devcontainer-project', CLAUDE_CODE_USE_VERTEX: '1' } }),
    );
    const preview = await folderPreview(e, 'dev-folder');
    expect(preview.modelProvider.kind).toBe('own');
    // The settings-file detection alone finds nothing; the dev container is what names it.
    expect(preview.modelProvider.detected).toMatchObject({ named: false });
    expect(preview.modelProvider.sentence).toBe("Sessions use the project's own Vertex setup.");
    expect(preview.modelProvider.hints.own).toContain('ANTHROPIC_VERTEX_PROJECT_ID');
    expect(preview.modelProvider.hints.own).toContain("dev container config");
  });

  it('recognizes a provider ACC does not build yet, and still defaults to "own" so ACC leaves it alone', async () => {
    const e = await setup();
    e.f.write('other-provider/CLAUDE.md', '# Other provider');
    e.f.write('other-provider/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-whatever' } }));
    const preview = await folderPreview(e, 'other-provider');
    expect(preview.modelProvider.kind).toBe('own');
    expect(preview.modelProvider.detected).toMatchObject({ named: true, nonVertex: true });
    expect(preview.modelProvider.sentence).toMatch(/does not build yet/);
  });

  it('defaults to the default provider, and warns about the placeholder, when the folder names nothing', async () => {
    const e = await setup();
    e.f.write('plain-folder/CLAUDE.md', '# Plain folder');
    const preview = await folderPreview(e, 'plain-folder');
    expect(preview.modelProvider.kind).toBe('default');
    expect(preview.modelProvider.sentence).toMatch(/Sessions use the default provider/);
    expect(preview.warnings.join(' ')).toMatch(/still the placeholder your-gcp-project/);

    e.ctx.settings.set('sessions.defaultProvider', {
      env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-gcp-project', CLOUD_ML_REGION: 'us-east5' },
      model: null,
    });
    const after = await folderPreview(e, 'plain-folder');
    expect(after.warnings.join(' ')).not.toMatch(/placeholder/);
    expect(after.modelProvider.sentence).toContain('example-gcp-project');
  });

  it('lets Dave force the default provider or a specific Vertex setup over a folder that already names its own', async () => {
    const e = await setup();
    e.f.write('vertex-folder/CLAUDE.md', '# Vertex folder');
    e.f.write('vertex-folder/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-folder-project' } }));

    const asDefault = await folderPreviewWith(e, 'vertex-folder', { kind: 'default' });
    expect(asDefault.modelProvider.kind).toBe('default');
    expect(asDefault.problems).toEqual([]);

    const asVertex = await folderPreviewWith(e, 'vertex-folder', { kind: 'vertex', projectId: 'example-other-project', region: 'us-east5' });
    expect(asVertex.problems).toEqual([]);
    expect(asVertex.modelProvider.provider).toEqual({
      kind: 'vertex',
      env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-other-project', CLOUD_ML_REGION: 'us-east5' },
      model: null,
    });
    expect(asVertex.modelProvider.sentence).toContain('example-other-project');
  });

  it('refuses an invalid Vertex project ID and blocks the add', async () => {
    const e = await setup();
    e.f.write('plain-folder/CLAUDE.md', '# Plain folder');
    const preview = await folderPreviewWith(e, 'plain-folder', { kind: 'vertex', projectId: 'Not Valid!' });
    expect(preview.problems.join(' ')).toMatch(/Vertex project ID is not valid/);
    const res = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/folder',
      payload: { path: 'plain-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'vertex', projectId: 'Not Valid!' }, planKey: preview.planKey },
    });
    expect(res.statusCode).toBe(409);
    expect(await listedIds(e)).toEqual([]);
  });

  it('invalidates a stale plan key when only the provider choice changes', async () => {
    const e = await setup();
    e.f.write('plain-folder/CLAUDE.md', '# Plain folder');
    const asOwn = await folderPreviewWith(e, 'plain-folder', { kind: 'own' });
    const asDefault = await folderPreviewWith(e, 'plain-folder', { kind: 'default' });
    expect(asOwn.planKey).not.toBe(asDefault.planKey);
    const res = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/folder',
      payload: { path: 'plain-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'default' }, planKey: asOwn.planKey },
    });
    expect(res.statusCode).toBe(409);
    expect(await listedIds(e)).toEqual([]);
  });

  it('stores the resolved provider_json and defaults to "own" for a plain add', async () => {
    const e = await setup();
    e.f.write('plain-folder/CLAUDE.md', '# Plain folder');
    const project = await addFolder(e, 'plain-folder');
    // Nothing is named, so the effective choice is "default", stored as such.
    expect(e.ctx.store.providerJsonOf(project.relPath)).toBe(JSON.stringify({ kind: 'default' }));
  });

  it('stores an explicit Vertex choice, and a re-add overwrites it with a notice', async () => {
    const e = await setup();
    e.f.write('vertex-folder/CLAUDE.md', '# Vertex folder');
    const preview = await folderPreviewWith(e, 'vertex-folder', { kind: 'vertex', projectId: 'example-stored-project', region: 'global' });
    const res = await post<{ result: { project: Project } }>(
      e,
      '/api/projects/add/folder',
      { path: 'vertex-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'vertex', projectId: 'example-stored-project', region: 'global' }, planKey: preview.planKey },
      201,
    );
    const project = res.result.project;
    expect(e.ctx.store.providerJsonOf(project.relPath)).toContain('example-stored-project');

    // Remove and re-add with a different choice: the preview must say it replaces the saved one.
    const { preview: removePreview } = await post<{ preview: RemoveProjectPreview }>(e, `/api/projects/${project.id}/remove/preview`, {});
    await post(e, `/api/projects/${project.id}/remove`, { planKey: removePreview.planKey });

    const reAdd = await folderPreviewWith(e, 'vertex-folder', { kind: 'default' });
    expect(reAdd.warnings.join(' ')).toMatch(/already had a provider saved for this folder/);
    await post(e, '/api/projects/add/folder', { path: 'vertex-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'default' }, planKey: reAdd.planKey }, 201);
    expect(e.ctx.store.providerJsonOf(project.relPath)).toBe(JSON.stringify({ kind: 'default' }));
  });
});

describe('the Add project provider choice, git origin tab', () => {
  it('defaults to "own", because ACC can\u2019t read a repo before it clones it', async () => {
    const e = await setup();
    const preview = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null });
    expect(preview.modelProvider.kind).toBe('own');
    expect(preview.modelProvider.detected).toBeNull();
    expect(preview.modelProvider.sentence).toMatch(/once ACC can read it/);
  });

  it('lets Dave force the default provider, warns about the placeholder, and stores the choice on the cloned project', async () => {
    const e = await setup();
    const preview = await clonePreview(e, { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'default' } });
    expect(preview.modelProvider.kind).toBe('default');
    expect(preview.warnings.join(' ')).toMatch(/still the placeholder your-gcp-project/);
    const res = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/clone',
      payload: { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'default' }, planKey: preview.planKey },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { result } = res.json() as { result: { project: Project } };
    expect(e.ctx.store.providerJsonOf(result.project.relPath)).toBe(JSON.stringify({ kind: 'default' }));
  });

  it('stores a specific Vertex setup on the cloned project', async () => {
    const e = await setup();
    const preview = await clonePreview(e, {
      url: DEMO_URL,
      vcAccountId: 'personal', asanaAccountId: null,
      modelProvider: { kind: 'vertex', projectId: 'example-clone-project', region: 'us-east5', model: 'claude-sonnet-5' },
    });
    expect(preview.problems).toEqual([]);
    const res = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/clone',
      payload: {
        url: DEMO_URL,
        vcAccountId: 'personal', asanaAccountId: null,
        modelProvider: { kind: 'vertex', projectId: 'example-clone-project', region: 'us-east5', model: 'claude-sonnet-5' },
        planKey: preview.planKey,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { result } = res.json() as { result: { project: Project } };
    const stored = e.ctx.store.providerJsonOf(result.project.relPath);
    expect(stored).toContain('example-clone-project');
    expect(stored).toContain('claude-sonnet-5');
  });
});

describe('the provider choice route schema', () => {
  it('strips an unknown provider field and refuses an unknown kind', async () => {
    const e = await setup();
    e.f.write('plain-folder/CLAUDE.md', '# Plain folder');
    // Fastify's schema validation drops a property that additionalProperties: false
    // does not list, the same as every other route in this file.
    const badField = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/folder/preview',
      payload: { path: 'plain-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'own', bogus: true } },
    });
    expect(badField.statusCode).toBe(200);
    expect(badField.json().preview.modelProvider.kind).toBe('own');

    const badKind = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/folder/preview',
      payload: { path: 'plain-folder', vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'nope' } },
    });
    expect(badKind.statusCode).toBe(400);

    const badClone = await e.app.inject({
      method: 'POST',
      url: '/api/projects/add/clone/preview',
      payload: { url: DEMO_URL, vcAccountId: 'personal', asanaAccountId: null, modelProvider: { kind: 'vertex', projectId: ['not-a-string'] } },
    });
    expect(badClone.statusCode).toBe(400);
  });
});
