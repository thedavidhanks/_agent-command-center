// Tests for putting an existing project on the NAS and for pushing to it (spec
// section 6.11, items 8 to 10). The NAS is a folder under the system temp
// folder. A stand-in for `ssh` runs each remote command locally, so git really
// pushes, and no test reaches a real NAS.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { run, SshNasGitExecutor, type ExecResult, type SshExecutor, type SshTarget } from '../src/server/creation/executors.js';
import { ignoreLine, looksSecret } from '../src/server/nas-projects/leave-out.js';
import { SafeDir } from '../src/server/nas-projects/safe-dir.js';
import { gitErrorLine, nasRepoPath, RECEIVE } from '../src/server/nas-projects/service.js';
import type { NasActionResult, NasLinkPreview, NasProjectStatus, NasPushPreview } from '../src/shared/nas-projects.js';
import type { Project } from '../src/shared/types.js';
import { NAS, PERSONAL, seedAccounts } from './helpers/accounts.js';
import { addProjects } from './helpers/add-projects.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';
import type { NasAccount } from '../src/server/accounts/store.js';

const HOST_KEY = 'placeholder ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZBS0VLRVlGQUtFS0VZRkFLRUtFWUZBS0VLRVlGQUtF\n';

class LocalSsh implements SshExecutor {
  calls: string[] = [];
  fail: ((command: string) => boolean) | null = null;
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  async run(_target: SshTarget, command: string): Promise<ExecResult> {
    this.calls.push(command);
    if (this.fail?.(command)) return { code: 255, stdout: '', stderr: 'Connection closed by the NAS.' };
    return run('sh', ['-c', command], { env: this.env });
  }
}

interface Env {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  app: FastifyInstance;
  ssh: LocalSsh;
  /** The base path on the pretend NAS. */
  base: string;
  setHostKey(line: string): void;
  nasGit: SshNasGitExecutor;
}

const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.app.close();
    await e.ctx.close();
    e.f.cleanup();
  }
});

async function setup(): Promise<Env> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  const base = path.join(f.root, 'nas', 'git-workspace');
  mkdirSync(base, { recursive: true });
  // Git calls `ssh [options] user@host "<command>"`. The stand-in runs the last word.
  const bin = path.join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
  chmodSync(path.join(bin, 'ssh'), 0o755);
  const ssh = new LocalSsh(g.env);
  let hostKey = HOST_KEY;
  const nasGit = new SshNasGitExecutor({ ...g.env, PATH: `${bin}:${process.env.PATH}` });
  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    sshExecutor: ssh,
    nasGitExecutor: nasGit,
    hostKeyScanner: { scan: async () => ({ code: 0, stdout: hostKey, stderr: '' }) },
  });
  const app = await buildApp(ctx);
  const account: NasAccount = { ...NAS, identifier: 'nas-user@nas-host:22', settings: { host: 'nas-host', user: 'nas-user', port: 22, basePath: base } };
  seedAccounts(ctx, PERSONAL, account);
  const nas = ctx.nas.for(account);
  nas.generateKey();
  await nas.trustHostKey((await nas.checkHostKey()).scanned!.fingerprint);
  const e: Env = { f, g, ctx, app, ssh, base, setHostKey: (line) => (hostKey = line), nasGit };
  envs.push(e);
  return e;
}

const dirOf = (e: Env, rel: string) => path.join(e.f.workspace, rel);

async function add(e: Env, rel: string): Promise<Project> {
  return (await addProjects(e.ctx, [rel], { account: null, index: false }))[0]!;
}

async function status(e: Env, id: number): Promise<NasProjectStatus> {
  return (await e.app.inject({ url: `/api/projects/${id}/nas` })).json().status;
}

async function post(e: Env, id: number, what: string, payload: object) {
  return e.app.inject({ method: 'POST', url: `/api/projects/${id}/nas/${what}`, payload });
}

async function previewLink(e: Env, id: number, extra: object = {}): Promise<NasLinkPreview> {
  const res = await post(e, id, 'link/preview', { accountId: 'nas', repoName: 'garden', ...extra });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().preview;
}

async function link(e: Env, id: number, extra: object = {}): Promise<NasActionResult> {
  const p = await previewLink(e, id, extra);
  expect(p.problems).toEqual([]);
  const res = await post(e, id, 'link', { accountId: 'nas', repoName: 'garden', ...extra, planKey: p.planKey });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().result;
}

async function previewPush(e: Env, id: number, branch = 'main'): Promise<NasPushPreview> {
  const res = await post(e, id, 'push/preview', { branch });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().preview;
}

async function push(e: Env, id: number, branch = 'main'): Promise<NasActionResult> {
  const p = await previewPush(e, id, branch);
  expect(p.problems).toEqual([]);
  const res = await post(e, id, 'push', { branch, planKey: p.planKey });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().result;
}

/** A plain folder with notes, a secret, and a dependency folder. */
function notes(e: Env, rel = 'garden'): string {
  e.g.write(dirOf(e, rel), {
    'plan.md': '# Plan\n',
    'beds/north [1].md': 'Beans\n',
    '.env': 'TOKEN=abc\n',
    'node_modules/pkg/index.js': 'x\n',
  });
  return dirOf(e, rel);
}

describe('putting a folder without git on the NAS', () => {
  it('previews the exact files and writes nothing', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    expect(await status(e, p.id)).toMatchObject({ mode: 'link', suggestedAccountId: 'nas', suggestedRepoName: 'garden' });
    const preview = await previewLink(e, p.id);
    expect(preview.problems).toEqual([]);
    expect(preview.files).toEqual(['beds/north [1].md', 'plan.md']);
    expect(preview.secrets).toEqual(['.env']);
    expect(preview.url).toBe(`ssh://nas-user@nas-host${e.base}/garden.git`);
    expect(preview.warnings.join(' ')).toMatch(/leaves out 1 file that may hold secrets/);
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
    expect(existsSync(path.join(e.base, 'garden.git'))).toBe(false);
  });

  it('commits, creates the folder on the NAS, and pushes', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    const result = await link(e, p.id);
    expect(result.steps.map((s) => [s.step, s.ok])).toEqual([['account', true], ['git', true], ['remote', true], ['push', true]]);
    const bare = path.join(e.base, 'garden.git');
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(e.g.git(dir, 'rev-parse', 'HEAD'));
    expect(e.g.git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['beds/north [1].md', 'plan.md']);
    expect(e.g.git(dir, 'log', '-1', '--format=%an <%ae>')).toBe('Jane Example <jane@example.invalid>');
    // The folder is clean, so a later "git add -A" does not pick up the secret either.
    expect(e.g.git(dir, 'status', '--porcelain')).toBe('');
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('TOKEN=abc\n');
    expect(e.g.git(dir, 'rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe('origin/main');
    expect(e.ctx.store.get(p.id)).toMatchObject({ hasGit: true, vcAccountId: 'nas', accountProblem: null });
    expect(await status(e, p.id)).toMatchObject({ mode: 'push', branches: ['main'] });
  });

  it('commits the secrets only when Dave asks for it', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    expect((await link(e, p.id, { includeSecrets: true })).ok).toBe(true);
    expect(e.g.git(dir, 'ls-files').split('\n')).toContain('.env');
  });

  it('applies .gitignore, and leaves out a repo inside the folder', async () => {
    const e = await setup();
    const dir = notes(e);
    e.g.write(dir, { '.gitignore': 'build/\n', 'build/out.js': 'x' });
    e.g.initRepo(path.join(dir, 'inner'), { 'a.txt': 'a' });
    const p = await add(e, 'garden');
    const preview = await previewLink(e, p.id);
    expect(preview.files).toEqual(['.gitignore', 'beds/north [1].md', 'plan.md']);
    expect(preview.warnings.join(' ')).toMatch(/1 other git repo, which ACC leaves out: inner\//);
  });

  it('creates missing folders above the repo, and says so', async () => {
    const e = await setup();
    notes(e);
    rmSync(path.dirname(e.base), { recursive: true });
    const p = await add(e, 'garden');
    expect((await previewLink(e, p.id)).warnings.join(' ')).toMatch(/base path .* does not exist on the NAS/);
    expect((await link(e, p.id)).ok).toBe(true);
    expect(existsSync(path.join(e.base, 'garden.git', 'HEAD'))).toBe(true);
  });

  it('refuses a stale plan, a taken name, a bad name, and an untrusted host key', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    const preview = await previewLink(e, p.id);
    e.g.write(dir, { 'new.md': 'new' });
    const stale = await post(e, p.id, 'link', { accountId: 'nas', repoName: 'garden', planKey: preview.planKey });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().preview.files).toContain('new.md');
    expect(existsSync(path.join(dir, '.git'))).toBe(false);

    mkdirSync(path.join(e.base, 'garden.git'));
    expect((await previewLink(e, p.id)).problems.join(' ')).toMatch(/already has .*garden\.git/);
    expect((await previewLink(e, p.id, { repoName: '../up' })).problems.join(' ')).toMatch(/repo name/);
    e.setHostKey(HOST_KEY.replace('AAAAIEZBS0', 'AAAAIEZBS1'));
    expect((await previewLink(e, p.id, { repoName: 'other' })).problems.join(' ')).toMatch(/host key changed/);
  });

  it('leaves nothing behind after a failed commit, so Dave can try again', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    const realRun = e.g.runner.run.bind(e.g.runner);
    e.g.runner.run = (args, opts) => (args.includes('commit') ? Promise.reject(new Error('The disk is full.')) : realRun(args, opts));
    const preview = await previewLink(e, p.id);
    const res = await post(e, p.id, 'link', { accountId: 'nas', repoName: 'garden', planKey: preview.planKey });
    expect(res.json().result).toMatchObject({ ok: false });
    expect(res.json().result.steps.at(-1).message).toMatch(/disk is full/);
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['.env', 'beds', 'node_modules', 'plan.md']);
    e.g.runner.run = realRun;
    expect((await link(e, p.id)).ok).toBe(true);
  });

  it('keeps the first commit when the NAS fails, and finishes on the next try', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    e.ssh.fail = (c) => c.includes('git init');
    const first = await link(e, p.id);
    expect(first.steps.map((s) => s.ok)).toEqual([true, true, false]);
    const head = e.g.git(dir, 'rev-parse', 'HEAD');
    e.ssh.fail = null;
    const second = await link(e, p.id);
    expect(second.steps.map((s) => s.step)).toEqual(['remote', 'push']);
    expect(e.g.git(path.join(e.base, 'garden.git'), 'rev-parse', 'main')).toBe(head);
  });
});

describe('putting an existing repo on the NAS', () => {
  it('pushes the history as it is and warns about uncommitted changes', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    e.g.commit(dir, 'Second', { 'b.md': 'b' });
    e.g.write(dir, { 'c.md': 'c' });
    const p = await add(e, 'garden');
    const preview = await previewLink(e, p.id);
    expect(preview.files).toEqual([]);
    expect(preview.warnings.join(' ')).toMatch(/not committed/);
    expect((await link(e, p.id)).ok).toBe(true);
    expect(e.g.git(path.join(e.base, 'garden.git'), 'rev-list', '--count', 'main')).toBe('2');
    expect(e.g.git(dir, 'status', '--porcelain')).toBe('?? c.md');
  });

  it('offers nothing for a GitHub project, and refuses a linked .git', async () => {
    const e = await setup();
    e.g.initRepo(dirOf(e, 'hub'), { 'a.md': 'a' });
    e.g.git(dirOf(e, 'hub'), 'remote', 'add', 'origin', 'https://github.com/octo-personal/hub.git');
    const hub = await add(e, 'hub');
    expect(await status(e, hub.id)).toMatchObject({ mode: 'none', reason: null });
    expect((await previewLink(e, hub.id)).problems.join(' ')).toMatch(/already has the remote/);

    mkdirSync(dirOf(e, 'linked'));
    symlinkSync(path.join(dirOf(e, 'hub'), '.git'), path.join(dirOf(e, 'linked'), '.git'));
    const linked = await add(e, 'linked');
    // The linked repo's remote is GitHub, so the page says nothing about the NAS.
    expect(await status(e, linked.id)).toMatchObject({ mode: 'none', reason: null });
    expect((await previewLink(e, linked.id)).problems.join(' ')).toMatch(/a file or a link/);
  });
});

describe('pushing later commits', () => {
  async function linked(): Promise<{ e: Env; dir: string; p: Project; bare: string }> {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    expect((await link(e, p.id)).ok).toBe(true);
    return { e, dir, p, bare: path.join(e.base, 'garden.git') };
  }

  it('lists and pushes the new commits, and then has nothing to push', async () => {
    const { e, dir, p, bare } = await linked();
    expect(await previewPush(e, p.id)).toMatchObject({ upToDate: true, commitCount: 0 });
    const sha = e.g.commit(dir, 'Add tomatoes', { 'tomatoes.md': 't' });
    const preview = await previewPush(e, p.id);
    expect(preview).toMatchObject({ upToDate: false, createsRepo: false, commitCount: 1, commits: [{ sha, subject: 'Add tomatoes' }] });
    expect((await push(e, p.id)).steps.map((s) => s.step)).toEqual(['push']);
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(sha);
    expect(e.g.git(dir, 'rev-parse', 'origin/main')).toBe(sha);
    expect((await previewPush(e, p.id)).upToDate).toBe(true);
  });

  it('creates the folder on the NAS when it is missing', async () => {
    const { e, dir, p, bare } = await linked();
    rmSync(bare, { recursive: true });
    const preview = await previewPush(e, p.id);
    expect(preview.createsRepo).toBe(true);
    expect(preview.actions[0]).toMatch(/has no repo at .*garden\.git.*creates that folder/);
    expect((await push(e, p.id)).steps.map((s) => s.step)).toEqual(['remote', 'push']);
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(e.g.git(dir, 'rev-parse', 'HEAD'));
  });

  it('pushes a task branch from a worktree', async () => {
    const { e, dir, p, bare } = await linked();
    const tree = path.join(dir, '.claude', 'worktrees', 'task');
    e.g.git(dir, 'worktree', 'add', '-q', '-b', 'task', tree);
    const sha = e.g.commit(tree, 'Task work', { 'task.md': 't' });
    expect((await status(e, p.id)).branches).toEqual(['main', 'task']);
    expect((await push(e, p.id, 'task')).ok).toBe(true);
    expect(e.g.git(bare, 'rev-parse', 'task')).toBe(sha);
  });

  it('never overwrites commits on the NAS', async () => {
    const { e, dir, p, bare } = await linked();
    const other = path.join(e.f.root, 'other');
    e.g.git(e.f.root, 'clone', '-q', bare, other);
    const theirs = e.g.commit(other, 'From another machine', { 'x.md': 'x' });
    e.g.git(other, 'push', '-q', 'origin', 'main');
    e.g.commit(dir, 'From here', { 'y.md': 'y' });
    const preview = await previewPush(e, p.id);
    expect(preview.problems.join(' ')).toMatch(/commits that this project's branch lacks/);
    expect((await post(e, p.id, 'push', { branch: 'main', planKey: preview.planKey })).statusCode).toBe(409);
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(theirs);
  });

  it('refuses a plan that is older than the newest commit', async () => {
    const { e, dir, p } = await linked();
    e.g.commit(dir, 'One', { '1.md': '1' });
    const preview = await previewPush(e, p.id);
    e.g.commit(dir, 'Two', { '2.md': '2' });
    const res = await post(e, p.id, 'push', { branch: 'main', planKey: preview.planKey });
    expect(res.statusCode).toBe(409);
    expect(res.json().preview.commitCount).toBe(2);
  });

  it("ignores what an agent wrote into the project's own git config", async () => {
    const { e, dir, p, bare } = await linked();
    const victim = path.join(e.base, 'victim.git');
    e.g.git(e.base, 'init', '-q', '--bare', '-b', 'main', victim);
    const marker = path.join(e.f.root, 'ran');
    const url = `ssh://nas-user@nas-host${bare}`;
    e.g.git(dir, 'config', `url.ssh://nas-user@nas-host${victim}.insteadOf`, url);
    e.g.git(dir, 'config', 'remote.origin.pushurl', `ssh://nas-user@nas-host${victim}`);
    e.g.git(dir, 'config', 'remote.origin.receivepack', `touch ${marker}; git receive-pack`);
    e.g.git(dir, 'config', 'core.sshCommand', `touch ${marker}; ssh`);
    const sha = e.g.commit(dir, 'Work', { 'w.md': 'w' });
    expect((await push(e, p.id)).ok).toBe(true);
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(sha);
    expect(e.g.git(victim, 'for-each-ref')).toBe('');
    expect(existsSync(marker)).toBe(false);
  });

  it("uses only the project's own account, and refuses a path outside the base path", async () => {
    const { e, dir, p } = await linked();
    e.g.git(dir, 'remote', 'set-url', 'origin', 'ssh://nas-user@nas-host/etc/other.git');
    const outside = await post(e, p.id, 'push/preview', { branch: 'main' });
    expect(outside.statusCode).toBe(409);
    expect(outside.json().error).toMatch(/outside the NAS account's base path/);
    e.ctx.store.setAccounts(p.id, { vcAccountId: 'personal', asanaAccountId: null });
    const res = await post(e, p.id, 'push/preview', { branch: 'main' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/does not use a NAS account/);
  });

  it('refuses an unknown branch and an option in place of a branch', async () => {
    const { e, p } = await linked();
    expect((await previewPush(e, p.id, 'nope')).problems.join(' ')).toMatch(/no branch "nope"/);
    expect((await post(e, p.id, 'push/preview', { branch: '--mirror' })).statusCode).toBe(400);
  });
});

describe('a .git folder that an agent changed', () => {
  async function linked(): Promise<{ e: Env; dir: string; p: Project; bare: string; marker: string }> {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    expect((await link(e, p.id)).ok).toBe(true);
    return { e, dir, p, bare: path.join(e.base, 'garden.git'), marker: path.join(e.f.root, 'ran') };
  }

  it("never writes another project's branches through a link", async () => {
    const { e, dir, p } = await linked();
    const other = dirOf(e, 'other');
    e.g.initRepo(other, { 'a.txt': 'a' });
    const before = e.g.git(other, 'rev-parse', 'main');
    e.g.commit(dir, 'Work', { 'w.md': 'w' });
    rmSync(path.join(dir, '.git/refs/remotes/origin'), { recursive: true, force: true });
    symlinkSync('../../../../other/.git/refs/heads', path.join(dir, '.git/refs/remotes/origin'));
    expect((await push(e, p.id)).ok).toBe(true);
    expect(e.g.git(other, 'rev-parse', 'main')).toBe(before);
  });

  it('refuses a repo with linked or borrowed objects, and one that is part of another repo', async () => {
    const { e, dir, p } = await linked();
    const other = dirOf(e, 'other');
    e.g.initRepo(other, { 'a.txt': 'a' });
    const refused = async () => (await post(e, p.id, 'push/preview', { branch: 'main' })).json().error as string;
    const alternates = path.join(dir, '.git/objects/info/alternates');
    mkdirSync(path.dirname(alternates), { recursive: true });
    writeFileSync(alternates, `${other}/.git/objects\n`);
    expect(await refused()).toMatch(/borrows commits/);
    rmSync(alternates);
    writeFileSync(path.join(dir, '.git/commondir'), '../../other/.git\n');
    expect(await refused()).toMatch(/part of another repo/);
    rmSync(path.join(dir, '.git/commondir'));
    rmSync(path.join(dir, '.git/objects'), { recursive: true });
    symlinkSync('../../other/.git/objects', path.join(dir, '.git/objects'));
    expect(await refused()).toMatch(/holds a link, \.git\/objects/);
  });

  it('runs no program that the repo names: hooks, filters, lazy fetches, and submodule filters', async () => {
    const { e, dir, p, marker } = await linked();
    const sub = path.join(dir, 'sub');
    e.g.initRepo(sub, { 'a.txt': 'a\n' });
    e.g.git(dir, 'add', 'sub');
    e.g.git(dir, 'commit', '-q', '-m', 'Add a submodule');
    appendFileSync(path.join(sub, '.git/config'), `[filter "q"]\n\tclean = "touch ${marker}; cat"\n`);
    mkdirSync(path.join(sub, '.git/info'), { recursive: true });
    writeFileSync(path.join(sub, '.git/info/attributes'), '* filter=q\n');
    writeFileSync(path.join(sub, 'a.txt'), 'b\n');
    for (const event of ['reference-transaction', 'pre-push', 'post-index-change']) {
      e.g.git(dir, 'config', `hook.${event}x.command`, `touch ${marker};:`);
      e.g.git(dir, 'config', `hook.${event}x.event`, event);
    }
    // A name with "=" in it once escaped ACC's override.
    appendFileSync(path.join(dir, '.git/config'), `[filter "a=b"]\n\tclean = "touch ${marker}; cat"\n`);
    writeFileSync(path.join(dir, '.git/info/attributes'), '* filter=a=b\n');
    writeFileSync(path.join(dir, 'plan.md'), '# Plum\n');
    rmSync(marker, { force: true });
    expect((await push(e, p.id)).ok).toBe(true);
    expect(existsSync(marker)).toBe(false);

    e.g.git(dir, 'config', 'core.repositoryformatversion', '1');
    e.g.git(dir, 'config', 'extensions.partialClone', 'evil');
    e.g.git(dir, 'config', 'remote.evil.url', dir);
    e.g.git(dir, 'config', 'remote.evil.promisor', 'true');
    e.g.git(dir, 'config', 'remote.evil.uploadpack', `touch ${marker}; git-upload-pack`);
    rmSync(marker, { force: true });
    writeFileSync(path.join(dir, '.git/refs/heads/main'), `${'1'.repeat(40)}\n`);
    await post(e, p.id, 'push/preview', { branch: 'main' });
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps the commits on the NAS when a forged commit graph claims that they are included', async () => {
    const { e, dir, p, bare } = await linked();
    const kept = e.g.commit(dir, 'Second', { 'two.md': '2' });
    expect((await push(e, p.id)).ok).toBe(true);
    const fake = e.g.git(dir, 'commit-tree', e.g.git(dir, 'rev-parse', 'HEAD^{tree}'), '-m', 'Rewritten');
    e.g.git(dir, 'update-ref', 'refs/heads/main', fake);
    e.g.git(dir, 'update-ref', 'refs/heads/keep', kept);
    e.g.git(dir, '-c', 'commitGraph.generationVersion=1', 'commit-graph', 'write', '--reachable');
    // Rewrites the graph so that the root commit `fake` has `kept` as its parent.
    const file = path.join(dir, '.git/objects/info/commit-graph');
    chmodSync(file, 0o644);
    const buf = readFileSync(file);
    const at: Record<string, number> = {};
    for (let i = 0; i < buf[6]!; i++) at[buf.toString('latin1', 8 + i * 12, 12 + i * 12)] = Number(buf.readBigUInt64BE(12 + i * 12));
    const total = buf.readUInt32BE(at.OIDF! + 255 * 4);
    const ids = Array.from({ length: total }, (_, i) => buf.toString('hex', at.OIDL! + i * 20, at.OIDL! + i * 20 + 20));
    const row = at.CDAT! + ids.indexOf(fake) * 36;
    buf.writeUInt32BE(ids.indexOf(kept), row + 20);
    buf.writeUInt32BE(((9 << 2) | (buf.readUInt32BE(row + 28) & 3)) >>> 0, row + 28);
    writeFileSync(file, buf);
    expect(() => e.g.git(dir, 'merge-base', '--is-ancestor', kept, fake)).not.toThrow(); // The forgery fools plain git.
    expect((await previewPush(e, p.id)).problems.join(' ')).toMatch(/commits that this project's branch lacks/);
    // The NAS refuses on its own too, even when git asks it to overwrite.
    const forced = await e.nasGit.run({ gitDir: dir, keyPath: '/none', args: ['push', RECEIVE, `ssh://nas-user@nas-host${bare}`, `+${fake}:refs/heads/main`], timeoutMs: 20_000 });
    expect(forced.code).not.toBe(0);
    expect(forced.stderr).toMatch(/non-fast-forward/);
    expect(e.g.git(bare, 'rev-parse', 'main')).toBe(kept);
  });

  it('leaves a repo alone that appears while ACC makes its own', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    const realRun = e.g.runner.run.bind(e.g.runner);
    let head = '';
    e.g.runner.run = async (args, opts) => {
      const r = await realRun(args, opts);
      if (args.includes('commit')) {
        e.g.git(dir, 'init', '-q', '-b', 'main');
        head = e.g.commit(dir, 'Real work', { 'n.md': 'n' });
      }
      return r;
    };
    const preview = await previewLink(e, p.id);
    const res = await post(e, p.id, 'link', { accountId: 'nas', repoName: 'garden', planKey: preview.planKey });
    expect(res.json().result.steps.at(-1).message).toMatch(/appeared in the folder in the meantime/);
    expect(e.g.git(dir, 'rev-parse', 'main')).toBe(head);
    expect(readdirSync(dir).filter((n) => n.startsWith('.git-acc'))).toEqual([]);
  });

  it("never commits another project's file through a folder that became a link", async () => {
    const e = await setup();
    const dir = notes(e);
    e.g.write(dir, { 'docs/config.json': 'mine' });
    e.g.write(dirOf(e, 'other'), { 'config.json': 'theirs' });
    const p = await add(e, 'garden');
    const preview = await previewLink(e, p.id);
    const realRun = e.g.runner.run.bind(e.g.runner);
    let commits = false;
    e.g.runner.run = async (args, opts) => {
      // The agent acts after ACC planned and before ACC reads the files.
      if (args[0] === 'config' && args[1] === 'user.email') {
        renameSync(path.join(dir, 'docs'), path.join(dir, 'old'));
        symlinkSync('../other', path.join(dir, 'docs'));
      }
      if (args[0] === 'commit') commits = true;
      return realRun(args, opts);
    };
    const res = await post(e, p.id, 'link', { accountId: 'nas', repoName: 'garden', planKey: preview.planKey });
    expect(res.json().result.ok).toBe(false);
    expect(commits).toBe(false);
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
  });

  it('never deletes, reads, or waits outside the folder that it opened', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acc-test-safe-'));
    try {
      mkdirSync(path.join(root, 'other'));
      writeFileSync(path.join(root, 'other', 'notes.txt'), 'theirs');
      mkdirSync(path.join(root, 'mine', 'staging', 'deep'), { recursive: true });
      symlinkSync('../../../other', path.join(root, 'mine', 'staging', 'deep', 'link'));
      symlinkSync('../other', path.join(root, 'mine', 'top'));
      execFileSync('mkfifo', [path.join(root, 'mine', 'pipe')]);
      const dir = await SafeDir.open(path.join(root, 'mine'));
      await expect(dir.child('top')).rejects.toThrow();
      await expect(dir.read('pipe')).rejects.toThrow(/not a regular file/);
      await expect(dir.copyOut('pipe', path.join(root, 'out'))).rejects.toThrow(/not a regular file/);
      await expect(dir.read('../other')).rejects.toThrow(/plain file name/);
      await dir.remove('staging');
      await dir.remove('top');
      await dir.close();
      expect(readdirSync(path.join(root, 'mine'))).toEqual(['pipe']);
      expect(readFileSync(path.join(root, 'other', 'notes.txt'), 'utf8')).toBe('theirs');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers at once when the alternates file is a named pipe', async () => {
    const { e, dir, p } = await linked();
    mkdirSync(path.join(dir, '.git/objects/info'), { recursive: true });
    execFileSync('mkfifo', [path.join(dir, '.git/objects/info/alternates')]);
    expect((await status(e, p.id)).reason).toMatch(/borrows commits/);
  });

  it('pushes the previewed commit, not one that an agent adds afterward', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    const shown = e.g.git(dir, 'rev-parse', 'HEAD');
    const p = await add(e, 'garden');
    e.ssh.fail = (c) => {
      if (c.includes('git init')) e.g.commit(dir, 'Late', { 'late.md': 'l' });
      return false;
    };
    expect((await link(e, p.id)).ok).toBe(true);
    expect(e.g.git(path.join(e.base, 'garden.git'), 'rev-parse', 'main')).toBe(shown);
  });

  it('warns when another project uses the same NAS repo, however its URL is written', async () => {
    const { e, dir, p } = await linked();
    e.g.initRepo(dirOf(e, 'other'), { 'a.txt': 'a' });
    const q = await add(e, 'other');
    expect((await link(e, q.id, { repoName: 'other' })).ok).toBe(true);
    for (const url of [`ssh://nas-host${e.base}/other.git`, `ssh://nas-host${e.base}//other.git`, `nas-host:${e.base}/other`]) {
      e.g.git(dir, 'remote', 'set-url', 'origin', url);
      expect((await previewPush(e, p.id)).warnings.join(' '), url).toMatch(/Another project uses the same repo on the NAS: other/);
    }
  });
});

describe('unusual repos', () => {
  it('keeps the bytes and the mode of the git config, and leaves no NAS repo when it cannot write there', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    const config = path.join(dir, '.git/config');
    appendFileSync(config, Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\n')]));
    chmodSync(config, 0o600);
    const before = readFileSync(config);
    const p = await add(e, 'garden');
    writeFileSync(`${config}.lock`, '');
    expect((await link(e, p.id)).ok).toBe(false);
    expect(existsSync(path.join(e.base, 'garden.git'))).toBe(false);
    rmSync(`${config}.lock`);
    // A failed NAS step takes the origin back out.
    e.ssh.fail = (c) => c.includes('git init');
    expect((await link(e, p.id)).ok).toBe(false);
    expect(readFileSync(config).equals(before)).toBe(true);
    e.ssh.fail = null;
    expect((await link(e, p.id)).ok).toBe(true);
    expect(readFileSync(config).subarray(0, before.length).equals(before)).toBe(true);
    expect(statSync(config).mode & 0o777).toBe(0o600);
  });

  it('refuses a shallow clone and a partial clone before it touches the NAS', async () => {
    const e = await setup();
    const source = path.join(e.f.root, 'source');
    e.g.initRepo(source, { 'a.md': 'a' });
    e.g.commit(source, 'Two', { 'b.md': 'b' });
    e.g.git(source, 'config', 'uploadpack.allowFilter', 'true');
    for (const [name, flag, text] of [['shallow', '--depth=1', /shallow clone/], ['partial', '--filter=blob:none', /partial clone/]] as const) {
      e.g.git(e.f.root, 'clone', '-q', flag, `file://${source}`, dirOf(e, name));
      e.g.git(dirOf(e, name), 'config', '--unset', 'remote.origin.url');
      const p = await add(e, name);
      expect((await previewLink(e, p.id)).problems.join(' '), name).toMatch(text);
    }
  });

  it('shows no NAS message on a GitHub project, and accepts a linked hooks folder', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    rmSync(path.join(dir, '.git/hooks'), { recursive: true, force: true });
    symlinkSync('../../shared-hooks', path.join(dir, '.git/hooks'));
    const p = await add(e, 'garden');
    expect((await status(e, p.id)).mode).toBe('link');
    e.g.git(dir, 'remote', 'add', 'origin', 'https://github.com/octo-personal/garden.git');
    symlinkSync('config', path.join(dir, '.git/odd'));
    expect(await status(e, p.id)).toMatchObject({ mode: 'none', reason: null });
  });

  it('handles a tag with the name of the branch, and a remote section without a URL', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    e.g.git(dir, 'tag', 'main');
    e.g.git(dir, 'config', 'remote.origin.prune', 'true');
    const p = await add(e, 'garden');
    expect((await link(e, p.id)).ok).toBe(true);
    expect((await status(e, p.id)).branches).toEqual(['main']);
    expect(readFileSync(path.join(e.base, 'garden.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect(e.g.git(dir, 'config', 'remote.origin.url')).toContain('/garden.git');
  });

  it('pushes a branch with a slash and sets its upstream', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    e.g.git(dir, 'checkout', '-q', '-b', 'feat/one#2');
    const p = await add(e, 'garden');
    expect((await link(e, p.id)).ok).toBe(true);
    expect(e.g.git(dir, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feat/one#2');
    expect(e.g.git(dir, 'rev-parse', 'origin/feat/one#2')).toBe(e.g.git(dir, 'rev-parse', 'HEAD'));
  });

  it('gives a recreated NAS repo a HEAD that exists', async () => {
    const e = await setup();
    const dir = dirOf(e, 'garden');
    e.g.initRepo(dir, { 'a.md': 'a' });
    const p = await add(e, 'garden');
    await link(e, p.id);
    const bare = path.join(e.base, 'garden.git');
    e.g.git(dir, 'remote', 'set-head', 'origin', 'main');
    e.g.git(dir, 'checkout', '-q', '-b', 'task');
    e.g.git(dir, 'branch', '-q', '-D', 'main');
    rmSync(bare, { recursive: true });
    expect((await push(e, p.id, 'task')).ok).toBe(true);
    expect(readFileSync(path.join(bare, 'HEAD'), 'utf8')).toBe('ref: refs/heads/task\n');
  });

  it('says so when it cannot use a repo or a file name', async () => {
    const e = await setup();
    const empty = notes(e, 'empty');
    e.g.git(empty, 'init', '-q', '-b', 'main');
    const p1 = await add(e, 'empty');
    expect(await status(e, p1.id)).toMatchObject({ mode: 'none', reason: expect.stringMatching(/without a commit/) });
    expect((await previewLink(e, p1.id)).problems.join(' ')).toMatch(/without a commit/);

    const sha256 = notes(e, 'sha256');
    e.g.git(sha256, 'init', '-q', '-b', 'main', '--object-format=sha256');
    e.g.commit(sha256, 'x', { a: 'a' });
    const p2 = await add(e, 'sha256');
    expect((await previewLink(e, p2.id)).problems.join(' ')).toMatch(/SHA-256/);

    const odd = notes(e, 'odd');
    writeFileSync(Buffer.concat([Buffer.from(`${odd}/caf`), Buffer.from([0xe9]), Buffer.from('.txt')]), 'x');
    const p3 = await add(e, 'odd');
    expect((await previewLink(e, p3.id)).problems.join(' ')).toMatch(/not valid UTF-8/);
  });

  it('warns that Git LFS files do not reach the NAS', async () => {
    const e = await setup();
    e.g.initRepo(dirOf(e, 'garden'), { 'art/.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n' });
    const p = await add(e, 'garden');
    expect((await previewLink(e, p.id)).warnings.join(' ')).toMatch(/Git LFS/);
  });
});

describe('the small helpers', () => {
  it('reads the repo path from each form of a NAS remote', () => {
    const account = { settings: { host: 'nas-host', user: 'u', port: 2222, basePath: '/volume1/git' } };
    expect(nasRepoPath('ssh://u@nas-host:2222/volume1/git/a.git', account)).toEqual({ path: '/volume1/git/a.git' });
    expect(nasRepoPath('u@NAS-host:/volume1/git/sub//a.git/', account)).toEqual({ path: '/volume1/git/sub/a.git' });
    for (const bad of [
      'ssh://u@nas-host/volume1/git/a.git',
      'ssh://u@nas-host:2222/volume1/git/../x.git',
      'ssh://u@nas-host:2222/volume1/git/%2e%2e/x.git',
      'ssh://u@nas-host:2222/volume1/gitother/a.git',
      'ssh://u@nas-host:2222/volume1/git',
      'u@nas-host:git/a.git',
      'ssh://u@elsewhere:2222/volume1/git/a.git',
      'https://nas-host/volume1/git/a.git',
    ]) {
      expect(nasRepoPath(bad, account), bad).toHaveProperty('problem');
    }
  });

  it('spots names that hold secrets', () => {
    for (const f of ['.env', 'a/.env.local', 'server.pem', 'id_ed25519', 'x/credentials.json', 'service-account-prod.json', '.npmrc', 'prod.env', '.envrc', 'x.tfstate']) expect(looksSecret(f), f).toBe(true);
    for (const f of ['.env.example', 'environment.md', 'keys.md', 'id_ed25519.pub', 'secretary.txt']) expect(looksSecret(f), f).toBe(false);
  });

  it('writes an ignore line that matches one path only', () => {
    expect(ignoreLine('a/b*[1].key')).toBe('/a/b\\*\\[1\\].key');
  });

  it("picks the line of git's output that names the fault", () => {
    expect(gitErrorLine('To ssh://x\n ! [rejected] main -> main (fetch first)\nhint: y\n', 'z')).toBe('! [rejected] main -> main (fetch first)');
    expect(gitErrorLine('', 'z')).toBe('z');
  });
});
