// Tests for putting an existing project on the NAS and for pushing to it (spec
// section 6.11, items 8 to 10). The NAS is a folder under the system temp
// folder. A stand-in for `ssh` runs each remote command locally, so git really
// pushes, and no test reaches a real NAS.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { run, SshNasGitExecutor, type ExecResult, type SshExecutor, type SshTarget } from '../src/server/creation/executors.js';
import { ignoreLine, looksSecret } from '../src/server/nas-projects/leave-out.js';
import { gitErrorLine, nasRepoPath } from '../src/server/nas-projects/service.js';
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
  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    sshExecutor: ssh,
    nasGitExecutor: new SshNasGitExecutor({ ...g.env, PATH: `${bin}:${process.env.PATH}` }),
    hostKeyScanner: { scan: async () => ({ code: 0, stdout: hostKey, stderr: '' }) },
  });
  const app = await buildApp(ctx);
  const account: NasAccount = { ...NAS, identifier: 'nas-user@nas-host:22', settings: { host: 'nas-host', user: 'nas-user', port: 22, basePath: base } };
  seedAccounts(ctx, PERSONAL, account);
  const nas = ctx.nas.for(account);
  nas.generateKey();
  await nas.trustHostKey((await nas.checkHostKey()).scanned!.fingerprint);
  const e: Env = { f, g, ctx, app, ssh, base, setHostKey: (line) => (hostKey = line) };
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

  it('removes only its own repo after a failed commit, so Dave can try again', async () => {
    const e = await setup();
    const dir = notes(e);
    const p = await add(e, 'garden');
    const realRun = e.g.runner.run.bind(e.g.runner);
    e.g.runner.run = (args, opts) => (args[0] === 'commit' ? Promise.reject(new Error('The disk is full.')) : realRun(args, opts));
    const preview = await previewLink(e, p.id);
    const res = await post(e, p.id, 'link', { accountId: 'nas', repoName: 'garden', planKey: preview.planKey });
    expect(res.json().result).toMatchObject({ ok: false });
    expect(res.json().result.steps.at(-1).message).toMatch(/disk is full/);
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
    expect(existsSync(path.join(dir, 'plan.md'))).toBe(true);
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
    expect((await status(e, linked.id)).reason).toMatch(/a file or a link/);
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
    for (const f of ['.env', 'a/.env.local', 'server.pem', 'id_ed25519', 'x/credentials.json', 'service-account-prod.json', '.npmrc']) expect(looksSecret(f), f).toBe(true);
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
