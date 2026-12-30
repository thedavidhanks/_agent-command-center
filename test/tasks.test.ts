// Tests for task worktrees (spec section 6.13) and the task API. Every repo
// is a fixture under the system temp folder.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { ConflictError } from '../src/server/git/errors.js';
import { proposeBranchName, shortSlug, uniqueBranchName } from '../src/server/tasks/branch-name.js';
import { GH_ISSUE_ARGS, GhIssueSource, UnavailableExecutor, type CommandExecutor } from '../src/server/tasks/issues.js';
import { FixedRuntimeGit } from '../src/server/tasks/runtime-git.js';
import { TaskService, type TaskStartInput } from '../src/server/tasks/service.js';
import { TaskStore } from '../src/server/tasks/store.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { Task, TaskPreview } from '../src/shared/tasks.js';
import type { Project } from '../src/shared/types.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { createFakeContainerExec } from './helpers/fake-container-exec.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { addProjects } from './helpers/add-projects.js';
import { NAS, PERSONAL, useAccount } from './helpers/accounts.js';

describe('branch name proposals', () => {
  it('uses issue-<number>-<short-title> for an issue', () => {
    expect(proposeBranchName({ name: 'x', issue: { number: 37, title: 'Fix the login redirect on Safari' } })).toBe(
      'issue-37-fix-login-redirect-safari',
    );
    expect(proposeBranchName({ name: 'x', issue: { number: 5, title: '!!!' } })).toBe('issue-5');
  });

  it('uses a short form of the name otherwise', () => {
    expect(proposeBranchName({ name: 'Add a dark mode to the settings page please' })).toBe('add-dark-mode-settings-page');
    expect(proposeBranchName({ name: 'Café menu' })).toBe('cafe-menu');
    expect(proposeBranchName({ name: '???' })).toBe('task');
    expect(shortSlug('a'.repeat(60))).toHaveLength(40);
  });

  it('adds a number when the name is taken', async () => {
    const taken = new Set(['go-live', 'go-live-2']);
    expect(await uniqueBranchName('go-live', async (n) => taken.has(n))).toBe('go-live-3');
    expect(await uniqueBranchName('fresh', async (n) => taken.has(n))).toBe('fresh');
  });
});

describe('GitHub issues through an injected executor', () => {
  const project = { gitRemote: 'https://github.com/example/app.git' } as Project;

  it('runs gh issue list and parses the result', async () => {
    const calls: string[][] = [];
    const exec: CommandExecutor = {
      run: async (_p, argv) => {
        calls.push(argv);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([
            { number: 3, title: 'Broken link', body: 'It 404s', url: 'https://github.com/example/app/issues/3' },
            { number: 'bad', title: 'skipped' },
          ]),
        };
      },
    };
    const issues = await new GhIssueSource(exec).listOpenIssues(project);
    expect(calls).toEqual([GH_ISSUE_ARGS]);
    expect(issues).toEqual([{ number: 3, title: 'Broken link', body: 'It 404s', url: 'https://github.com/example/app/issues/3' }]);
  });

  it('skips projects that are not on GitHub and reports gh failures', async () => {
    const exec: CommandExecutor = { run: async () => ({ exitCode: 1, stderr: 'not logged in\n', stdout: '' }) };
    expect(await new GhIssueSource(exec).listOpenIssues({ gitRemote: null } as Project)).toEqual([]);
    await expect(new GhIssueSource(exec).listOpenIssues(project)).rejects.toThrow(/not logged in/);
  });
});

interface Env {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  app: FastifyInstance;
  events: ServerEvent[];
  proj: Project;
  projDir: string;
}

const envs: Env[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.app.close();
    e.ctx.close();
    e.f.cleanup();
  }
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fakeIssues: CommandExecutor = {
  run: async () => ({
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify([{ number: 12, title: 'Add CSV export', body: 'Users want CSV.', url: 'https://github.com/example/ghproj/issues/12' }]),
  }),
};

/**
 * Builds a workspace with three projects:
 *   1. proj is a git repo with a bare origin in the temp folder.
 *   2. notes is a topic project without git.
 *   3. ghproj is a git repo whose origin names GitHub. No test contacts it.
 */
async function setup(runtimeGitVersion: string | null = 'git version 2.56.1'): Promise<Env> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  const projDir = path.join(f.workspace, 'proj');
  g.initRepo(projDir, { 'CLAUDE.md': '# Proj\n', 'src/app.ts': 'export const v = 1;\n' });
  g.addBareOrigin(projDir, path.join(f.root, 'remotes', 'proj.git'));
  f.write('notes/todo.md', 'notes');
  f.record('c--Users-example-workspace-notes', 'n.jsonl', `${HOST_ROOT}\\notes`);
  const ghDir = path.join(f.workspace, 'ghproj');
  g.initRepo(ghDir, { 'CLAUDE.md': '# GH\n' });
  g.git(ghDir, 'remote', 'add', 'origin', 'https://github.com/example/ghproj.git');

  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    runtimeGit: new FixedRuntimeGit(runtimeGitVersion),
    commandExecutor: fakeIssues,
  });
  const events: ServerEvent[] = [];
  ctx.bus.subscribe((e) => events.push(e));
  const app = await buildApp(ctx);
  await addProjects(ctx, ['proj', 'notes', 'ghproj']);
  const proj = ctx.store.getByRelPath('proj')!;
  const env = { f, g, ctx, app, events, proj, projDir };
  envs.push(env);
  return env;
}

async function startTask(e: Env, input: TaskStartInput, projectId = e.proj.id): Promise<{ task: Task; preview: TaskPreview }> {
  const preview = await e.ctx.tasks.preview(projectId, input);
  expect(preview.problems).toEqual([]);
  const task = await e.ctx.tasks.create(projectId, { ...input, planKey: preview.planKey });
  return { task, preview };
}

function porcelain(g: GitFixture, dir: string): string {
  return g.git(dir, 'worktree', 'list', '--porcelain');
}

describe('task worktrees', () => {
  it('previews exactly what start will do, with relative paths on git 2.48 or later', async () => {
    const e = await setup('git version 2.56.1');
    const p = await e.ctx.tasks.preview(e.proj.id, { name: 'Add dark mode' });
    expect(p).toMatchObject({
      mode: 'worktree',
      branch: 'add-dark-mode',
      branchExists: false,
      base: 'main',
      folder: '.claude/worktrees/add-dark-mode',
      addsExcludeEntry: true,
      relativePaths: true,
      changesGitConfig: true,
      runtimeGitVersion: '2.56.1',
      problems: [],
    });
    expect(p.actions.join(' ')).toMatch(/extensions\.relativeworktrees=true/);
    expect(p.actions.join(' ')).toMatch(/\.git\/info\/exclude/);
    // A preview changes nothing.
    expect(existsSync(path.join(e.projDir, '.claude'))).toBe(false);
    expect(readFileSync(path.join(e.projDir, '.git', 'info', 'exclude'), 'utf8')).not.toContain('.claude/worktrees/');
  });

  it('creates a relative-path worktree that git sees as valid, even after the folder moves', async () => {
    const e = await setup('git version 2.48.0');
    const { task } = await startTask(e, { name: 'Go live', doneCriteria: 'The site answers on the public URL.' });
    expect(task).toMatchObject({
      mode: 'worktree',
      branch: 'go-live',
      baseBranch: 'main',
      worktreeRelPath: '.claude/worktrees/go-live',
      worktreeRelative: true,
      status: 'active',
      doneCriteria: 'The site answers on the public URL.',
    });
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'go-live');
    expect(readFileSync(path.join(wt, '.git'), 'utf8').trim()).toBe('gitdir: ../../../.git/worktrees/go-live');
    expect(e.g.git(e.projDir, 'config', '--get', 'extensions.relativeworktrees')).toBe('true');
    expect(readFileSync(path.join(e.projDir, '.git', 'info', 'exclude'), 'utf8')).toContain('.claude/worktrees/');
    expect(porcelain(e.g, e.projDir)).toContain(`worktree ${wt}`);
    expect(porcelain(e.g, e.projDir)).not.toContain('prunable');
    expect(e.g.git(e.projDir, 'branch', '--show-current')).toBe('main');
    expect(e.g.git(e.projDir, 'status', '--porcelain')).toBe('');
    expect(e.events.some((ev) => ev.type === 'task.created')).toBe(true);

    // Move the whole fixture, as the host and the container see different paths (item 8).
    const moved = `${e.f.root}-moved`;
    extraDirs.push(moved);
    renameSync(e.f.root, moved);
    try {
      const movedRepo = path.join(moved, 'workspace', 'proj');
      const movedWt = path.join(movedRepo, '.claude', 'worktrees', 'go-live');
      const list = porcelain(e.g, movedRepo);
      expect(list).toContain(`worktree ${movedWt}`);
      expect(list).not.toContain('prunable');
      expect(e.g.git(movedWt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('go-live');
    } finally {
      renameSync(moved, e.f.root);
    }
  });

  it('uses absolute paths when the runtime git is older than 2.48, and repair fixes a move', async () => {
    const e = await setup('git version 2.40.1');
    const preview = await e.ctx.tasks.preview(e.proj.id, { name: 'Old git task' });
    expect(preview).toMatchObject({ relativePaths: false, changesGitConfig: false });
    expect(preview.actions.join(' ')).toMatch(/older than 2\.48/);
    const { task } = await startTask(e, { name: 'Old git task' });
    expect(task.worktreeRelative).toBe(false);
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'old-git-task');
    expect(readFileSync(path.join(wt, '.git'), 'utf8')).toContain(`gitdir: ${path.join(e.projDir, '.git')}`);
    expect(() => e.g.git(e.projDir, 'config', '--get', 'extensions.relativeworktrees')).toThrow();

    const moved = `${e.f.root}-moved`;
    extraDirs.push(moved);
    renameSync(e.f.root, moved);
    try {
      const movedRepo = path.join(moved, 'workspace', 'proj');
      const movedWt = path.join(movedRepo, '.claude', 'worktrees', 'old-git-task');
      expect(porcelain(e.g, movedRepo)).toContain('prunable');
      await e.ctx.git.worktreeRepair(movedRepo, [movedWt]);
      expect(porcelain(e.g, movedRepo)).not.toContain('prunable');
    } finally {
      renameSync(moved, e.f.root);
    }
    // ACC repairs before it reads the worktree, so the task page still works after the move back.
    const changes = await e.ctx.tasks.changes(task.id);
    expect(changes.files).toEqual([]);
  });

  it('uses absolute paths when the runtime git version is unknown', async () => {
    const e = await setup(null);
    const p = await e.ctx.tasks.preview(e.proj.id, { name: 'Unknown' });
    expect(p.relativePaths).toBe(false);
    expect(p.actions.join(' ')).toMatch(/does not know the runtime's git version/);
  });

  it('adds the exclude entry once and skips it when git already ignores the folder', async () => {
    const e = await setup();
    await startTask(e, { name: 'First' });
    const second = await e.ctx.tasks.preview(e.proj.id, { name: 'Second' });
    expect(second).toMatchObject({ addsExcludeEntry: false, changesGitConfig: false });
    await e.ctx.tasks.create(e.proj.id, { name: 'Second', planKey: second.planKey });
    const exclude = readFileSync(path.join(e.projDir, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l === '.claude/worktrees/')).toHaveLength(1);

    const e2 = await setup();
    e2.g.commit(e2.projDir, 'ignore claude', { '.gitignore': '.claude/\n' });
    const before = readFileSync(path.join(e2.projDir, '.git', 'info', 'exclude'), 'utf8');
    const { preview } = await startTask(e2, { name: 'Ignored already' });
    expect(preview.addsExcludeEntry).toBe(false);
    expect(readFileSync(path.join(e2.projDir, '.git', 'info', 'exclude'), 'utf8')).toBe(before);
  });

  it('refuses to start when the plan changed after the preview', async () => {
    const e = await setup();
    const p = await e.ctx.tasks.preview(e.proj.id, { name: 'Racing' });
    await startTask(e, { name: 'Other first' }); // This adds the exclude entry, which changes the plan.
    await expect(e.ctx.tasks.create(e.proj.id, { name: 'Racing', planKey: p.planKey })).rejects.toBeInstanceOf(ConflictError);
    expect(existsSync(path.join(e.projDir, '.claude', 'worktrees', 'racing'))).toBe(false);
  });

  it('proposes an issue branch, uses an edited name and base, and checks out an existing branch', async () => {
    const e = await setup();
    e.g.git(e.projDir, 'branch', 'release');
    const issue = { number: 12, title: 'Add CSV export', url: 'https://github.com/example/proj/issues/12', body: 'Users want CSV.' };
    const { task } = await startTask(e, { name: 'Add CSV export', issue, base: 'release' });
    expect(task).toMatchObject({
      branch: 'issue-12-add-csv-export',
      baseBranch: 'release',
      source: 'github_issue',
      issueNumber: 12,
      description: 'Users want CSV.',
    });

    e.g.git(e.projDir, 'branch', 'existing-work');
    const p = await e.ctx.tasks.preview(e.proj.id, { name: 'Resume', branch: 'existing-work' });
    expect(p).toMatchObject({ branchExists: true, problems: [] });
    expect(p.actions[0]).toMatch(/existing branch/);
    await e.ctx.tasks.create(e.proj.id, { name: 'Resume', branch: 'existing-work', planKey: p.planKey });

    // The same branch can't be checked out twice, and the same folder can't be reused.
    const again = await e.ctx.tasks.preview(e.proj.id, { name: 'Again', branch: 'existing-work' });
    expect(again.problems.join(' ')).toMatch(/already checked out/);
    const proposal = await e.ctx.tasks.preview(e.proj.id, { name: 'Resume' });
    expect(proposal.branch).toBe('resume');

    const bad = await e.ctx.tasks.preview(e.proj.id, { name: 'x', branch: '--force', base: '-evil' });
    expect(bad.problems.length).toBeGreaterThanOrEqual(2);
    const missingBase = await e.ctx.tasks.preview(e.proj.id, { name: 'x', base: 'nope' });
    expect(missingBase.problems.join(' ')).toMatch(/can't find the base/);
  });

  it('works in the project folder for a topic project without git', async () => {
    const e = await setup();
    const notes = e.ctx.store.getByRelPath('notes')!;
    const { task, preview } = await startTask(e, { name: 'Plan the trip' }, notes.id);
    expect(preview).toMatchObject({ mode: 'project_folder', branch: null, folder: '', addsExcludeEntry: false });
    expect(task.mode).toBe('project_folder');
    expect(e.ctx.tasks.workingFolder(task.id)).toMatchObject({ relPath: '', accPath: notes.containerPath, branch: null });
    await expect(e.ctx.tasks.changes(task.id)).rejects.toBeInstanceOf(ConflictError);
    expect(existsSync(path.join(notes.containerPath, '.claude'))).toBe(false);
  });

  it('works in the main checkout when Dave asks for it', async () => {
    const e = await setup();
    const { task, preview } = await startTask(e, { name: 'Quick fix', mode: 'main_checkout' });
    expect(preview).toMatchObject({ mode: 'main_checkout', branch: 'main', base: 'main', addsExcludeEntry: false, folder: '' });
    expect(task.mode).toBe('main_checkout');
    expect(existsSync(path.join(e.projDir, '.claude'))).toBe(false);
    writeFileSync(path.join(e.projDir, 'src', 'app.ts'), 'export const v = 2;\n');
    const changes = await e.ctx.tasks.changes(task.id);
    expect(changes.files.map((f) => f.path)).toEqual(['src/app.ts']);
    expect(e.ctx.tasks.workingFolder(task.id).relPath).toBe('');
  });

  it('shows changed files, diffs, the tree, and files for a worktree task', async () => {
    const e = await setup();
    const { task } = await startTask(e, { name: 'Feature' });
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'feature');
    e.g.commit(wt, 'feature work', { 'src/app.ts': 'export const v = 2;\n', 'src/new.ts': 'new\n' });
    writeFileSync(path.join(wt, 'draft.md'), 'draft\n');
    const changes = await e.ctx.tasks.changes(task.id);
    expect(changes.files.map((f) => `${f.status}:${f.path}`)).toEqual(['untracked:draft.md', 'modified:src/app.ts', 'added:src/new.ts']);
    expect((await e.ctx.tasks.diff(task.id, 'src/app.ts')).diff).toContain('+export const v = 2;');
    expect((await e.ctx.tasks.tree(task.id, 'src')).entries.map((x) => x.name)).toEqual(['app.ts', 'new.ts']);
    expect((await e.ctx.tasks.file(task.id, 'src/app.ts')).content).toBe('export const v = 2;\n');
    expect((await e.ctx.tasks.file(task.id, 'src/app.ts', 'main')).content).toBe('export const v = 1;\n');
    expect(e.ctx.tasks.workingFolder(task.id)).toMatchObject({ relPath: '.claude/worktrees/feature', worktreeRelative: true });
  });

  it('lists helper-made worktrees next to task worktrees', async () => {
    const e = await setup();
    const { task } = await startTask(e, { name: 'Mine' });
    e.g.git(e.projDir, 'worktree', 'add', '-q', '-b', 'helper', path.join(e.projDir, '.claude', 'worktrees', 'helper'));
    const list = await e.ctx.tasks.worktrees(e.proj.id);
    expect(list[0]).toMatchObject({ kind: 'main', relPath: '', taskId: null });
    expect(list.slice(1).map((w) => [w.kind, w.relPath, w.taskId]).sort()).toEqual([
      ['other', '.claude/worktrees/helper', null],
      ['task', '.claude/worktrees/mine', task.id],
    ]);
  });

  it('marks a task done, warns about unpushed commits, and removes the worktree without deleting the branch', async () => {
    const e = await setup();
    const { task } = await startTask(e, { name: 'Ship it' });
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'ship-it');
    e.g.commit(wt, 'unpushed work', { 'ship.txt': 'ship\n' });
    const remoteRefsBefore = e.g.git(path.join(e.f.root, 'remotes', 'proj.git'), 'for-each-ref');

    await expect(e.ctx.tasks.removeWorktree(task.id)).rejects.toThrow(/Mark the task done/);
    const report = await e.ctx.tasks.markDone(task.id);
    expect(report.task.status).toBe('done');
    expect(report.task.doneAt).not.toBeNull();
    expect(report.unpushed).toMatchObject({ branch: 'ship-it', count: 1, hasRemotes: true });
    expect(report.canRemoveWorktree).toBe(true);

    writeFileSync(path.join(wt, 'stray.txt'), 'x');
    await expect(e.ctx.tasks.removeWorktree(task.id)).rejects.toThrow(/uncommitted/);
    rmSync(path.join(wt, 'stray.txt'));

    const after = await e.ctx.tasks.removeWorktree(task.id);
    expect(existsSync(wt)).toBe(false);
    expect(after.task.worktreeRemovedAt).not.toBeNull();
    expect(after.canRemoveWorktree).toBe(false);
    expect(e.g.git(e.projDir, 'branch', '--list', 'ship-it')).toContain('ship-it');
    expect(e.g.git(path.join(e.f.root, 'remotes', 'proj.git'), 'for-each-ref')).toBe(remoteRefsBefore);
    expect(e.ctx.tasks.workingFolder(task.id)).toMatchObject({ relPath: '', worktreeRemoved: true });
    // The task page still shows the branch's committed changes from the main repo.
    expect((await e.ctx.tasks.changes(task.id)).files.map((f) => f.path)).toEqual(['ship.txt']);
    await expect(e.ctx.tasks.removeWorktree(task.id)).rejects.toThrow(/no worktree/);
    expect(e.events.some((ev) => ev.type === 'task.worktree_removed')).toBe(true);
  });

  it('serializes two starts in the same project', async () => {
    const e = await setup();
    const p1 = await e.ctx.tasks.preview(e.proj.id, { name: 'One', branch: 'one' });
    const [a, b] = await Promise.allSettled([
      e.ctx.tasks.create(e.proj.id, { name: 'One', branch: 'one', planKey: p1.planKey }),
      e.ctx.tasks.create(e.proj.id, { name: 'One', branch: 'one', planKey: p1.planKey }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
  });
});

describe('task API', () => {
  it('lists, previews, creates, gets, and updates tasks', async () => {
    const e = await setup();
    const id = e.proj.id;
    const preview = await e.app.inject({ method: 'POST', url: `/api/projects/${id}/tasks/preview`, payload: { name: 'Api task' } });
    expect(preview.statusCode).toBe(200);
    const p = preview.json().preview as TaskPreview;
    expect(p.branch).toBe('api-task');

    const noKey = await e.app.inject({ method: 'POST', url: `/api/projects/${id}/tasks`, payload: { name: 'Api task' } });
    expect(noKey.statusCode).toBe(400);
    const stale = await e.app.inject({ method: 'POST', url: `/api/projects/${id}/tasks`, payload: { name: 'Api task', planKey: 'stale' } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().details.preview.planKey).toBe(p.planKey);

    const created = await e.app.inject({
      method: 'POST',
      url: `/api/projects/${id}/tasks`,
      payload: { name: 'Api task', modelPin: 'claude-sonnet-5', asanaUrl: 'https://app.asana.com/0/1/2', planKey: p.planKey },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json().task as Task;
    expect(task).toMatchObject({ modelPin: 'claude-sonnet-5', asanaUrl: 'https://app.asana.com/0/1/2' });
    expect(created.json().workingFolder.relPath).toBe('.claude/worktrees/api-task');

    const list = await e.app.inject({ method: 'GET', url: `/api/projects/${id}/tasks` });
    expect(list.json().tasks.map((t: Task) => t.id)).toEqual([task.id]);
    const got = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}` });
    expect(got.json().task.name).toBe('Api task');

    const patched = await e.app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { status: 'waiting', name: 'Renamed' } });
    expect(patched.json().task).toMatchObject({ status: 'waiting', name: 'Renamed' });
    const badStatus = await e.app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { status: 'done' } });
    expect(badStatus.statusCode).toBe(400);
    const badPin = await e.app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { modelPin: 'a b' } });
    expect(badPin.statusCode).toBe(400);
    const badUrl = await e.app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { asanaUrl: 'javascript:alert(1)' } });
    expect(badUrl.statusCode).toBe(400);
    expect(e.events.some((ev) => ev.type === 'task.updated')).toBe(true);

    expect((await e.app.inject({ method: 'GET', url: '/api/tasks/9999' })).statusCode).toBe(404);
    expect((await e.app.inject({ method: 'GET', url: '/api/tasks/abc' })).statusCode).toBe(404);
    expect((await e.app.inject({ method: 'GET', url: '/api/projects/9999/tasks' })).statusCode).toBe(404);
  });

  it('serves changes, diffs, the tree, and files, and rejects injection', async () => {
    const e = await setup();
    const { task } = await startTask(e, { name: 'Views' });
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'views');
    e.g.commit(wt, 'work', { 'src/app.ts': 'export const v = 3;\n' });

    const changes = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/changes` });
    expect(changes.json().changes.files.map((f: { path: string }) => f.path)).toEqual(['src/app.ts']);
    const diff = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/diff?path=src/app.ts` });
    expect(diff.json().diff).toContain('+export const v = 3;');
    const allDiff = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/diff` });
    expect(allDiff.json().truncated).toBe(false);
    const tree = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/tree` });
    expect(tree.json().entries.map((x: { name: string }) => x.name)).toEqual(['src', 'CLAUDE.md']);
    const file = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/file?path=CLAUDE.md` });
    expect(file.json().content).toBe('# Proj\n');

    const marker = path.join(e.f.root, 'pwned');
    for (const url of [
      `/api/tasks/${task.id}/file?path=../../../../etc/passwd`,
      `/api/tasks/${task.id}/file?path=/etc/passwd`,
      `/api/tasks/${task.id}/file?path=.git/config`,
      `/api/tasks/${task.id}/file?path=CLAUDE.md&ref=--output=${encodeURIComponent(marker)}`,
      `/api/tasks/${task.id}/tree?ref=-p`,
      `/api/tasks/${task.id}/tree?path=..`,
      `/api/tasks/${task.id}/diff?path=../x`,
      `/api/tasks/${task.id}/file`,
    ]) {
      const res = await e.app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(400);
    }
    expect(existsSync(marker)).toBe(false);
    expect((await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/file?path=missing.txt` })).statusCode).toBe(404);
    expect((await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/tree?ref=no-such` })).statusCode).toBe(404);
  });

  it('serves branches, worktrees, and issues', async () => {
    const e = await setup();
    const branches = await e.app.inject({ method: 'GET', url: `/api/projects/${e.proj.id}/branches` });
    expect(branches.json().branches).toMatchObject({ defaultBranch: 'main', current: { branch: 'main' } });
    const wts = await e.app.inject({ method: 'GET', url: `/api/projects/${e.proj.id}/worktrees` });
    expect(wts.json().worktrees).toHaveLength(1);
    const notes = e.ctx.store.getByRelPath('notes')!;
    expect((await e.app.inject({ method: 'GET', url: `/api/projects/${notes.id}/branches` })).statusCode).toBe(409);

    const gh = e.ctx.store.getByRelPath('ghproj')!;
    const issues = await e.app.inject({ method: 'GET', url: `/api/projects/${gh.id}/issues` });
    expect(issues.json().issues).toEqual([
      { number: 12, title: 'Add CSV export', body: 'Users want CSV.', url: 'https://github.com/example/ghproj/issues/12' },
    ]);
    const none = await e.app.inject({ method: 'GET', url: `/api/projects/${e.proj.id}/issues` });
    expect(none.json().issues).toEqual([]);
  });

  it("reports 503 for issues when the project's runtime can't run gh", async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    g.initRepo(path.join(f.workspace, 'gh'), { 'CLAUDE.md': '# x' });
    g.git(path.join(f.workspace, 'gh'), 'remote', 'add', 'origin', 'https://github.com/example/gh.git');
    const ctx = createContext(f.config, { describer: new FakeDescriber(), gitRunner: g.runner });
    const app = await buildApp(ctx);
    envs.push({ f, g, ctx, app, events: [], proj: null as unknown as Project, projDir: '' });
    await addProjects(ctx, ['gh']);
    const id = ctx.store.getByRelPath('gh')!.id;
    // M2 runs gh only as the project's own account (spec 6.10 and 6.13, item 1.3).
    const res = await app.inject({ method: 'GET', url: `/api/projects/${id}/issues` });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/no version control account/);
    // With an account, the runtime must start first. Docker is disabled in tests.
    useAccount(ctx, id, PERSONAL);
    const res2 = await app.inject({ method: 'GET', url: `/api/projects/${id}/issues` });
    expect(res2.statusCode).toBe(503);
    expect(res2.json().error).toMatch(/container is not ready/);
  });

  it('reports 503 for issues when the account is not on GitHub', async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    g.initRepo(path.join(f.workspace, 'gh-other'), { 'CLAUDE.md': '# x' });
    g.git(path.join(f.workspace, 'gh-other'), 'remote', 'add', 'origin', 'https://github.com/example/gh-other.git');
    const ctx = createContext(f.config, { describer: new FakeDescriber(), gitRunner: g.runner });
    const app = await buildApp(ctx);
    envs.push({ f, g, ctx, app, events: [], proj: null as unknown as Project, projDir: '' });
    await addProjects(ctx, ['gh-other']);
    const id = ctx.store.getByRelPath('gh-other')!.id;
    useAccount(ctx, id, NAS);
    const res = await app.inject({ method: 'GET', url: `/api/projects/${id}/issues` });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/GitHub/);
  });

  it('marks done and removes the worktree only with confirmation', async () => {
    const e = await setup();
    const { task } = await startTask(e, { name: 'Finish' });
    // ACC removes an empty worktree by itself, so this one holds a pushed commit.
    const wt = path.join(e.projDir, '.claude', 'worktrees', 'finish');
    e.g.commit(wt, 'work', { 'a.txt': 'a' });
    e.g.git(wt, 'push', '-q', 'origin', 'finish');
    const done = await e.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/done` });
    expect(done.json()).toMatchObject({ canRemoveWorktree: true, unpushed: { count: 0 } });
    const report = await e.app.inject({ method: 'GET', url: `/api/tasks/${task.id}/done-report` });
    expect(report.json().canRemoveWorktree).toBe(true);
    const unconfirmed = await e.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/worktree/remove`, payload: {} });
    expect(unconfirmed.statusCode).toBe(400);
    const removed = await e.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/worktree/remove`, payload: { confirm: true } });
    expect(removed.statusCode).toBe(200);
    expect(existsSync(path.join(e.projDir, '.claude', 'worktrees', 'finish'))).toBe(false);
    expect(execFileSync('git', ['branch', '--list', 'finish'], { cwd: e.projDir, env: e.g.env, encoding: 'utf8' })).toContain('finish');
    const reopened = await e.app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { status: 'active' } });
    expect(reopened.json().task).toMatchObject({ status: 'active', doneAt: null });
  });
});

describe('volume project tasks (milestone M22)', () => {
  /**
   * Builds one volume project whose git runs through a fake "docker exec"
   * (test/helpers/fake-container-exec.ts) against a real repo, instead of
   * through ACC's own local git. The project's containerPath is set to that
   * repo's real folder, the way a volume project's containerPath names the
   * one path its own container mounts, with no separate host path to
   * translate.
   */
  async function setupVolume(): Promise<{ f: Fixture; g: GitFixture; ctx: AppContext; app: FastifyInstance; project: Project; root: string }> {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    const root = path.join(f.root, 'vol-demo-container');
    g.initRepo(root, { 'CLAUDE.md': '# Vol Demo\n', 'src/app.ts': 'export const v = 1;\n' });
    g.addBareOrigin(root, path.join(f.root, 'remotes', 'vol-demo.git'));

    const exec = createFakeContainerExec(root, g.env);
    const ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      gitRunner: g.runner,
      runtimeGit: new FixedRuntimeGit('git version 2.56.1'),
      volumeExec: exec,
    });
    const app = await buildApp(ctx);
    let project = ctx.store.addVolumeProject(
      { slug: 'vol-demo', name: 'Vol Demo', volumeName: 'acc-dev-project-vol-demo', facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    // A volume project's containerPath is the one path its own container
    // mounts (DEVELOPING.md, "Add a project by git origin", item 8). This
    // test gives it the fake's real folder directly, so git and the shell
    // see exactly the path this test runs git against, the way the real
    // container's own git would.
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(root, project.id);
    project = ctx.store.get(project.id)!;
    envs.push({ f, g, ctx, app, events: [], proj: project, projDir: root });
    return { f, g, ctx, app, project, root };
  }

  it('creates a branch and worktree inside the container, reads them there, and removes the worktree without deleting the branch', async () => {
    const { f, g, ctx, project, root } = await setupVolume();
    const bareOrigin = path.join(f.root, 'remotes', 'vol-demo.git');

    const preview = await ctx.tasks.preview(project.id, { name: 'Add dark mode' });
    expect(preview).toMatchObject({
      mode: 'worktree',
      branch: 'add-dark-mode',
      branchExists: false,
      base: 'main',
      relativePaths: true,
      problems: [],
    });
    expect(preview.actions.join(' ')).toContain('is stored in ACC volume acc-dev-project-vol-demo');

    const task = await ctx.tasks.create(project.id, { name: 'Add dark mode', planKey: preview.planKey });
    expect(task).toMatchObject({
      mode: 'worktree',
      branch: 'add-dark-mode',
      worktreeRelPath: '.claude/worktrees/add-dark-mode',
      worktreeRelative: true,
    });

    const wt = path.join(root, '.claude', 'worktrees', 'add-dark-mode');
    expect(existsSync(wt)).toBe(true);
    expect(g.git(root, 'config', '--get', 'extensions.relativeworktrees')).toBe('true');
    expect(readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')).toContain('.claude/worktrees/');
    expect(ctx.tasks.workingFolder(task.id)).toMatchObject({
      relPath: '.claude/worktrees/add-dark-mode',
      accPath: path.join(root, '.claude', 'worktrees', 'add-dark-mode'),
      branch: 'add-dark-mode',
      worktreeRelative: true,
    });

    // The branch and worktree lists, and the file views, all read through
    // the container (the fake exec), the same as for a workspace project.
    g.commit(wt, 'dark mode', { 'src/app.ts': 'export const v = 2;\n' });
    // An untracked file's content comes from the container too (a verifier
    // finding on GitService.readWorkingFile): ACC's own filesystem has no
    // copy of a volume project's worktree to read it from instead.
    g.write(wt, { 'draft.md': 'notes\n' });
    const changes = await ctx.tasks.changes(task.id);
    expect(changes.files.map((x) => `${x.status}:${x.path}`).sort()).toEqual(['modified:src/app.ts', 'untracked:draft.md']);
    expect((await ctx.tasks.diff(task.id, 'src/app.ts')).diff).toContain('+export const v = 2;');
    expect((await ctx.tasks.diff(task.id, 'draft.md')).diff).toContain('+notes');
    expect((await ctx.tasks.tree(task.id)).entries.map((x) => x.name)).toEqual(['src', 'CLAUDE.md']);
    expect((await ctx.tasks.file(task.id, 'src/app.ts')).content).toBe('export const v = 2;\n');
    expect((await ctx.tasks.file(task.id, 'src/app.ts', 'main')).content).toBe('export const v = 1;\n');
    // Commit the untracked file so the worktree is clean again for the
    // removal below, which refuses a dirty worktree.
    g.commit(wt, 'add draft', { 'draft.md': 'notes\n' });

    const branches = await ctx.tasks.branches(project.id);
    expect(branches.local.map((b) => b.name).sort()).toEqual(['add-dark-mode', 'main']);
    const worktrees = await ctx.tasks.worktrees(project.id);
    expect(worktrees.map((w) => [w.kind, w.relPath, w.taskId])).toEqual([
      ['main', '', null],
      ['task', '.claude/worktrees/add-dark-mode', task.id],
    ]);

    // Finish and remove the worktree through the container. ACC never
    // deletes the branch and never pushes it (spec section 6.13, item 11).
    const remoteRefsBefore = g.git(bareOrigin, 'for-each-ref');
    const report = await ctx.tasks.markDone(task.id);
    expect(report.unpushed).toMatchObject({ branch: 'add-dark-mode', hasRemotes: true });
    expect(report.canRemoveWorktree).toBe(true);
    const after = await ctx.tasks.removeWorktree(task.id);
    expect(existsSync(wt)).toBe(false);
    expect(after.task.worktreeRemovedAt).not.toBeNull();
    expect(g.git(root, 'branch', '--list', 'add-dark-mode')).toContain('add-dark-mode');
    expect(g.git(bareOrigin, 'for-each-ref')).toBe(remoteRefsBefore);
  });

  it('reports a problem, instead of crashing, when the container cannot confirm the folder', async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    const root = path.join(f.root, 'vol-broken-container');
    g.initRepo(root, { 'CLAUDE.md': '# Broken\n' });
    const ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      gitRunner: g.runner,
      runtimeGit: new FixedRuntimeGit('git version 2.56.1'),
      volumeExec: { run: async () => ({ exitCode: 1, stdout: '', stderr: 'the container is not running' }) },
    });
    const app = await buildApp(ctx);
    let project = ctx.store.addVolumeProject(
      { slug: 'vol-broken', name: 'Vol Broken', volumeName: 'acc-dev-project-vol-broken', facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(root, project.id);
    project = ctx.store.get(project.id)!;
    envs.push({ f, g, ctx, app, events: [], proj: project, projDir: root });

    // The container can't even confirm the folder exists, so the preview
    // reports a problem instead of silently offering a project-folder task.
    const preview = await ctx.tasks.preview(project.id, { name: 'Add dark mode' });
    expect(preview.mode).toBe('project_folder');
    expect(preview.problems).toEqual(['The project folder is missing.']);
  });

  it('blocks the task, instead of offering a quiet project-folder fallback, when ACC has no executor for the container at all', async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    const root = path.join(f.root, 'vol-unwired-container');
    g.initRepo(root, { 'CLAUDE.md': '# Unwired\n' });
    // No volumeExec and no commandExecutor override: context.ts always
    // falls back to its own RuntimeTaskAdapter, so this test builds the
    // TaskService directly instead, the one way to see ACC with no executor
    // for a volume project's container at all.
    const ctx = createContext(f.config, { describer: new FakeDescriber(), gitRunner: g.runner, runtimeGit: new FixedRuntimeGit('git version 2.56.1') });
    const app = await buildApp(ctx);
    let project = ctx.store.addVolumeProject(
      { slug: 'vol-unwired', name: 'Vol Unwired', volumeName: 'acc-dev-project-vol-unwired', facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(root, project.id);
    project = ctx.store.get(project.id)!;
    envs.push({ f, g, ctx, app, events: [], proj: project, projDir: root });

    // A bare TaskService with no volumeExec at all, the one way to see ACC
    // with no executor for a volume project's container (milestone M22).
    const bareTasks = new TaskService({
      store: ctx.store,
      tasks: new TaskStore(ctx.db),
      git: ctx.git,
      bus: ctx.bus,
      runtimeGit: new FixedRuntimeGit('git version 2.56.1'),
      issues: new GhIssueSource(new UnavailableExecutor()),
    });
    const preview = await bareTasks.preview(project.id, { name: 'Add dark mode' });
    expect(preview.mode).toBe('project_folder');
    expect(preview.problems).toEqual([
      "ACC could not reach this project's container, so it cannot create the task's branch and worktree. ACC has no way to run git inside this project's own container yet. Retry once the container can start.",
    ]);
  });

  it('still offers a non-blocking project-folder task when the project reaches its container but truly has no git repo', async () => {
    const f = makeFixture();
    const g = makeGitFixture(f.root);
    const root = path.join(f.root, 'vol-no-git');
    // A plain folder, never `git init`-ed, so it has no .git at all.
    g.write(root, { 'README.md': '# No Git\n' });
    const exec = createFakeContainerExec(root, g.env);
    const ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      gitRunner: g.runner,
      runtimeGit: new FixedRuntimeGit('git version 2.56.1'),
      volumeExec: exec,
    });
    let project = ctx.store.addVolumeProject(
      { slug: 'vol-no-git', name: 'Vol No Git', volumeName: 'acc-dev-project-vol-no-git', facts: { kind: 'repo', hasDevcontainer: false, hasGit: false, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(root, project.id);
    project = ctx.store.get(project.id)!;

    // The container is reachable and the folder exists, but it is not a git
    // repo at all. This is not a reachability problem, so Start stays
    // enabled and the task works in the project folder, as before M22.
    const preview = await ctx.tasks.preview(project.id, { name: 'Add dark mode' });
    expect(preview.mode).toBe('project_folder');
    expect(preview.problems).toEqual([]);
    expect(preview.actions.join(' ')).toContain('The project has no git repo, so ACC creates no branch and no worktree.');
  });
});
