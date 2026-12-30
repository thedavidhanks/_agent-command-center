// Tests for empty worktrees (spec section 6.13, items 13 to 18): what ACC
// removes, what it keeps, and how the next message brings a worktree back.
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, type AppContext } from '../src/server/context.js';
import { StaticRuntimeProvider } from '../src/server/sessions/runtime-port.js';
import { EmptyWorktreeCleaner } from '../src/server/tasks/empty-worktrees.js';
import { FixedRuntimeGit } from '../src/server/tasks/runtime-git.js';
import { TaskStore } from '../src/server/tasks/store.js';
import type { Task } from '../src/shared/tasks.js';
import type { Project } from '../src/shared/types.js';
import { addProjects } from './helpers/add-projects.js';
import { createFakeContainerExec } from './helpers/fake-container-exec.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { fakeSdk, msg, until, type FakeSdk } from './helpers/fake-sdk.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';

interface Env {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  sdk: FakeSdk;
  proj: Project;
  dir: string;
}
const envs: Env[] = [];

afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.ctx.close();
    e.f.cleanup();
  }
});

async function setup(gitVersion = 'git version 2.56.1'): Promise<Env> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  const dir = path.join(f.workspace, 'proj');
  g.initRepo(dir, { 'CLAUDE.md': '# Proj\n', '.gitignore': 'node_modules/\n.env\n' });
  const sdk = fakeSdk();
  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    runtimeGit: new FixedRuntimeGit(gitVersion),
    sessions: {
      runtime: new StaticRuntimeProvider({ container: 'acc-test', remoteUser: 'vscode', workdir: '/workspaces/proj', arch: 'x64', libc: 'glibc' }),
      query: sdk.queryFn,
      binaries: { ensure: async () => '/tmp/acc/claude-test' },
      repoState: async () => ({ currentBranch: 'x', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
      ghToken: async () => ({ token: null }),
      worktreeRepair: async () => {},
    },
  });
  await addProjects(ctx, ['proj']);
  const env = { f, g, ctx, sdk, proj: ctx.store.getByRelPath('proj')!, dir };
  envs.push(env);
  return env;
}

async function startTask(e: Env, name = 'Look around', branch?: string): Promise<{ task: Task; wt: string }> {
  const input = { name, ...(branch ? { branch } : {}) };
  const { planKey, problems } = await e.ctx.tasks.preview(e.proj.id, input);
  expect(problems).toEqual([]);
  const task = await e.ctx.tasks.create(e.proj.id, { ...input, planKey });
  return { task, wt: path.join(e.proj.containerPath, ...task.worktreeRelPath!.split('/')) };
}

const hasBranch = (e: Env, name: string) => e.g.git(e.dir, 'branch', '--list', name).trim() !== '';

/** Sends a first message and ends the reply, so the Claude process stays idle. */
async function reply(e: Env, taskId: number, session = 'sess-1') {
  const c = e.ctx.sessions.create({ projectId: e.proj.id, taskId });
  e.ctx.sessions.send(c.id, 'hello');
  const q = await e.sdk.next();
  q.emit(msg.init(session));
  q.emit(msg.result({ session_id: session }));
  await until(() => e.ctx.sessions.get(c.id)!.state === 'idle');
  return { id: c.id, q };
}

describe('what ACC removes when a task is done', () => {
  it.each([
    ['relative', 'git version 2.56.1'],
    ['absolute', 'git version 2.39.0'],
  ])('removes an empty worktree with %s paths, its ignored files, and its branch', async (_n, version) => {
    const e = await setup(version);
    const { task, wt } = await startTask(e);
    mkdirSync(path.join(wt, 'node_modules'));
    writeFileSync(path.join(wt, 'node_modules', 'x.js'), 'x');
    writeFileSync(path.join(wt, '.env'), 'A=1');
    const report = await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(false);
    expect(hasBranch(e, 'look-around')).toBe(false);
    expect(report.canRemoveWorktree).toBe(false);
    expect(report.task.status).toBe('done');
    expect(report.task.branchRemovedAt).not.toBeNull();
    // The task page still answers, with no change to show.
    expect((await e.ctx.tasks.changes(task.id)).files).toEqual([]);
  });

  it.each<[string, (e: Env, wt: string) => void]>([
    ['a changed file', (_e, wt) => writeFileSync(path.join(wt, 'CLAUDE.md'), 'new')],
    ['an untracked file', (_e, wt) => writeFileSync(path.join(wt, 'notes.txt'), 'new')],
    ['a staged file', (e, wt) => (writeFileSync(path.join(wt, 'CLAUDE.md'), 'new'), e.g.git(wt, 'add', '-A'))],
    ['a commit', (e, wt) => e.g.commit(wt, 'work', { 'a.txt': 'a' })],
    ['another checked-out branch', (e, wt) => e.g.git(wt, 'switch', '-q', '-c', 'other')],
    ['a worktree inside it', (e, wt) => (e.g.git(wt, 'worktree', 'add', '-q', '-b', 'inner', '.claude/worktrees/inner'), writeFileSync(path.join(wt, '.claude/worktrees/inner/a.txt'), 'work'))],
    ['a detached HEAD', (e, wt) => e.g.git(wt, 'switch', '-q', '--detach')],
  ])('keeps a worktree with %s', async (_n, change) => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    change(e, wt);
    const report = await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(true);
    expect(hasBranch(e, 'look-around')).toBe(true);
    expect(report.canRemoveWorktree).toBe(true);
    expect(report.task.branchRemovedAt).toBeNull();
  });

  it('keeps a branch that ACC did not create, and a task without a recorded start', async () => {
    const e = await setup();
    e.g.git(e.dir, 'branch', 'mine');
    const mine = await startTask(e, 'Use mine', 'mine');
    await e.ctx.tasks.markDone(mine.task.id);
    expect(existsSync(mine.wt)).toBe(true);
    const old = await startTask(e, 'Old task');
    e.ctx.db.prepare('UPDATE tasks SET branch_start_commit = NULL WHERE id = ?').run(old.task.id);
    await e.ctx.tasks.markDone(old.task.id);
    expect(existsSync(old.wt)).toBe(true);
  });

  it('ends an idle Claude process first, and keeps the worktree while the task is in use', async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const { id } = await reply(e, task.id);
    e.ctx.sessions.send(id, 'more');
    await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(true);
    expect(e.ctx.sessions.isLive(id)).toBe(true);

    const other = await startTask(e, 'Second look');
    const second = await reply(e, other.task.id, 'sess-2');
    // The fake process ends when its input ends, as the real one does.
    const ended = second.q.nextUser().then(async () => {
      while ((await second.q.nextUser()) !== null);
      second.q.finish();
    });
    await e.ctx.tasks.markDone(other.task.id);
    await ended;
    expect(existsSync(other.wt)).toBe(false);
    expect(e.ctx.sessions.isLive(second.id)).toBe(false);
  });

  it('keeps the worktree of a conversation that is in VS Code', async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const c = e.ctx.sessions.create({ projectId: e.proj.id, taskId: task.id });
    e.ctx.sessions.setInVscode(c.id, true);
    await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(true);
  });
});

describe('a removal or a restore that stops halfway', () => {
  const marked = (e: Env, id: number) => e.ctx.db.prepare("UPDATE tasks SET worktree_removed_at = 'now', branch_removed_at = 'now' WHERE id = ?").run(id);

  it.each<[string, (e: Env, wt: string) => void]>([
    ['before git ran', () => {}],
    ['after the folder went', (_e, wt) => rmSync(wt, { recursive: true })],
    ['before the branch went', (e, wt) => e.g.git(e.dir, 'worktree', 'remove', wt)],
  ])('brings the worktree back after a stop %s', async (_n, stop) => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    stop(e, wt);
    marked(e, task.id);
    await e.ctx.tasks.restoreWorktree(task.id);
    expect(e.g.git(wt, 'branch', '--show-current').trim()).toBe('look-around');
    expect(e.ctx.tasks.workingFolder(task.id).relPath).toBe('.claude/worktrees/look-around');
    expect(await e.ctx.tasks.removeIfEmpty(task.id)).toBe(true);
  });

  it('records the removal when git deletes the worktree only in part', async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const locked = path.join(wt, 'node_modules');
    mkdirSync(locked);
    writeFileSync(path.join(locked, 'x.js'), 'x');
    chmodSync(locked, 0o555);
    await e.ctx.tasks.markDone(task.id);
    expect(e.ctx.tasks.task(task.id).branchRemovedAt).not.toBeNull();
    await expect(e.ctx.tasks.restoreWorktree(task.id)).rejects.toThrow(/still exists/);
    chmodSync(locked, 0o755);
    rmSync(wt, { recursive: true });
    expect(await e.ctx.tasks.restoreWorktree(task.id)).toBe(true);
  });

  it('removes the branch even when git cannot change its config', async () => {
    const e = await setup();
    const { task } = await startTask(e);
    writeFileSync(path.join(e.dir, '.git', 'config.lock'), '');
    await e.ctx.tasks.markDone(task.id);
    rmSync(path.join(e.dir, '.git', 'config.lock'));
    expect(hasBranch(e, 'look-around')).toBe(false);
    expect(await e.ctx.tasks.restoreWorktree(task.id)).toBe(true);
  });

  it("never runs a filter program from the repo's config", async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const ran = path.join(e.f.root, 'ran');
    e.g.git(e.dir, 'config', 'filter.e.clean', `touch ${ran}; cat`);
    writeFileSync(path.join(e.dir, '.git', 'info', 'attributes'), '* filter=e\n');
    utimesSync(path.join(wt, 'CLAUDE.md'), 1, 1);
    await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(ran)).toBe(false);
  });
});

describe('the 7-day check', () => {
  const DAY = 24 * 60 * 60_000;
  const cleaner = (e: Env, days: number, running = true) =>
    new EmptyWorktreeCleaner({ tasks: e.ctx.tasks, store: new TaskStore(e.ctx.db), projects: e.ctx.store, isRunning: async () => running, now: () => Date.now() + days * DAY });

  it('removes only an idle, empty worktree, and leaves the task open', async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const dirty = await startTask(e, 'Real work');
    writeFileSync(path.join(dirty.wt, 'a.txt'), 'a');
    expect(await cleaner(e, 6.9).sweep()).toEqual([]);
    expect(await cleaner(e, 7.1).sweep()).toEqual([task.id]);
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(dirty.wt)).toBe(true);
    expect(e.ctx.tasks.task(task.id).status).toBe('active');
  });

  it('counts a conversation as activity', async () => {
    const e = await setup();
    const { task } = await startTask(e);
    e.ctx.db.prepare("UPDATE tasks SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(task.id);
    e.ctx.sessions.create({ projectId: e.proj.id, taskId: task.id });
    expect(await cleaner(e, 0).sweep()).toEqual([]);
  });

  it('checks a volume project only while its container runs', async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    const root = path.join(f.root, 'vol');
    g.initRepo(root, { 'CLAUDE.md': '# Vol\n' });
    const ctx = createContext(f.config, { describer: new FakeDescriber(), gitRunner: g.runner, runtimeGit: new FixedRuntimeGit('git version 2.56.1'), volumeExec: createFakeContainerExec(root, g.env) });
    const added = ctx.store.addVolumeProject(
      { slug: 'vol', name: 'Vol', volumeName: 'acc-dev-project-vol', facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(root, added.id);
    const e: Env = { f, g, ctx, sdk: fakeSdk(), proj: ctx.store.get(added.id)!, dir: root };
    envs.push(e);
    const { task, wt } = await startTask(e);
    expect(await cleaner(e, 8, false).sweep()).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect(await cleaner(e, 8).sweep()).toEqual([task.id]);
    expect(existsSync(wt)).toBe(false);
    expect(await ctx.tasks.restoreWorktree(task.id)).toBe(true);
    expect(existsSync(wt)).toBe(true);
  });
});

describe('the next message', () => {
  it('recreates the worktree at the same path from the newest base, and resumes the session', async () => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    const { id, q } = await reply(e, task.id);
    q.finish();
    await until(() => !e.ctx.sessions.isLive(id));
    await e.ctx.tasks.markDone(task.id);
    expect(existsSync(wt)).toBe(false);
    e.g.commit(e.dir, 'newer', { 'new.txt': 'n' });

    e.ctx.sessions.send(id, 'and now?');
    const again = await e.sdk.next();
    expect(again.options.cwd).toBe('/workspaces/proj/.claude/worktrees/look-around');
    expect(again.options.resume).toBe('sess-1');
    expect(existsSync(path.join(wt, 'new.txt'))).toBe(true);
    expect(hasBranch(e, 'look-around')).toBe(true);
    expect(e.ctx.tasks.task(task.id)).toMatchObject({ worktreeRemovedAt: null, branchRemovedAt: null });
    expect(JSON.stringify(e.ctx.sessions.messages(id))).toContain('may be newer');
    again.finish();
    await until(() => !e.ctx.sessions.isLive(id));
    e.ctx.sessions.store.setState(id, 'idle');
    // The new start commit counts, so the recreated worktree can go away again.
    expect(await e.ctx.tasks.removeIfEmpty(task.id)).toBe(true);
  });

  it.each<[string, (e: Env, wt: string) => void, RegExp]>([
    ['branch name', (e) => (e.g.commit(e.dir, 'theirs', { 'b.txt': 'b' }), e.g.git(e.dir, 'branch', 'look-around')), /Another branch now has the name/],
    ['folder', (_e, wt) => mkdirSync(wt, { recursive: true }), /still exists/],
  ])('sends nothing when the %s is taken', async (_n, take, why) => {
    const e = await setup();
    const { task, wt } = await startTask(e);
    await e.ctx.tasks.markDone(task.id);
    take(e, wt);
    const c = e.ctx.sessions.create({ projectId: e.proj.id, taskId: task.id });
    e.ctx.sessions.send(c.id, 'hello');
    await e.ctx.sessions.settled(c.id);
    expect(e.ctx.sessions.get(c.id)).toMatchObject({ state: 'error', lastError: expect.stringMatching(why) });
    expect(e.ctx.sessions.isLive(c.id)).toBe(false);
  });
});
