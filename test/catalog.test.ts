// Tests for the catalog scanner, the catalog store and service, permission
// rules, and permission bundles (spec section 5, items 7 and 8, section 6.12,
// items 1 to 3, and section 6.20, item 24). Every config folder is a fixture
// under the system temp folder. The tests never read the real ~/.claude.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, type Db } from '../src/server/db/index.js';
import { catalogRoutes } from '../src/server/catalog/routes.js';
import { mergeBundles, normalizeRules, validateRule, validateRules } from '../src/server/catalog/rules.js';
import { parseFrontMatter, scanClaudeConfig } from '../src/server/catalog/scanner.js';
import { CatalogService, SEED_NOTE } from '../src/server/catalog/service.js';
import { EventBus, type ServerEvent } from '../src/shared/events.js';
import type { CatalogItem, PermissionBundle } from '../src/shared/catalog.js';

const SECRETS = ['sk-secret-value', 'Bearer xyz', 'ghp-plugin-secret', 'hdr-secret', 'abc123', 'pw-secret', 'qs-secret'];

interface ConfigFixture {
  root: string;
  configDir: string;
  userConfig: string;
  dbFile: string;
  write(rel: string, content: string | object): string;
  cleanup(): void;
}

function makeConfigFixture(): ConfigFixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
  const configDir = path.join(root, 'claude');
  const write = (rel: string, content: string | object) => {
    const p = path.join(configDir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    return p;
  };

  // Marketplace 1 is shaped like github-workflows. Its installLocation points
  // at another container's home, so the scanner must map it onto the fixture.
  write('plugins/known_marketplaces.json', {
    'github-workflows': {
      source: { source: 'github', repo: 'example/github-workflows' },
      installLocation: '/home/nobody/.claude/plugins/marketplaces/github-workflows',
    },
    impeccable: { source: { source: 'github', repo: 'example/impeccable' } },
    ghost: { source: { source: 'git', url: 'https://example.com/ghost.git' } },
  });
  write('plugins/installed_plugins.json', {
    version: 2,
    plugins: {
      'github-workflow@github-workflows': [
        {
          scope: 'user',
          installPath: '/home/nobody/.claude/plugins/cache/github-workflows/github-workflow/1.0.0',
          version: '1.0.0',
        },
      ],
    },
  });
  write('plugins/marketplaces/github-workflows/.claude-plugin/marketplace.json', {
    name: 'github-workflows',
    plugins: [
      { name: 'github-workflow', source: './plugins/github-workflow', description: 'Workflow skills.', version: '1.0.0' },
      { name: 'external-tool', source: { source: 'github', repo: 'example/external' }, description: 'Lives elsewhere.' },
      { name: 'escaper', source: '../../../../outside', description: 'Tries to climb out.' },
    ],
  });
  // The marketplace copy has a skill that the installed copy lacks. The
  // scanner must read the installed copy.
  write('plugins/marketplaces/github-workflows/plugins/github-workflow/skills/stale-skill/SKILL.md', '---\nname: stale-skill\n---\n');
  const cache = 'plugins/cache/github-workflows/github-workflow/1.0.0';
  write(`${cache}/.claude-plugin/plugin.json`, { name: 'github-workflow', version: '1.0.0', description: 'Plugin JSON text.' });
  write(
    `${cache}/skills/next-issue/SKILL.md`,
    '---\nname: next-issue\ndescription: Pick the next issue. Use when asked "what\'s next".\nallowed-tools: Bash(gh *)\n---\n# Body\n',
  );
  write(`${cache}/skills/no-front-matter/SKILL.md`, '# Just a body\n');
  write(`${cache}/skills/not-a-skill/README.md`, 'No SKILL.md here.');
  write(
    `${cache}/agents/code-writer.md`,
    '---\nname: "code-writer"\ndescription: "Writes code.\\\\n\\\\n<example>\\\\nuser: \\"hi\\"\\\\n</example>"\nmodel: opus\n---\nBody\n',
  );
  write(`${cache}/agents/notes.txt`, 'Not an agent.');
  write(`${cache}/.mcp.json`, {
    mcpServers: {
      'gh-helper': { command: 'node', args: ['server.js', '--token', 'abc123'], env: { GH_TOKEN: 'ghp-plugin-secret' } },
    },
  });

  // Marketplace 2 is shaped like impeccable, with source "./plugin".
  write('plugins/marketplaces/impeccable/.claude-plugin/marketplace.json', {
    name: 'impeccable',
    plugins: [
      { name: 'impeccable', source: './plugin', version: '4.13.20' },
      { name: 'broken', source: './broken' },
    ],
  });
  write('plugins/marketplaces/impeccable/plugin/.claude-plugin/plugin.json', {
    name: 'impeccable',
    description: 'Design fluency.',
    version: '4.13.20',
    skills: './skills/',
    mcpServers: {
      'design-api': {
        type: 'http',
        url: 'https://user:pw-secret@api.example.com/mcp?key=qs-secret',
        headers: { 'X-Key': 'hdr-secret' },
      },
    },
  });
  write(
    'plugins/marketplaces/impeccable/plugin/skills/impeccable/SKILL.md',
    `---\nname: impeccable\ndescription: |\n  Design and polish a frontend.\n  ${'x'.repeat(1200)}\nversion: 4.13.20\n---\n`,
  );
  write(
    'plugins/marketplaces/impeccable/plugin/agents/impeccable-documenter.md',
    '---\nname: impeccable-documenter\ndescription: Records DESIGN.md.\nmodel: inherit\n---\n',
  );
  write('plugins/marketplaces/impeccable/broken/.claude-plugin/plugin.json', '{ "name": "broken", "secret": "sk-secret-value" ');

  const userConfig = path.join(root, 'claude', '.claude.json');
  writeFileSync(
    userConfig,
    JSON.stringify({
      numStartups: 3,
      mcpServers: {
        'secret-server': { command: 'npx', args: ['-y', 'some-server', '--api-key=abc123'], env: { API_KEY: 'sk-secret-value' } },
        remote: { type: 'http', url: 'https://mcp.example.com/x', headers: { Authorization: 'Bearer xyz' } },
      },
    }),
  );

  return {
    root,
    configDir,
    userConfig,
    dbFile: path.join(root, 'data', 'acc-test.db'),
    write,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const EXPECTED_KEYS = [
  'github-workflow@github-workflows',
  'github-workflow@github-workflows/skill/next-issue',
  'github-workflow@github-workflows/skill/no-front-matter',
  'github-workflow@github-workflows/agent/code-writer',
  'github-workflow@github-workflows/mcp/gh-helper',
  'external-tool@github-workflows',
  'escaper@github-workflows',
  'impeccable@impeccable',
  'impeccable@impeccable/skill/impeccable',
  'impeccable@impeccable/agent/impeccable-documenter',
  'impeccable@impeccable/mcp/design-api',
  'broken@impeccable',
  'mcp/user/secret-server',
  'mcp/user/remote',
].sort();

describe('front matter parser', () => {
  it('reads plain, quoted, escaped, and block values', () => {
    const fm = parseFrontMatter('---\na: plain value\nb: "quoted \\"x\\"\\nline"\nc: \'it\'\'s\'\nd: >\n  one\n  two\n---\nbody');
    expect(fm).toEqual({ a: 'plain value', b: 'quoted "x"\nline', c: "it's", d: 'one two' });
    expect(parseFrontMatter('no front matter')).toEqual({});
  });
});

describe('scanner', () => {
  let f: ConfigFixture;
  beforeEach(() => {
    f = makeConfigFixture();
  });
  afterEach(() => f.cleanup());

  it('finds every item with the right keys and details', () => {
    const out = scanClaudeConfig({ claudeConfigDir: f.configDir, userConfigFile: f.userConfig });
    expect(out.configDirFound).toBe(true);
    expect(out.items.map((i) => i.key).sort()).toEqual(EXPECTED_KEYS);
    const byKey = new Map(out.items.map((i) => [i.key, i]));

    const gw = byKey.get('github-workflow@github-workflows')!;
    expect(gw.details.installed).toBe(true);
    expect(gw.details.marketplaceSource).toEqual({ source: 'github', repo: 'example/github-workflows' });
    expect(gw.details.skills).toEqual(['next-issue', 'no-front-matter']);
    expect(gw.details.agents).toEqual(['code-writer']);
    expect(gw.details.mcpServers).toEqual(['gh-helper']);
    expect(gw.sourcePath).toBe(path.join(f.configDir, 'plugins/cache/github-workflows/github-workflow/1.0.0'));
    expect(gw.description).toBe('Workflow skills.');

    const agent = byKey.get('github-workflow@github-workflows/agent/code-writer')!;
    expect(agent.details.model).toBe('opus');
    expect(agent.description).toBe('Writes code.\n\n<example>\nuser: "hi"\n</example>');
    expect(byKey.get('github-workflow@github-workflows/skill/next-issue')!.description).toBe(
      'Pick the next issue. Use when asked "what\'s next".',
    );

    const ext = byKey.get('external-tool@github-workflows')!;
    expect(ext.details).toMatchObject({ installed: false, skills: [], agents: [], mcpServers: [] });
    expect(ext.sourcePath).toBeNull();

    const imp = byKey.get('impeccable@impeccable')!;
    expect(imp.details.installed).toBe(false);
    expect(imp.version).toBe('4.13.20');
    expect(imp.details.skills).toEqual(['impeccable']);
    expect(imp.details.agents).toEqual(['impeccable-documenter']);
    expect(byKey.get('impeccable@impeccable/skill/impeccable')!.description!.length).toBe(1000);
    expect(byKey.get('impeccable@impeccable/agent/impeccable-documenter')!.details.model).toBe('inherit');

    expect(byKey.get('impeccable@impeccable/mcp/design-api')!.details).toEqual({
      scope: 'plugin',
      transport: 'http',
      command: null,
      args: [],
      url: 'https://api.example.com/mcp',
      envNames: [],
      headerNames: ['X-Key'],
    });
    expect(byKey.get('github-workflow@github-workflows/mcp/gh-helper')!.details).toMatchObject({
      transport: 'stdio',
      command: 'node',
      args: ['server.js', '--token', '<hidden>'],
      envNames: ['GH_TOKEN'],
    });
    expect(byKey.get('mcp/user/secret-server')!.details).toMatchObject({
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'some-server', '--api-key=<hidden>'],
      envNames: ['API_KEY'],
    });
    expect(byKey.get('mcp/user/remote')!.details).toMatchObject({ transport: 'http', headerNames: ['Authorization'] });

    // Warnings cover the missing marketplace, the escaping source, and the
    // broken JSON file, and none of them quotes a secret.
    expect(out.warnings.some((w) => w.includes('ghost'))).toBe(true);
    expect(out.warnings.some((w) => w.includes('../../../../outside') && w.includes('leaves its folder'))).toBe(true);
    expect(out.warnings.some((w) => w.includes('broken') && w.includes('not valid JSON'))).toBe(true);
    const text = JSON.stringify(out);
    for (const s of SECRETS) expect(text).not.toContain(s);
  });

  it('reports a missing config folder without throwing', () => {
    const out = scanClaudeConfig({ claudeConfigDir: path.join(f.root, 'nope'), userConfigFile: null });
    expect(out.configDirFound).toBe(false);
    expect(out.items).toEqual([]);
    expect(out.warnings[0]).toMatch(/does not exist/);
  });

  it('refuses a skills path that climbs out of the plugin folder', () => {
    f.write('plugins/marketplaces/impeccable/plugin/.claude-plugin/plugin.json', { name: 'impeccable', skills: ['../../../../..'] });
    const out = scanClaudeConfig({ claudeConfigDir: f.configDir });
    expect(out.warnings.some((w) => w.includes('"../../../../.."'))).toBe(true);
    expect(out.items.find((i) => i.key === 'impeccable@impeccable')!.details.skills).toEqual(['impeccable']);
  });
});

describe('rules', () => {
  it('accepts well-formed rules', () => {
    for (const rule of [
      'Bash(git status:*)',
      'Read(./src/**)',
      'mcp__server__tool',
      'mcp__github',
      'mcp__my-server__tool_*',
      'WebFetch(domain:example.com)',
      'Edit',
      'Bash(echo $(date))',
    ]) {
      expect(validateRule(rule), rule).toEqual({ error: null, warning: null });
    }
  });

  it('warns on an unknown but well-formed tool', () => {
    const r = validateRule('FutureTool(x)');
    expect(r.error).toBeNull();
    expect(r.warning).toMatch(/FutureTool/);
  });

  it('rejects bad rules with full sentences', () => {
    const bad = [
      '',
      '   ',
      'x'.repeat(501),
      'Bash(ls\n)',
      'Bash(git status',
      'Bash)',
      'Bash(a))(',
      'Bash()',
      'bash(ls)',
      'Web Fetch',
      'Bash(git:* status)',
      'mcp__',
      'mcp__bad server',
      'mcp__s__t(x)',
    ];
    for (const rule of bad) {
      const r = validateRule(rule);
      expect(r.error, JSON.stringify(rule)).toMatch(/^[A-Z].*\.$/);
    }
  });

  it('normalizes and validates lists', () => {
    expect(normalizeRules([' Read ', '', 'Read', 'Edit', '  '])).toEqual(['Read', 'Edit']);
    const v = validateRules(['Read', 'Bash()', ''], ['Nope(x)', 'bad rule']);
    expect(v.problems).toEqual([
      { rule: 'Bash()', list: 'allow', message: expect.any(String) },
      { rule: 'bad rule', list: 'deny', message: expect.any(String) },
    ]);
    expect(v.warnings).toEqual([{ rule: 'Nope(x)', list: 'deny', message: expect.any(String) }]);
  });

  it('merges bundles in order and lets deny win', () => {
    const merged = mergeBundles([
      { allow: ['Read', 'Edit', 'Bash(git push:*)'], deny: ['Write'] },
      { allow: ['Glob', 'Read', 'Write'], deny: ['Bash(git push:*)', 'Write'] },
    ]);
    expect(merged).toEqual({ allow: ['Read', 'Edit', 'Glob'], deny: ['Write', 'Bash(git push:*)'] });
  });
});

describe('catalog service and API', () => {
  let f: ConfigFixture;
  let db: Db;
  let bus: EventBus;
  let events: ServerEvent[];
  let catalog: CatalogService;
  let app: FastifyInstance;

  beforeEach(async () => {
    f = makeConfigFixture();
    db = openDatabase(f.dbFile);
    bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    catalog = new CatalogService({ db, bus, claudeConfigDir: f.configDir, userConfigFile: f.userConfig });
    app = Fastify();
    await app.register(catalogRoutes, { catalog });
    await app.ready();
    // The first Fastify start in a busy worker can pass the default 10 second hook limit.
  }, 30_000);

  afterEach(async () => {
    await app.close();
    db.close();
    f.cleanup();
  });

  const byKey = () => new Map(catalog.list({ includeMissing: true }).map((i) => [i.key, i]));

  it('seeds the approved plugins on the first scan only', () => {
    const result = catalog.scan();
    expect(result.added).toBe(EXPECTED_KEYS.length);
    expect(result.seededApproved.sort()).toEqual(['github-workflow@github-workflows', 'impeccable@impeccable']);
    const items = byKey();
    expect(items.get('github-workflow@github-workflows')!.reviewState).toBe('approved');
    expect(items.get('github-workflow@github-workflows')!.reviewNote).toBe(SEED_NOTE);
    expect(items.get('impeccable@impeccable')!.reviewState).toBe('approved');
    for (const [key, item] of items) {
      if (key !== 'github-workflow@github-workflows' && key !== 'impeccable@impeccable') expect(item.reviewState, key).toBe('unreviewed');
    }
    expect(events.some((e) => e.type === 'catalog.scanned')).toBe(true);

    // Dave rejects a seeded plugin. A rescan keeps the rejection.
    const imp = items.get('impeccable@impeccable')!;
    catalog.setReview(imp.id, 'rejected', 'Not now.');
    const again = catalog.scan();
    expect(again.added).toBe(0);
    expect(again.seededApproved).toEqual([]);
    expect(catalog.get(imp.id).reviewState).toBe('rejected');
    expect(catalog.get(imp.id).reviewNote).toBe('Not now.');
  });

  it('keeps review states on rescan and marks vanished items missing', () => {
    catalog.scan();
    const skill = byKey().get('impeccable@impeccable/skill/impeccable')!;
    catalog.setReview(skill.id, 'approved');
    rmSync(path.join(f.configDir, 'plugins/marketplaces/impeccable/plugin/skills/impeccable'), { recursive: true });
    const result = catalog.scan();
    expect(result.missing).toBe(1);
    expect(result.added).toBe(0);
    expect(catalog.list({}).some((i) => i.key === skill.key)).toBe(false);
    const missing = catalog.get(skill.id);
    expect(missing.present).toBe(false);
    expect(missing.reviewState).toBe('approved');

    // The skill comes back with its review intact.
    f.write('plugins/marketplaces/impeccable/plugin/skills/impeccable/SKILL.md', '---\nname: impeccable\n---\n');
    const back = catalog.scan();
    expect(back.missing).toBe(0);
    expect(back.updated).toBeGreaterThanOrEqual(1);
    expect(catalog.get(skill.id)).toMatchObject({ present: true, reviewState: 'approved' });
  });

  it('keeps every row present when the config folder is missing', () => {
    catalog.scan();
    rmSync(f.configDir, { recursive: true, force: true });
    const result = catalog.scan();
    expect(result.missing).toBe(0);
    expect(result.warnings.some((w) => w.includes('does not exist'))).toBe(true);
    expect(catalog.list({}).length).toBe(EXPECTED_KEYS.length);
  });

  it('never stores or returns a secret value', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/catalog' });
    expect(list.statusCode).toBe(200);
    const scan = await app.inject({ method: 'POST', url: '/api/catalog/scan' });
    const ids = (list.json().items as CatalogItem[]).map((i) => i.id);
    const details = await Promise.all(ids.map((id) => app.inject({ method: 'GET', url: `/api/catalog/${id}` })));
    for (const body of [list.body, scan.body, ...details.map((d) => d.body)]) {
      for (const s of SECRETS) expect(body).not.toContain(s);
    }

    const rows = JSON.stringify(db.prepare('SELECT * FROM catalog_items').all());
    for (const s of SECRETS) expect(rows).not.toContain(s);
    const bytes = [f.dbFile, `${f.dbFile}-wal`]
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p).toString('latin1'))
      .join('');
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).toContain('mcp/user/secret-server');
    for (const s of SECRETS) expect(bytes).not.toContain(s);
  });

  it('lists, filters, and reviews through the API', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/catalog' });
    expect(first.json().lastScan.added).toBe(EXPECTED_KEYS.length);
    const items = first.json().items as CatalogItem[];
    expect(items.map((i) => i.kind)).toEqual([...items.map((i) => i.kind)].sort((a, b) => order(a) - order(b)));

    const plugins = await app.inject({ method: 'GET', url: '/api/catalog?kind=plugin&state=approved' });
    expect((plugins.json().items as CatalogItem[]).map((i) => i.key).sort()).toEqual([
      'github-workflow@github-workflows',
      'impeccable@impeccable',
    ]);
    const search = await app.inject({ method: 'GET', url: '/api/catalog?q=DESIGN.md' });
    expect((search.json().items as CatalogItem[]).map((i) => i.key)).toEqual(['impeccable@impeccable/agent/impeccable-documenter']);
    const ofPlugin = await app.inject({ method: 'GET', url: '/api/catalog?plugin=impeccable%40impeccable' });
    expect(ofPlugin.json().items).toHaveLength(3);
    expect((await app.inject({ method: 'GET', url: '/api/catalog?kind=nope' })).statusCode).toBe(400);

    const gw = items.find((i) => i.key === 'github-workflow@github-workflows')!;
    const detail = await app.inject({ method: 'GET', url: `/api/catalog/${gw.id}` });
    expect((detail.json().children as CatalogItem[]).map((c) => c.key)).toEqual([
      'github-workflow@github-workflows/skill/next-issue',
      'github-workflow@github-workflows/skill/no-front-matter',
      'github-workflow@github-workflows/agent/code-writer',
      'github-workflow@github-workflows/mcp/gh-helper',
    ]);

    const review = await app.inject({
      method: 'PUT',
      url: `/api/catalog/${gw.id}/review`,
      payload: { state: 'rejected', note: 'Testing.' },
    });
    expect(review.statusCode).toBe(200);
    expect(review.json().item).toMatchObject({ reviewState: 'rejected', reviewNote: 'Testing.' });
    expect(review.json().item.reviewedAt).toBeTruthy();
    expect(events.some((e) => e.type === 'catalog.reviewed' && e.data.itemId === gw.id)).toBe(true);
    expect((await app.inject({ method: 'PUT', url: `/api/catalog/${gw.id}/review`, payload: { state: 'maybe' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/catalog/99999/review', payload: { state: 'approved' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/catalog/abc' })).statusCode).toBe(404);
  });

  it('has the seeded bundles after migration', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/bundles' });
    const bundles = res.json().bundles as PermissionBundle[];
    expect(bundles.map((b) => b.name)).toEqual(['read-only', 'trial-safe']);
    const trial = bundles.find((b) => b.name === 'trial-safe')!;
    expect(trial.builtIn).toBe(true);
    expect(trial.deny).toContain('Bash(git push:*)');
    expect(bundles.find((b) => b.name === 'read-only')!.builtIn).toBe(false);
    // Every seeded rule passes the validator.
    for (const b of bundles) expect(validateRules(b.allow, b.deny).problems).toEqual([]);
  });

  it('creates, reads, updates, and deletes bundles through the API', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/bundles',
      payload: { name: 'Can push', description: ' Pushes. ', allow: [' Bash(git push:*) ', 'Read', 'Read', ''], deny: [] },
    });
    expect(created.statusCode).toBe(201);
    const bundle = created.json().bundle as PermissionBundle;
    expect(bundle).toMatchObject({ name: 'Can push', description: 'Pushes.', allow: ['Bash(git push:*)', 'Read'], deny: [], builtIn: false });
    expect(events.some((e) => e.type === 'bundle.changed' && e.data.change === 'created')).toBe(true);

    expect((await app.inject({ method: 'GET', url: `/api/bundles/${bundle.id}` })).json().bundle.name).toBe('Can push');
    expect((await app.inject({ method: 'GET', url: '/api/bundles/9999' })).statusCode).toBe(404);

    const dup = await app.inject({ method: 'POST', url: '/api/bundles', payload: { name: 'CAN PUSH', allow: [] } });
    expect(dup.statusCode).toBe(409);
    const badName = await app.inject({ method: 'POST', url: '/api/bundles', payload: { name: 'bad/name' } });
    expect(badName.statusCode).toBe(400);

    const badRules = await app.inject({
      method: 'POST',
      url: '/api/bundles',
      payload: { name: 'Broken', allow: ['Bash()', 'Read'], deny: ['bash(rm)'] },
    });
    expect(badRules.statusCode).toBe(400);
    expect(badRules.json().problems.map((p: { rule: string }) => p.rule)).toEqual(['Bash()', 'bash(rm)']);
    expect(badRules.json().error).toContain('Bash()');
    expect(badRules.json().error).toContain('bash(rm)');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/bundles/${bundle.id}`,
      payload: { name: 'Can push v2', deny: ['Bash(git push --force:*)'] },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().bundle).toMatchObject({ name: 'Can push v2', allow: ['Bash(git push:*)', 'Read'], deny: ['Bash(git push --force:*)'] });

    const del = await app.inject({ method: 'DELETE', url: `/api/bundles/${bundle.id}` });
    expect(del.json()).toEqual({ deleted: true });
    expect((await app.inject({ method: 'DELETE', url: `/api/bundles/${bundle.id}` })).statusCode).toBe(404);
  });

  it('protects the built-in trial-safe bundle but not read-only', async () => {
    const trial = catalog.bundles.getByName('TRIAL-SAFE')!;
    expect(trial.name).toBe('trial-safe');
    expect((await app.inject({ method: 'DELETE', url: `/api/bundles/${trial.id}` })).statusCode).toBe(409);
    const rename = await app.inject({ method: 'PATCH', url: `/api/bundles/${trial.id}`, payload: { name: 'loose' } });
    expect(rename.statusCode).toBe(409);
    const edit = await app.inject({
      method: 'PATCH',
      url: `/api/bundles/${trial.id}`,
      payload: { name: 'trial-safe', description: 'Edited.', deny: [...trial.deny, 'Bash(npm publish:*)'] },
    });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().bundle.deny).toContain('Bash(npm publish:*)');

    const readOnly = catalog.bundles.getByName('read-only')!;
    expect((await app.inject({ method: 'DELETE', url: `/api/bundles/${readOnly.id}` })).statusCode).toBe(200);
    expect(catalog.bundles.getByName('read-only')).toBeNull();

    expect(() => catalog.bundles.getMany(['trial-safe', 'read-only'])).toThrow(/"read-only" doesn't exist/);
    expect(catalog.bundles.getMany([trial.id, 'Trial-Safe']).map((b) => b.id)).toEqual([trial.id]);
  });

  it('validates rules for the editor', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/bundles/validate',
      payload: { allow: ['Read', ' Read ', 'Bash()', 'Futuristic'], deny: ['', 'mcp__github'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      problems: [{ rule: 'Bash()', list: 'allow', message: expect.any(String) }],
      warnings: [{ rule: 'Futuristic', list: 'allow', message: expect.any(String) }],
      normalized: { allow: ['Read', 'Bash()', 'Futuristic'], deny: ['mcp__github'] },
    });
  });
});

function order(kind: string): number {
  return ['plugin', 'skill', 'agent', 'mcp_server'].indexOf(kind);
}
