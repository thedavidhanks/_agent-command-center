// Tests for the project settings page (spec section 6.12, items 4 and 5).
// Every project is a fixture under the system temp folder.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { unifiedDiff } from '../src/server/project-settings/diff.js';
import { salesforceProductionOrgs } from '../src/server/project-settings/targets.js';
import { checkBaseline } from '../src/server/prompts/baseline.js';
import { ConversationsStore } from '../src/server/sessions/store.js';
import type { ProjectSettingsView, SettingsChangePreview } from '../src/shared/creation.js';
import type { Project } from '../src/shared/types.js';
import { buildClaudeConfig } from './helpers/catalog-fixture.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { addProjects } from './helpers/add-projects.js';
import { PERSONAL, useAccount } from './helpers/accounts.js';

interface Env {
  f: Fixture;
  ctx: AppContext;
  app: FastifyInstance;
  project: Project;
  dir: string;
}

const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.app.close();
    await e.ctx.close();
    e.f.cleanup();
  }
});

const SETTINGS = {
  model: 'claude-opus-5-5',
  enabledPlugins: { 'github-workflow@github-workflows': true },
  permissions: { allow: ['Bash(npm test:*)'], deny: [], defaultMode: 'acceptEdits' },
  hooks: { Stop: [] },
};

async function setup(): Promise<Env> {
  const f = makeFixture();
  const claude = buildClaudeConfig(f.root);
  f.write('alpha/CLAUDE.md', '# Alpha\nA climbing tracker.\n');
  f.write('alpha/.claude/settings.json', JSON.stringify(SETTINGS, null, 2) + '\n');
  f.write('alpha/.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }));
  f.write('alpha/.mcp.json', JSON.stringify({ mcpServers: { local: { command: 'node', args: ['server.js'] } } }, null, 2) + '\n');
  f.write('alpha/.claude/agents/reviewer.md', '---\nname: reviewer\n---\n');
  f.write('alpha/.claude/skills/deploy/SKILL.md', '---\nname: deploy\n---\n');
  const ctx = createContext(f.config, { describer: new FakeDescriber(), claudeConfigDir: claude.dir, claudeUserConfigFile: claude.userConfigFile });
  const app = await buildApp(ctx);
  await addProjects(ctx, ['alpha']);
  ctx.catalog.scan();
  const project = useAccount(ctx, ctx.store.getByRelPath('alpha')!.id, PERSONAL);
  const env = { f, ctx, app, project, dir: path.join(f.workspace, 'alpha') };
  envs.push(env);
  return env;
}

function fileText(e: Env, rel: string): string {
  return readFileSync(path.join(e.dir, rel), 'utf8');
}

async function preview(e: Env, change: Record<string, unknown>): Promise<SettingsChangePreview> {
  const res = await e.app.inject({ method: 'POST', url: `/api/projects/${e.project.id}/settings/preview`, payload: change });
  expect(res.statusCode).toBe(200);
  return res.json().preview as SettingsChangePreview;
}

describe('project settings view', () => {
  it('reads the files and the database', async () => {
    const e = await setup();
    e.ctx.db.prepare("INSERT INTO project_rules (project_id, text, created_at, updated_at) VALUES (?, 'Use pnpm.', 'x', 'x')").run(e.project.id);
    const res = await e.app.inject({ method: 'GET', url: `/api/projects/${e.project.id}/settings` });
    expect(res.statusCode).toBe(200);
    const v = res.json().settings as ProjectSettingsView;
    expect(v.plugins).toEqual([
      expect.objectContaining({ key: 'github-workflow@github-workflows', enabled: true, reviewState: 'approved', skills: ['next-issue'], agents: ['test-engineer'] }),
    ]);
    expect(v.projectAgents).toEqual(['reviewer']);
    expect(v.projectSkills).toEqual(['deploy']);
    expect(v.mcpServers).toEqual([{ name: 'local', source: '.mcp.json', plugin: null }]);
    expect(v.permissions).toEqual({ allow: ['Bash(npm test:*)'], deny: [], ask: [], defaultMode: 'acceptEdits' });
    expect(v.files.settingsLocal.json).toEqual({ permissions: { allow: ['Bash(ls:*)'] } });
    expect(v.files.claudeMd.content).toContain('climbing');
    expect(v.provider).toEqual({ kind: 'own', env: {}, model: null });
    expect(v.ownProvider).toEqual({ named: false, nonVertex: false, env: {}, model: 'claude-opus-5-5' });
    expect(v.defaultProvider).toEqual({ projectId: 'your-gcp-project', region: 'global' });
    expect(v).toMatchObject({ vcAccountId: 'personal', asanaAccountId: null });
    expect(v.rules.map((r) => r.text)).toEqual(['Use pnpm.']);
    expect(v.productionTargets).toEqual([]);
  });

  it('reads a provider the project\u2019s own settings name, for the "own setup" hint (spec section 6.14, item 3)', async () => {
    const e = await setup();
    e.f.write(
      'alpha/.claude/settings.json',
      JSON.stringify({ ...SETTINGS, env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' } }),
    );
    const res = await e.app.inject({ method: 'GET', url: `/api/projects/${e.project.id}/settings` });
    const v = res.json().settings as ProjectSettingsView;
    expect(v.ownProvider).toEqual({
      named: true,
      nonVertex: false,
      env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' },
      model: 'claude-opus-5-5',
    });
  });
});

describe('project file changes', () => {
  it('previews without writing, then applies with the plan key', async () => {
    const e = await setup();
    const before = fileText(e, '.claude/settings.json');
    const mtime = statSync(path.join(e.dir, '.claude/settings.json')).mtimeMs;
    const p = await preview(e, { addAllow: ['Bash(git status:*)'], addDeny: ['Bash(git push:*)'], removeAllow: ['Bash(npm test:*)'] });
    expect(p.problems).toEqual([]);
    expect(p.files.map((f) => f.path)).toEqual(['.claude/settings.json']);
    expect(p.files[0]!.diff).toContain('+      "Bash(git status:*)"');
    expect(p.files[0]!.diff).toContain('-      "Bash(npm test:*)"');
    expect(p.description).toEqual([
      'ACC adds the allow rule Bash(git status:*).',
      'ACC adds the deny rule Bash(git push:*).',
      'ACC removes the allow rule Bash(npm test:*).',
    ]);
    // The preview wrote nothing.
    expect(fileText(e, '.claude/settings.json')).toBe(before);
    expect(statSync(path.join(e.dir, '.claude/settings.json')).mtimeMs).toBe(mtime);

    const res = await e.app.inject({
      method: 'POST',
      url: `/api/projects/${e.project.id}/settings/apply`,
      payload: { addAllow: ['Bash(git status:*)'], addDeny: ['Bash(git push:*)'], removeAllow: ['Bash(npm test:*)'], planKey: p.planKey },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().written).toEqual(['.claude/settings.json']);
    const after = JSON.parse(fileText(e, '.claude/settings.json'));
    expect(after.permissions).toEqual({ allow: ['Bash(git status:*)'], deny: ['Bash(git push:*)'], defaultMode: 'acceptEdits' });
    // Other keys stay.
    expect(after.hooks).toEqual({ Stop: [] });
    expect(after.model).toBe('claude-opus-5-5');
    // settings.local.json never changes.
    expect(fileText(e, '.claude/settings.local.json')).toBe(JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }));
  });

  it('answers 409 with a new preview when a file changed after the preview', async () => {
    const e = await setup();
    const p = await preview(e, { claudeMd: '# Alpha\nNew text.\n' });
    expect(p.files[0]!.diff).toContain('+New text.');
    writeFileSync(path.join(e.dir, 'CLAUDE.md'), '# Alpha\nDave edited this.\n');
    const res = await e.app.inject({
      method: 'POST',
      url: `/api/projects/${e.project.id}/settings/apply`,
      payload: { claudeMd: '# Alpha\nNew text.\n', planKey: p.planKey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().preview.planKey).not.toBe(p.planKey);
    expect(fileText(e, 'CLAUDE.md')).toBe('# Alpha\nDave edited this.\n');
  });

  it('answers 409 for a wrong plan key and writes nothing', async () => {
    const e = await setup();
    const res = await e.app.inject({
      method: 'POST',
      url: `/api/projects/${e.project.id}/settings/apply`,
      payload: { addAllow: ['Read'], planKey: 'not-the-key' },
    });
    expect(res.statusCode).toBe(409);
    expect(fileText(e, '.claude/settings.json')).toBe(JSON.stringify(SETTINGS, null, 2) + '\n');
  });

  it('adds approved plugins, bundles, and MCP servers, and refuses unreviewed ones', async () => {
    const e = await setup();
    const risky = await preview(e, { enablePlugins: ['risky@other-market'] });
    expect(risky.problems.join(' ')).toMatch(/unreviewed/);

    const docs = e.ctx.catalog.list().find((i) => i.key === 'mcp/user/docs')!;
    e.ctx.catalog.setReview(docs.id, 'approved');
    const p = await preview(e, { addMcpServers: ['mcp/user/docs'], addBundles: ['read-only'], removeMcpServers: ['local'], disablePlugins: ['github-workflow@github-workflows'] });
    expect(p.problems).toEqual([]);
    expect(p.files.map((f) => f.path).sort()).toEqual(['.claude/settings.json', '.mcp.json']);
    const res = await e.app.inject({
      method: 'POST',
      url: `/api/projects/${e.project.id}/settings/apply`,
      payload: { addMcpServers: ['mcp/user/docs'], addBundles: ['read-only'], removeMcpServers: ['local'], disablePlugins: ['github-workflow@github-workflows'], planKey: p.planKey },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(fileText(e, '.mcp.json')).mcpServers).toEqual({ docs: { command: 'npx', args: ['-y', 'docs-mcp'], env: { DOCS_API_KEY: '${DOCS_API_KEY}' } } });
    const s = JSON.parse(fileText(e, '.claude/settings.json'));
    expect(s.enabledPlugins).toEqual({});
    expect(s.permissions.deny).toContain('Edit');
  });

  it('rejects bad rules and empty changes', async () => {
    const e = await setup();
    const bad = await preview(e, { addAllow: ['Bash(git status'] });
    expect(bad.problems.join(' ')).toMatch(/not valid/);
    const none = await preview(e, {});
    expect(none.problems).toEqual(['This change leaves every file as it is.']);
  });

  it('refuses to write through a link that leaves the project', async () => {
    const e = await setup();
    const outside = path.join(e.f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'CLAUDE.md'), 'outside\n');
    const linked = path.join(e.f.workspace, 'beta');
    mkdirSync(linked);
    writeFileSync(path.join(linked, 'CLAUDE.md'), '# Beta\n');
    symlinkSync(outside, path.join(linked, '.claude'));
    await addProjects(e.ctx, ['beta']);
    const beta = e.ctx.store.getByRelPath('beta')!;
    const res = await e.app.inject({ method: 'POST', url: `/api/projects/${beta.id}/settings/preview`, payload: { addAllow: ['Read'] } });
    expect(res.json().preview.problems.join(' ')).toMatch(/leads outside the project/);
  });
});

describe('database-only settings', () => {
  it('changes rules, permission rules, targets, and provider without touching files', async () => {
    const e = await setup();
    const files = ['CLAUDE.md', '.claude/settings.json', '.mcp.json'].map((f) => fileText(e, f));
    const base = `/api/projects/${e.project.id}/settings`;

    let res = await e.app.inject({ method: 'POST', url: `${base}/rules`, payload: { text: 'Run tests before you commit.' } });
    expect(res.statusCode).toBe(201);
    const ruleId = res.json().rule.id;
    expect(res.json().changes[0]).toMatchObject({ field: 'rules', before: null });
    res = await e.app.inject({ method: 'PATCH', url: `${base}/rules/${ruleId}`, payload: { enabled: false } });
    expect(res.json().rule.enabled).toBe(false);
    res = await e.app.inject({ method: 'DELETE', url: `${base}/rules/${ruleId}` });
    expect(res.json().changes[0].after).toBeNull();

    res = await e.app.inject({ method: 'POST', url: `${base}/permission-rules`, payload: { behavior: 'allow', rule: 'Bash(npm run build:*)' } });
    expect(res.statusCode).toBe(201);
    res = await e.app.inject({ method: 'POST', url: `${base}/permission-rules`, payload: { behavior: 'allow', rule: 'Bash(npm run build:*)' } });
    expect(res.statusCode).toBe(409);
    res = await e.app.inject({ method: 'POST', url: `${base}/permission-rules`, payload: { behavior: 'deny', rule: 'Bash(' } });
    expect(res.statusCode).toBe(400);

    res = await e.app.inject({ method: 'PUT', url: `${base}/production-targets`, payload: { targets: [{ kind: 'salesforce-org', value: 'prod' }] } });
    expect(res.json().changes).toEqual([{ field: 'productionTargets', before: [], after: [{ kind: 'salesforce-org', value: 'prod', note: null }] }]);
    res = await e.app.inject({ method: 'PUT', url: `${base}/production-targets`, payload: { targets: [{ kind: 'other', value: 'bad value; rm' }] } });
    expect(res.statusCode).toBe(400);

    // The accounts have their own route, PUT /api/projects/:id/accounts.
    res = await e.app.inject({ method: 'PUT', url: `${base}/account`, payload: { account: 'work' } });
    expect(res.statusCode).toBe(404);

    res = await e.app.inject({ method: 'PUT', url: `${base}/provider`, payload: { provider: { kind: 'vertex', model: 'claude-sonnet-5' } } });
    expect(res.json().provider).toEqual({ kind: 'vertex', env: { CLAUDE_CODE_USE_VERTEX: '1' }, model: 'claude-sonnet-5' });
    res = await e.app.inject({ method: 'PUT', url: `${base}/provider`, payload: { provider: { kind: 'default' } } });
    expect(res.json().provider).toEqual({ kind: 'default', env: {}, model: null });
    res = await e.app.inject({ method: 'PUT', url: `${base}/provider`, payload: { provider: { kind: 'own' } } });
    expect(res.json().provider.kind).toBe('own');

    // Phone alerts default to off (Phase 7, milestone M25, GitHub issue #1, Dave's decision of 2026-12-23 at 19:43 UTC).
    res = await e.app.inject({ method: 'GET', url: base });
    expect(res.json().settings.phoneAlertsEnabled).toBe(false);
    res = await e.app.inject({ method: 'PUT', url: `${base}/phone-alerts`, payload: { enabled: true } });
    expect(res.json()).toEqual({ phoneAlertsEnabled: true, changes: [{ field: 'phoneAlertsEnabled', before: false, after: true }] });
    expect(e.ctx.store.get(e.project.id)!.phoneAlertsEnabled).toBe(true);
    res = await e.app.inject({ method: 'PUT', url: `${base}/phone-alerts`, payload: { enabled: true } });
    expect(res.json().changes).toEqual([]);
    res = await e.app.inject({ method: 'PUT', url: `${base}/phone-alerts`, payload: { enabled: false } });
    expect(res.json().phoneAlertsEnabled).toBe(false);

    const view = (await e.app.inject({ method: 'GET', url: base })).json().settings as ProjectSettingsView;
    expect(view.permissionRules.map((r) => r.rule)).toEqual(['Bash(npm run build:*)']);
    expect(view.productionTargets).toEqual([{ kind: 'salesforce-org', value: 'prod', note: null }]);
    expect(view.vcAccountId).toBe('personal');
    expect(view.phoneAlertsEnabled).toBe(false);

    expect(['CLAUDE.md', '.claude/settings.json', '.mcp.json'].map((f) => fileText(e, f))).toEqual(files);
  });
});

describe('production targets reach the baseline check', () => {
  const repo = { currentBranch: 'feature', upstream: null, baseBranch: 'main', defaultBranch: 'main' };

  it('denies a Salesforce deploy to an org that the settings API named as production', async () => {
    const e = await setup();
    const res = await e.app.inject({
      method: 'PUT',
      url: `/api/projects/${e.project.id}/settings/production-targets`,
      payload: { targets: [{ kind: 'salesforce-org', value: 'acme-prod' }, { kind: 'other', value: 'billing-api' }] },
    });
    expect(res.statusCode).toBe(200);

    // The session manager reads the project through this store (spec 6.7, item 18).
    const facts = new ConversationsStore(e.ctx.db).project(e.project.id)!;
    expect(facts.productionTargets).toEqual(['acme-prod']);
    const ctx = { ...repo, productionTargets: facts.productionTargets };
    const denied = checkBaseline('sf project deploy start --target-org acme-prod', ctx);
    expect(denied.allowed).toBe(false);
    expect(checkBaseline('sf project deploy start -o ACME-PROD', ctx).allowed).toBe(false);
    expect(checkBaseline('sf project deploy start', ctx).allowed).toBe(false);
    expect(checkBaseline('sf project deploy start --target-org acme-sandbox', ctx).allowed).toBe(true);
  });

  it('reads legacy plain strings and skips targets that are not Salesforce orgs', () => {
    expect(salesforceProductionOrgs('["prod", {"kind":"salesforce-org","value":"uat"}, {"kind":"other","value":"api"}, 5, "prod"]')).toEqual(['prod', 'uat']);
    expect(salesforceProductionOrgs('not json')).toEqual([]);
    expect(salesforceProductionOrgs(null)).toEqual([]);
  });
});

describe('unified diff', () => {
  it('shows added, removed, and context lines', () => {
    const d = unifiedDiff('a\nb\nc\n', 'a\nB\nc\nd\n', 'x.txt');
    expect(d).toBe('--- a/x.txt\n+++ b/x.txt\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d\n');
    expect(unifiedDiff(null, 'new\n', 'n.txt')).toBe('--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,1 @@\n+new\n');
    expect(unifiedDiff('same\n', 'same\n', 's.txt')).toBe('');
  });
});
