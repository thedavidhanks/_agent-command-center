// Unit tests for the Phase 3 pages' pure logic (milestone M13): the catalog
// filter, the creation form's account rules, the labels that name a change,
// the project settings draft, and the sentences for database-only changes.
import { describe, expect, it } from 'vitest';
import type { CatalogItem } from '../src/shared/catalog.js';
import type { CreationForm, CreationPreview } from '../src/shared/creation.js';
import {
  addonAllowed,
  applyLabel,
  commandLine,
  countByState,
  createLabel,
  creationChoices,
  describeFieldChange,
  describeFieldChanges,
  fitToAccount,
  githubConfirmed,
  groupCatalog,
  inChange,
  isEmptyChange,
  joinAnd,
  parseRules,
  remoteAllowed,
  repoToConfirm,
  rulesText,
  shellWord,
  templateAllowed,
  toggleInChange,
  withClaudeMd,
} from '../src/web/lib/phase3-logic.js';

let nextId = 1;
function item(kind: CatalogItem['kind'], key: string, extra: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: nextId++,
    kind,
    key,
    name: key.split('/').pop()!.split('@')[0]!,
    pluginKey: null,
    marketplace: null,
    description: null,
    version: null,
    sourcePath: null,
    details: {},
    reviewState: 'unreviewed',
    reviewNote: null,
    reviewedAt: null,
    present: true,
    firstSeenAt: '2026-12-23T00:00:00Z',
    lastSeenAt: '2026-12-23T00:00:00Z',
    ...extra,
  };
}

const GW = 'github-workflow@github-workflows';
const items: CatalogItem[] = [
  item('plugin', GW, { reviewState: 'approved', description: 'Issue and PR skills.' }),
  item('skill', `${GW}/skill/next-issue`, { pluginKey: GW, description: 'Pick the next issue.' }),
  item('agent', `${GW}/agent/code-writer`, { pluginKey: GW, reviewState: 'approved' }),
  item('plugin', 'playwright@official', { reviewState: 'rejected' }),
  item('mcp_server', 'playwright@official/mcp/playwright', { pluginKey: 'playwright@official' }),
  item('mcp_server', 'mcp/user/context7', { reviewState: 'approved' }),
  item('skill', 'gone@nowhere/skill/orphan', { pluginKey: 'gone@nowhere' }),
];

describe('groupCatalog', () => {
  it('nests children under their plugin and keeps loose items last', () => {
    const groups = groupCatalog(items, { state: 'all', kind: 'all', q: '' });
    expect(groups.map((g) => g.plugin?.key ?? null)).toEqual([GW, 'playwright@official', null]);
    expect(groups[0]!.children.map((c) => c.name)).toEqual(['next-issue', 'code-writer']);
    expect(groups[2]!.children.map((c) => c.key)).toEqual(['mcp/user/context7', 'gone@nowhere/skill/orphan']);
  });

  it('shows a plugin as the parent of matching children when the plugin itself does not match', () => {
    const groups = groupCatalog(items, { state: 'unreviewed', kind: 'all', q: '' });
    const gw = groups.find((g) => g.plugin?.key === GW)!;
    expect(gw.pluginMatches).toBe(false);
    expect(gw.children.map((c) => c.name)).toEqual(['next-issue']);
  });

  it('returns one flat group when a kind is chosen', () => {
    const groups = groupCatalog(items, { state: 'all', kind: 'mcp_server', q: '' });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.plugin).toBeNull();
    expect(groups[0]!.children.map((c) => c.key)).toEqual(['playwright@official/mcp/playwright', 'mcp/user/context7']);
  });

  it('matches the text filter against name, key, and description in any case', () => {
    const groups = groupCatalog(items, { state: 'all', kind: 'all', q: 'NEXT ISSUE.' });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.children.map((c) => c.name)).toEqual(['next-issue']);
    expect(groupCatalog(items, { state: 'approved', kind: 'plugin', q: 'zzz' })).toEqual([]);
  });

  it('counts review states and offers only approved plugins and user MCP servers to the creation form', () => {
    expect(countByState(items)).toEqual({ unreviewed: 3, approved: 3, rejected: 1 });
    const c = creationChoices([...items, item('plugin', 'old@x', { reviewState: 'approved', present: false })]);
    expect(c.plugins.map((p) => p.key)).toEqual([GW]);
    expect(c.mcpServers.map((m) => m.key)).toEqual(['mcp/user/context7']);
  });
});

describe('the creation form account rules', () => {
  const base: CreationForm = { name: 'n', description: 'd', kind: 'code', account: 'work', remote: 'github-work', template: 'salesforce', addons: ['bitbucket', 'playwright'] };

  it('keeps each account to its own GitHub, and keeps Salesforce and Bitbucket for work', () => {
    expect(remoteAllowed('personal', 'github-work')).toBe(false);
    expect(remoteAllowed('work', 'github-personal')).toBe(false);
    expect(remoteAllowed('personal', 'nas')).toBe(true);
    expect(templateAllowed('personal', 'salesforce')).toBe(false);
    expect(templateAllowed('work', 'salesforce')).toBe(true);
    expect(addonAllowed('personal', 'bitbucket')).toBe(false);
    expect(addonAllowed('personal', 'playwright')).toBe(true);
  });

  it('fixes the form after a switch to personal and says what changed', () => {
    const { form, notes } = fitToAccount({ ...base, account: 'personal' });
    expect(form.remote).toBe('github-personal');
    expect(form.template).toBe('none');
    expect(form.addons).toEqual(['playwright']);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatch(/^The remote changed to GitHub personal/);
  });

  it('keeps Bitbucket for work projects and moves a personal Bitbucket remote to GitHub personal (M19)', () => {
    expect(remoteAllowed('work', 'bitbucket')).toBe(true);
    expect(remoteAllowed('personal', 'bitbucket')).toBe(false);
    const personal = fitToAccount({ ...base, remote: 'bitbucket', account: 'personal', template: 'none', addons: [] });
    expect(personal.form.remote).toBe('github-personal');
    expect(personal.notes).toEqual(['The remote changed to GitHub personal, because only work projects can use Bitbucket.']);
  });

  it('changes nothing when the form already fits', () => {
    expect(fitToAccount(base)).toEqual({ form: base, notes: [] });
    const nas = fitToAccount({ ...base, account: 'personal', remote: 'nas', template: 'node', addons: [] });
    expect(nas.notes).toEqual([]);
  });
});

function preview(remote: Partial<CreationPreview['remote']>): CreationPreview {
  return {
    slug: 'notes',
    folder: 'projects/notes',
    files: [
      { path: 'projects/notes/CLAUDE.md', content: '# Notes\n' },
      { path: 'projects/notes/.gitignore', content: '' },
    ],
    gitCommands: [],
    remote: { kind: 'nas', url: 'ssh://u@h/x/notes.git', githubRepo: null, githubLogin: null, nasPath: '/x/notes.git', commands: [], ...remote },
    push: { where: 'push', argv: ['git', 'push', '-u', 'origin', 'main'], description: '' },
    definition: null,
    enabledPlugins: [],
    mcpServers: [],
    permissions: { allow: [], deny: [] },
    actions: [],
    warnings: [],
    problems: [],
    planKey: 'k',
  };
}

describe('labels that name the change', () => {
  it('names the folder, the remote, and the single push on the create button', () => {
    expect(createLabel(preview({}))).toBe('Create projects/notes: write 2 files, commit, create the NAS repo /x/notes.git, and push once');
    const gh = preview({ kind: 'github', githubRepo: 'octo-personal/notes', githubLogin: 'octo-personal', nasPath: null });
    expect(createLabel(gh)).toBe('Create projects/notes: write 2 files, commit, create the private GitHub repo octo-personal/notes, and push once');
  });

  it('needs the exact owner/name for a GitHub repo and nothing for the NAS', () => {
    const gh = preview({ kind: 'github', githubRepo: 'octo-personal/notes' });
    expect(githubConfirmed(gh, '')).toBe(false);
    expect(githubConfirmed(gh, 'octo-personal/Notes')).toBe(false);
    expect(githubConfirmed(gh, ' octo-personal/notes ')).toBe(true);
    expect(githubConfirmed(preview({}), '')).toBe(true);
  });

  it('names the Bitbucket repo on the create button and needs its exact workspace/name (M19)', () => {
    const bb = preview({ kind: 'bitbucket', bitbucketRepo: 'example-team/notes', url: 'https://bitbucket.org/example-team/notes.git', nasPath: null });
    expect(createLabel(bb)).toBe('Create projects/notes: write 2 files, commit, create the private Bitbucket repo example-team/notes, and push once');
    expect(repoToConfirm(bb)).toBe('example-team/notes');
    expect(repoToConfirm(preview({}))).toBeNull();
    expect(githubConfirmed(bb, 'example-team/Notes')).toBe(false);
    expect(githubConfirmed(bb, 'example-team/notes')).toBe(true);
  });

  it('names the files on the apply button', () => {
    expect(applyLabel(['.claude/settings.json'])).toBe('Apply: write .claude/settings.json');
    expect(applyLabel(['.claude/settings.json', 'CLAUDE.md'])).toBe('Apply: write .claude/settings.json and CLAUDE.md');
    expect(applyLabel([])).toBe('Apply: nothing to write');
  });

  it('joins lists and quotes commands for display', () => {
    expect(joinAnd(['a', 'b', 'c'])).toBe('a, b, and c');
    expect(joinAnd(['a'])).toBe('a');
    expect(shellWord("it's")).toBe(`'it'\\''s'`);
    expect(shellWord('')).toBe("''");
    expect(commandLine({ where: 'github', argv: ['gh', 'repo', 'create', 'a/b', '--description', 'My notes'], description: '' })).toBe(
      "gh repo create a/b --description 'My notes'",
    );
    expect(commandLine({ where: 'nas-ssh', argv: ['mkdir -p /x && git init --bare'], description: '' })).toBe('mkdir -p /x && git init --bare');
  });
});

describe('rules text', () => {
  it('reads one rule per line and drops blank lines', () => {
    expect(parseRules('  Read\n\nBash(npm test:*)  \r\nGrep\n')).toEqual(['Read', 'Bash(npm test:*)', 'Grep']);
    expect(rulesText(['Read', 'Grep'])).toBe('Read\nGrep');
  });
});

describe('the project settings draft', () => {
  it('toggles list fields and drops empty ones', () => {
    let c = toggleInChange({}, 'addAllow', 'Read');
    expect(c).toEqual({ addAllow: ['Read'] });
    expect(inChange(c, 'addAllow', 'Read')).toBe(true);
    c = toggleInChange(c, 'addDeny', 'Bash(rm:*)');
    c = toggleInChange(c, 'addAllow', 'Read');
    expect(c).toEqual({ addDeny: ['Bash(rm:*)'] });
    expect(isEmptyChange(c)).toBe(false);
    expect(isEmptyChange(toggleInChange(c, 'addDeny', 'Bash(rm:*)'))).toBe(true);
  });

  it('keeps CLAUDE.md in the draft only while it differs from the file', () => {
    const c = withClaudeMd({}, '# New\n', '# Old\n');
    expect(c.claudeMd).toBe('# New\n');
    expect(withClaudeMd(c, '# Old\n', '# Old\n')).toEqual({});
    expect(withClaudeMd({}, '', null)).toEqual({});
  });
});

describe('sentences for database-only changes', () => {
  it('describes each kind of change in a full sentence', () => {
    expect(describeFieldChange({ field: 'account', before: 'none', after: 'work' })).toBe('The account changed from none to work.');
    const rule = { id: 1, text: 'Run the tests before you commit.', enabled: true };
    expect(describeFieldChange({ field: 'rules', before: null, after: rule })).toBe('ACC added the project rule "Run the tests before you commit.".');
    expect(describeFieldChange({ field: 'rules', before: rule, after: null })).toBe('ACC removed the project rule "Run the tests before you commit.".');
    expect(describeFieldChange({ field: 'rules', before: rule, after: { ...rule, enabled: false } })).toBe(
      'ACC turned off the project rule "Run the tests before you commit.".',
    );
    expect(describeFieldChange({ field: 'permissionRules', before: null, after: { behavior: 'deny', rule: 'Bash(rm:*)' } })).toBe(
      'ACC added the deny rule "Bash(rm:*)".',
    );
    expect(
      describeFieldChange({
        field: 'provider',
        before: { kind: 'default', env: {}, model: null },
        after: { kind: 'vertex', env: { ANTHROPIC_VERTEX_PROJECT_ID: 'p1', CLOUD_ML_REGION: 'global' }, model: 'claude-opus-5-5' },
      }),
    ).toBe('The provider changed from the default provider to Vertex project p1 in global with claude-opus-5-5.');
    expect(describeFieldChange({ field: 'productionTargets', before: [], after: [{ kind: 'salesforce-org', value: 'prod' }] })).toBe(
      'The production targets changed from no targets to the Salesforce org prod.',
    );
  });

  it('says so when a save changed nothing', () => {
    expect(describeFieldChanges([])).toEqual(['Nothing changed, because the saved value was already the same.']);
  });
});
