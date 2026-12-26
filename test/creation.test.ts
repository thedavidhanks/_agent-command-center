// Tests for project creation and the NAS settings (spec section 6.11). Every
// folder is a fixture under the system temp folder. SSH, GitHub, and push
// run through fakes that record their commands.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ExecResult, GitHubExecutor, PushExecutor, PushRequest, SshExecutor, SshTarget } from '../src/server/creation/executors.js';
import { generateOpenSshEd25519, type HostKeyScanner } from '../src/server/creation/nas.js';
import { proposeSlug } from '../src/server/creation/service.js';
import type { CreationForm, CreationPreview, CreationResult } from '../src/shared/creation.js';
import { buildClaudeConfig, FAKE_MCP_SECRET } from './helpers/catalog-fixture.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { NAS, PERSONAL, seedAccounts, WORK } from './helpers/accounts.js';
import { AccountsStore, type NasAccount } from '../src/server/accounts/store.js';

class FakeSsh implements SshExecutor {
  calls: { target: SshTarget; command: string }[] = [];
  result: ExecResult = { code: 0, stdout: '', stderr: '' };
  async run(target: SshTarget, command: string): Promise<ExecResult> {
    this.calls.push({ target, command });
    return this.result;
  }
}
class FakeGitHub implements GitHubExecutor {
  calls: { login: string; argv: string[] }[] = [];
  async run(login: string, argv: string[]): Promise<ExecResult> {
    this.calls.push({ login, argv });
    return { code: 0, stdout: '', stderr: '' };
  }
}
class FakePush implements PushExecutor {
  calls: PushRequest[] = [];
  async push(req: PushRequest) {
    this.calls.push(req);
    return { code: 0, stdout: '', stderr: '', argv: ['git', 'push', '-u', 'origin', req.branch] };
  }
}
/** A fake `ssh-keyscan`. Its default answer is the one key `setup()` trusts, so NAS actions work unless a test changes it. */
class FakeHostKeyScanner implements HostKeyScanner {
  calls: { host: string; port: number }[] = [];
  result: ExecResult = { code: 0, stdout: 'placeholder ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZBS0VLRVlGQUtFS0VZRkFLRUtFWUZBS0VLRVlGQUtF\n', stderr: '' };
  async scan(host: string, port: number): Promise<ExecResult> {
    this.calls.push({ host, port });
    return this.result;
  }
}

interface Env {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  app: FastifyInstance;
  ssh: FakeSsh;
  github: FakeGitHub;
  push: FakePush;
  hostKeyScanner: FakeHostKeyScanner;
  accRepo: string;
}

/** A NAS account whose invented host name matches no real NAS. */
const HOME_NAS: NasAccount = { ...NAS, identifier: 'nas-user@nas-host:22', settings: { host: 'nas-host', user: 'nas-user', port: 22, basePath: '/volume1/git-workspace' } };
const nasOf = (ctx: AppContext) => ctx.nas.for(new AccountsStore(ctx.db).get('nas') as NasAccount);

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
  f.write('_agent-command-center/CLAUDE.md', '# ACC\n');
  const claude = buildClaudeConfig(f.root);
  const ssh = new FakeSsh();
  const github = new FakeGitHub();
  const push = new FakePush();
  const hostKeyScanner = new FakeHostKeyScanner();
  const ctx = createContext(f.config, {
    describer: new FakeDescriber(),
    gitRunner: g.runner,
    claudeConfigDir: claude.dir,
    claudeUserConfigFile: claude.userConfigFile,
    sshExecutor: ssh,
    githubExecutor: github,
    pushExecutor: push,
    hostKeyScanner,
  });
  const app = await buildApp(ctx);
  ctx.catalog.scan();
  seedAccounts(ctx, PERSONAL, WORK, HOME_NAS);
  nasOf(ctx).generateKey();
  // Every NAS action needs a trusted host key (milestone M23). Tests that
  // exercise the "not trusted yet" and "changed" cases remove or change it.
  await nasOf(ctx).trustHostKey((await nasOf(ctx).checkHostKey()).scanned!.fingerprint);
  const env = { f, g, ctx, app, ssh, github, push, hostKeyScanner, accRepo: f.config.accRepoDir };
  envs.push(env);
  return env;
}

function key(e: Env, k: string): string {
  const item = e.ctx.catalog.list({ includeMissing: true }).find((i) => i.key === k);
  if (!item) throw new Error(`no catalog item ${k}`);
  return item.key;
}

function approve(e: Env, k: string): void {
  const item = e.ctx.catalog.list({ includeMissing: true }).find((i) => i.key === k)!;
  e.ctx.catalog.setReview(item.id, 'approved');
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

function changedFiles(before: Map<string, number>, after: Map<string, number>): string[] {
  return [...after.entries()].filter(([p, m]) => before.get(p) !== m).map(([p]) => p).sort();
}

const baseForm: CreationForm = {
  name: 'Garden Notes',
  description: 'Notes about the vegetable garden.',
  instructions: 'Keep entries short.',
  kind: 'code',
  vcAccountId: 'nas',
  asanaAccountId: null,
  template: 'none',
  addons: [],
  catalogItems: ['github-workflow@github-workflows'],
  bundles: ['read-only'],
};

async function previewVia(e: Env, form: CreationForm): Promise<CreationPreview> {
  const res = await e.app.inject({ method: 'POST', url: '/api/creation/preview', payload: form });
  expect(res.statusCode).toBe(200);
  return res.json().preview as CreationPreview;
}

describe('project creation preview', () => {
  it('lists every file, command, and remote and writes nothing', async () => {
    const e = await setup();
    const before = snapshot(e.f.workspace);
    const preview = await previewVia(e, baseForm);
    expect(preview.problems).toEqual([]);
    expect(preview.slug).toBe('garden-notes');
    expect(preview.files.map((f) => f.path)).toEqual([
      'projects/garden-notes/CLAUDE.md',
      'projects/garden-notes/.claude/settings.json',
      'projects/garden-notes/.gitignore',
    ]);
    expect(preview.files.every((f) => typeof f.content === 'string' && f.content.length > 0)).toBe(true);
    expect(preview.files.some((f) => f.path.includes('.devcontainer'))).toBe(false);
    expect(preview.remote.url).toBe('ssh://nas-user@nas-host/volume1/git-workspace/garden-notes.git');
    expect(preview.gitCommands.map((c) => c.argv.join(' '))).toEqual([
      'git init -b main',
      'git config user.name Jane Example',
      'git config user.email jane@example.invalid',
      'git add -A',
      'git commit -m Create Garden Notes with Agent Command Center',
    ]);
    expect(preview.push.argv).toEqual(['git', 'push', '-u', 'origin', 'main']);
    expect(preview.definition).toBeNull();
    expect(snapshot(e.f.workspace)).toEqual(before);
    expect(existsSync(path.join(e.accRepo, 'projects'))).toBe(false);
    expect(e.ssh.calls).toEqual([]);
    expect(e.push.calls).toEqual([]);
  });

  it('proposes a slug from the name', () => {
    expect(proposeSlug('Café Menu Planner!')).toBe('cafe-menu-planner');
    expect(proposeSlug('???')).toBe('project');
  });

  it('refuses unreviewed and rejected catalog items', async () => {
    const e = await setup();
    const risky = key(e, 'risky@other-market');
    let preview = await previewVia(e, { ...baseForm, catalogItems: [risky] });
    expect(preview.problems.join(' ')).toMatch(/unreviewed/);

    const item = e.ctx.catalog.list().find((i) => i.key === risky)!;
    e.ctx.catalog.setReview(item.id, 'rejected');
    preview = await previewVia(e, { ...baseForm, catalogItems: [risky] });
    expect(preview.problems.join(' ')).toMatch(/rejected/);

    // An approved skill inside an unapproved plugin is still refused.
    const wipe = key(e, 'risky@other-market/skill/wipe');
    approve(e, wipe);
    preview = await previewVia(e, { ...baseForm, catalogItems: [wipe] });
    expect(preview.problems.join(' ')).toMatch(/needs its plugin/);

    const res = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...baseForm, catalogItems: [risky], planKey: preview.planKey } });
    expect(res.statusCode).toBe(409);
    expect(existsSync(path.join(e.accRepo, 'projects', 'garden-notes'))).toBe(false);
  });

  it('allows the Salesforce template for any account (Phase 8 spec section 5.4)', async () => {
    const e = await setup();
    const p = await previewVia(e, { ...baseForm, template: 'salesforce' });
    expect(p.problems).toEqual([]);
    expect(p.definition!.folder).toBe('containers/garden-notes');
    expect(p.definition!.files.map((f) => f.path)).toEqual(['containers/garden-notes/Dockerfile', 'containers/garden-notes/definition.json']);
  });

  it("takes the remote from the account's kind, and refuses a project without an account", async () => {
    const e = await setup();
    // The account's kind decides the remote (Phase 8 spec section 2, item 15).
    expect((await previewVia(e, { ...baseForm, vcAccountId: 'nas' })).remote.kind).toBe('nas');
    expect((await previewVia(e, { ...baseForm, vcAccountId: 'personal' })).remote).toMatchObject({ kind: 'github', githubLogin: 'octo-personal' });
    // The form has no remote field any more. An old client's remote is dropped, and the account still decides.
    const old = await e.app.inject({ method: 'POST', url: '/api/creation/preview', payload: { ...baseForm, vcAccountId: 'nas', remote: 'github' } });
    expect(old.json().preview.remote.kind).toBe('nas');
    const forms: [Partial<CreationForm>, RegExp][] = [[{ vcAccountId: null }, /Pick a version control account/]];
    for (const [form, re] of forms) {
      const preview = await previewVia(e, { ...baseForm, ...form });
      expect(preview.problems.join(' '), JSON.stringify(form)).toMatch(re);
      const res = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...baseForm, ...form, planKey: preview.planKey } });
      expect(res.statusCode, JSON.stringify(form)).toBe(409);
    }
    const unknown = await e.app.inject({ method: 'POST', url: '/api/creation/preview', payload: { ...baseForm, vcAccountId: 'nobody' } });
    expect(unknown.statusCode).toBe(400);
    expect(existsSync(path.join(e.accRepo, 'projects', 'garden-notes'))).toBe(false);
  });

  it('needs a NAS key before a NAS remote', async () => {
    const e = await setup();
    const keyPath = nasOf(e.ctx).keyPath();
    execFileSync('rm', ['-f', keyPath, `${keyPath}.pub`]);
    const preview = await previewVia(e, baseForm);
    expect(preview.problems.join(' ')).toMatch(/no key yet/);
  });
});

describe('project creation', () => {
  it('answers 409 for a stale plan key and writes nothing', async () => {
    const e = await setup();
    const before = snapshot(e.f.workspace);
    const preview = await previewVia(e, baseForm);
    const res = await e.app.inject({
      method: 'POST',
      url: '/api/creation',
      payload: { ...baseForm, description: 'A different description.', planKey: preview.planKey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().preview.planKey).not.toBe(preview.planKey);
    expect(snapshot(e.f.workspace)).toEqual(before);
    expect(e.ssh.calls).toEqual([]);
  });

  it('writes the files, commits as the account, creates the NAS repo, pushes, and indexes', async () => {
    const e = await setup();
    const docs = key(e, 'mcp/user/docs');
    approve(e, docs);
    approve(e, 'github-workflow@github-workflows/skill/next-issue');
    const form: CreationForm = { ...baseForm, template: 'node', catalogItems: ['github-workflow@github-workflows/skill/next-issue', docs] };
    const before = snapshot(e.f.workspace);
    const preview = await previewVia(e, form);
    expect(preview.problems).toEqual([]);
    expect(preview.warnings.join(' ')).toMatch(/DOCS_API_KEY/);

    const res = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...form, planKey: preview.planKey } });
    expect(res.statusCode).toBe(201);
    const result = res.json().result as CreationResult;
    expect(result.steps.filter((s) => !s.ok)).toEqual([]);
    expect(result.status).toBe('created');

    const dir = path.join(e.accRepo, 'projects', 'garden-notes');
    // Files match the preview exactly.
    for (const file of preview.files) expect(readFileSync(path.join(e.accRepo, file.path), 'utf8')).toBe(file.content);
    const settings = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
    expect(settings.enabledPlugins).toEqual({ 'github-workflow@github-workflows': true });
    expect(settings.extraKnownMarketplaces).toEqual({
      'github-workflows': { source: { source: 'github', repo: 'octo-personal/github-workflows' } },
    });
    expect(settings.env).toEqual({ CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'global' });
    expect(settings.model).toBe('claude-opus-5-5');
    expect(settings.permissions.allow).toContain('Bash(git status:*)');
    expect(settings.permissions.deny).toContain('Edit');
    const mcp = JSON.parse(readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.docs).toEqual({ command: 'npx', args: ['-y', 'docs-mcp'], env: { DOCS_API_KEY: '${DOCS_API_KEY}' } });
    expect(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toMatch(/^# Garden Notes\n\nNotes about the vegetable garden\.\n\n## Instructions\n\nKeep entries short\./);
    expect(existsSync(path.join(dir, '.devcontainer'))).toBe(false);

    // Git: one commit with the account's identity, set in the local config.
    expect(e.g.git(dir, 'log', '--format=%an <%ae>|%cn <%ce>|%s')).toBe(
      'Jane Example <jane@example.invalid>|Jane Example <jane@example.invalid>|Create Garden Notes with Agent Command Center',
    );
    expect(e.g.git(dir, 'config', '--local', 'user.email')).toBe('jane@example.invalid');
    expect(e.g.git(dir, 'branch', '--show-current')).toBe('main');
    expect(e.g.git(dir, 'remote', 'get-url', 'origin')).toBe('ssh://nas-user@nas-host/volume1/git-workspace/garden-notes.git');
    expect(e.g.git(dir, 'status', '--porcelain')).toBe('');

    // The NAS executor got exactly one command, and the push executor one push.
    expect(e.ssh.calls).toHaveLength(1);
    expect(e.ssh.calls[0]!.target).toEqual({ host: 'nas-host', user: 'nas-user', port: 22, keyPath: nasOf(e.ctx).keyPath() });
    expect(e.ssh.calls[0]!.command).toBe(
      'if test -e /volume1/git-workspace/garden-notes.git; then echo "ACC: /volume1/git-workspace/garden-notes.git already exists." >&2; exit 3; fi && ' +
        'mkdir -p /volume1/git-workspace && git init --bare -q /volume1/git-workspace/garden-notes.git && ' +
        'git --git-dir=/volume1/git-workspace/garden-notes.git symbolic-ref HEAD refs/heads/main',
    );
    expect(e.push.calls).toEqual([{ projectDir: dir, remoteKind: 'nas', branch: 'main', githubLogin: null, sshKeyPath: nasOf(e.ctx).keyPath(), bitbucketAccountId: null }]);
    expect(e.github.calls).toEqual([]);

    // The project is indexed as a created project with the form's account.
    const project = e.ctx.store.getByRelPath('_agent-command-center/projects/garden-notes')!;
    expect(project).toBeTruthy();
    expect(result.projectId).toBe(project.id);
    expect(project.kind).toBe('created');
    expect(project.slug).toBe('garden-notes');
    expect(project).toMatchObject({ vcAccountId: 'nas', asanaAccountId: null });
    expect(project.description).toBe('Notes about the vegetable garden.');

    // The definition went through the runtime manager.
    expect(readFileSync(path.join(e.accRepo, 'containers/garden-notes/Dockerfile'), 'utf8')).toBe(preview.definition!.files[0]!.content);

    // Only projects/garden-notes/ and containers/garden-notes/ changed in the workspace.
    const changed = changedFiles(before, snapshot(e.f.workspace));
    expect(changed.every((p) => p.startsWith('_agent-command-center/projects/garden-notes/') || p.startsWith('_agent-command-center/containers/garden-notes/'))).toBe(true);

    // The secret from Dave's MCP config reached no file, response, or database.
    const all = [res.body, ...changed.map((p) => readFileSync(path.join(e.f.workspace, p)).toString('latin1'))];
    for (const file of readdirSync(e.f.dataDir)) {
      const p = path.join(e.f.dataDir, file);
      if (statSync(p).isFile()) all.push(readFileSync(p).toString('latin1'));
    }
    expect(all.some((t) => t.includes(FAKE_MCP_SECRET))).toBe(false);

    // A second creation with the same name is refused.
    const again = await previewVia(e, form);
    expect(again.problems.join(' ')).toMatch(/already exists/);
    const list = await e.app.inject({ method: 'GET', url: '/api/creation' });
    expect(list.json().creations[0]).toMatchObject({ slug: 'garden-notes', status: 'created', remoteKind: 'nas' });
  });

  it('creates a GitHub repo only with its own confirmation', async () => {
    const e = await setup();
    const form: CreationForm = { ...baseForm, vcAccountId: 'personal' };
    const preview = await previewVia(e, form);
    expect(preview.remote.githubRepo).toBe('octo-personal/garden-notes');

    const noConfirm = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...form, planKey: preview.planKey } });
    expect(noConfirm.statusCode).toBe(400);
    expect(noConfirm.json().error).toMatch(/needs its own confirmation/);
    expect(existsSync(path.join(e.accRepo, 'projects', 'garden-notes'))).toBe(false);
    expect(e.github.calls).toEqual([]);

    const res = await e.app.inject({
      method: 'POST',
      url: '/api/creation',
      payload: { ...form, planKey: preview.planKey, confirmGitHubRepo: 'octo-personal/garden-notes' },
    });
    expect(res.statusCode).toBe(201);
    expect(e.github.calls).toEqual([
      {
        login: 'octo-personal',
        argv: ['gh', 'repo', 'create', 'octo-personal/garden-notes', '--private', '--description', 'Notes about the vegetable garden.'],
      },
    ]);
    const dir = path.join(e.accRepo, 'projects', 'garden-notes');
    expect(e.g.git(dir, 'remote', 'get-url', 'origin')).toBe('https://github.com/octo-personal/garden-notes.git');
    expect(e.push.calls).toEqual([{ projectDir: dir, remoteKind: 'github', branch: 'main', githubLogin: 'octo-personal', sshKeyPath: null, bitbucketAccountId: null }]);
    expect(e.ssh.calls).toEqual([]);
  });

  it('refuses to create a project while the account has no commit identity', async () => {
    const e = await setup();
    new AccountsStore(e.ctx.db).update('nas', { commitName: null, commitEmail: null });
    const preview = await previewVia(e, baseForm);
    expect(preview.problems.join(' ')).toMatch(/has no commit name and email/);
    const res = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...baseForm, planKey: preview.planKey } });
    expect(res.statusCode).toBe(409);
    expect(existsSync(path.join(e.accRepo, 'projects', 'garden-notes'))).toBe(false);
  });

  it('reports a partial creation when the NAS refuses, and skips the push', async () => {
    const e = await setup();
    e.ssh.result = { code: 3, stdout: '', stderr: 'ACC: /volume1/git-workspace/garden-notes.git already exists.\n' };
    const preview = await previewVia(e, baseForm);
    const res = await e.app.inject({ method: 'POST', url: '/api/creation', payload: { ...baseForm, planKey: preview.planKey } });
    expect(res.statusCode).toBe(201);
    const result = res.json().result as CreationResult;
    expect(result.status).toBe('partial');
    expect(result.steps.find((s) => s.step === 'remote')).toMatchObject({ ok: false });
    expect(result.steps.find((s) => s.step === 'remote')!.message).toMatch(/already exists/);
    expect(e.push.calls).toEqual([]);
    const dir = path.join(e.accRepo, 'projects', 'garden-notes');
    expect(e.g.git(dir, 'remote')).toBe('');
    expect(result.projectId).not.toBeNull();
  });

  it('uses refusing executors under test when none is injected', async () => {
    const f = makeFixture();
    const ctx = createContext(f.config, { describer: new FakeDescriber() });
    try {
      await expect(ctx.creation['deps'].ssh.run({ host: 'h', user: 'u', port: 22, keyPath: '/k' }, 'true')).rejects.toThrow(/turned off in tests/);
      await expect(ctx.creation['deps'].github.run('octo-personal', ['gh', 'repo', 'list'])).rejects.toThrow(/turned off in tests/);
      expect(ctx.nas.sshDir.startsWith(f.root)).toBe(true);
    } finally {
      await ctx.close();
      f.cleanup();
    }
  });
});

describe('NAS settings and key', () => {
  it('validates changes and uses them for the next remote', async () => {
    const e = await setup();
    const patch = (payload: object) => e.app.inject({ method: 'PATCH', url: '/api/accounts/nas', payload });
    expect((await patch({ basePath: '/volume1/../etc' })).statusCode).toBe(400);
    expect((await patch({ host: 'nas; rm -rf /' })).statusCode).toBe(400);
    const ok = await patch({ host: 'nas.local', port: 2222 });
    expect(ok.json().account).toMatchObject({ identifier: 'nas-user@nas.local:2222', settings: { host: 'nas.local', port: 2222 }, lastCheck: null });
    // The trusted host key belonged to the old host and port, so ACC forgot it.
    const preview = await previewVia(e, baseForm);
    expect(preview.remote.url).toBe('ssh://nas-user@nas.local:2222/volume1/git-workspace/garden-notes.git');
    expect(preview.problems.join(' ')).toMatch(/not trusted the host key/);
  });

  it('generates an ed25519 key in the temp SSH folder that ssh-keygen accepts', async () => {
    const e = await setup();
    const status = nasOf(e.ctx).keyStatus();
    expect(status.exists).toBe(true);
    expect(status.privateKeyPath.startsWith(e.f.root)).toBe(true);
    expect(statSync(status.privateKeyPath).mode & 0o777).toBe(0o600);
    expect(status.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ agent-command-center$/);
    expect(status.fingerprint).toMatch(/^SHA256:/);
    const derived = execFileSync('ssh-keygen', ['-y', '-f', status.privateKeyPath], { encoding: 'utf8' }).trim();
    expect(derived.split(' ').slice(0, 2)).toEqual(status.publicKey!.split(' ').slice(0, 2));
    const fp = execFileSync('ssh-keygen', ['-l', '-f', `${status.privateKeyPath}.pub`], { encoding: 'utf8' });
    expect(fp).toContain(status.fingerprint!);

    const again = await e.app.inject({ method: 'POST', url: '/api/accounts/nas/nas-key', payload: {} });
    expect(again.statusCode).toBe(409);
    const replaced = await e.app.inject({ method: 'POST', url: '/api/accounts/nas/nas-key', payload: { replace: true } });
    expect(replaced.statusCode).toBe(201);
    expect(replaced.json().publicKey).not.toBe(status.publicKey);
    // The private key never leaves the server.
    expect(replaced.body).not.toContain('PRIVATE KEY');
  });

  it('pads the private section to a multiple of eight bytes', () => {
    for (const comment of ['', 'a', 'agent-command-center', 'x'.repeat(13)]) {
      const { privateKey } = generateOpenSshEd25519(comment);
      expect(privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----\n')).toBe(true);
    }
  });

  it('tests the connection and returns Synology setup steps when it fails', async () => {
    const e = await setup();
    const check = async () => (await e.app.inject({ method: 'POST', url: '/api/accounts/nas/check' })).json().account.lastCheck;
    e.ssh.result = { code: 255, stdout: '', stderr: 'Permission denied (publickey).' };
    const failed = await check();
    expect(failed.ok).toBe(false);
    expect(failed.message).toMatch(/could not sign in/);
    expect(failed.message).toMatch(/Enable SSH service/);
    expect(failed.message).toMatch(/Git Server/);
    expect(failed.message).toContain(nasOf(e.ctx).keyStatus().publicKey!);

    e.ssh.result = { code: 0, stdout: 'git version 2.39.1\nACC_BASE_OK\n', stderr: '' };
    expect(await check()).toMatchObject({ ok: true, message: expect.stringContaining('git 2.39.1') });
    expect(e.ssh.calls.at(-1)!.command).toBe(
      'git --version && if test -d /volume1/git-workspace; then echo ACC_BASE_OK; else echo ACC_BASE_MISSING; fi',
    );
  });
});

describe('NAS host key pinning (milestone M23)', () => {
  it('refuses every NAS action when no key is pinned, and a check says so', async () => {
    const e = await setup();
    nasOf(e.ctx).removeHostKey();
    expect(nasOf(e.ctx).pinnedHostKey()).toBeNull();

    const check = (await e.app.inject({ method: 'GET', url: '/api/accounts/nas/host-key' })).json();
    expect(check).toMatchObject({ status: 'no-key', ok: false });
    expect(check.message).toContain('has not trusted a host key');
    expect(check.scanned).toMatchObject({ keyType: 'ssh-ed25519' });

    const result = await nasOf(e.ctx).test();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('has not trusted a host key');
    expect(e.ssh.calls).toEqual([]);

    const preview = await previewVia(e, baseForm);
    expect(preview.problems.join(' ')).toContain('has not trusted the host key of this NAS');
  });

  it('passes a check and every NAS action when the live key matches the trusted one', async () => {
    const e = await setup();
    const pinned = nasOf(e.ctx).pinnedHostKey()!;
    expect(pinned.fingerprint).toMatch(/^SHA256:/);

    const check = (await e.app.inject({ method: 'GET', url: '/api/accounts/nas/host-key' })).json();
    expect(check).toMatchObject({ status: 'match', ok: true });
    expect(check.pinned).toEqual(pinned);

    e.ssh.result = { code: 0, stdout: 'git version 2.39.1\nACC_BASE_OK\n', stderr: '' };
    const result = await nasOf(e.ctx).test();
    expect(result.ok).toBe(true);
    expect(e.ssh.calls).toHaveLength(1);

    const preview = await previewVia(e, baseForm);
    expect(preview.problems).toEqual([]);
  });

  it('refuses every NAS action when the key changed, and names both fingerprints', async () => {
    const e = await setup();
    const before = nasOf(e.ctx).pinnedHostKey()!;
    e.hostKeyScanner.result = { code: 0, stdout: 'placeholder ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE5FV0ZBS0VLRVlORVdGQUtFS0VZTkVXRkFLRUtFWQ==\n', stderr: '' };

    const check = (await e.app.inject({ method: 'GET', url: '/api/accounts/nas/host-key' })).json();
    expect(check).toMatchObject({ status: 'changed', ok: false });
    expect(check.message).toContain(before.fingerprint);
    expect(check.scanned.fingerprint).not.toBe(before.fingerprint);
    expect(check.message).toContain(check.scanned.fingerprint);

    const result = await nasOf(e.ctx).test();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('host key changed');
    expect(e.ssh.calls).toEqual([]);
    // A mere scan never changes what ACC trusts; only "Trust this key" does.
    expect(nasOf(e.ctx).pinnedHostKey()).toEqual(before);

    // Re-trusting after Dave confirms the new key brings everything back.
    const trust = (await e.app.inject({ method: 'POST', url: '/api/accounts/nas/host-key', payload: { fingerprint: check.scanned.fingerprint } })).json();
    expect(trust.ok).toBe(true);
    expect(nasOf(e.ctx).pinnedHostKey()!.fingerprint).toBe(check.scanned.fingerprint);
    e.ssh.result = { code: 0, stdout: 'git version 2.39.1\nACC_BASE_OK\n', stderr: '' };
    const after = await nasOf(e.ctx).test();
    expect(after.ok).toBe(true);
  });

  it('trusts only the key that Dave confirmed', async () => {
    const e = await setup();
    const before = nasOf(e.ctx).pinnedHostKey();
    const res = await e.app.inject({ method: 'POST', url: '/api/accounts/nas/host-key', payload: { fingerprint: 'SHA256:somethingElse' } });
    expect(res.statusCode).toBe(409);
    expect(nasOf(e.ctx).pinnedHostKey()).toEqual(before);
  });
});
