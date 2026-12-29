// Browser tests for the Phase 3 pages (milestone M13, spec sections 6.11,
// 6.12, 6.13 item 1.2, and 6.16 items 4 to 7). The launcher injects recording
// fakes for SSH, GitHub, push, and Asana (see server.mjs), so no test reaches
// the network.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { asanaAccount, ensureAccount, clearAlerts, expectAccessible, fixtureWorkspace, homeAccount, portOf, projectId, removeAccount, setAccounts, writeFixture } from './helpers.js';

interface FakeCall {
  kind: string;
  login?: string;
  argv?: string[];
  url?: string;
}

async function fakeCalls(request: APIRequestContext): Promise<FakeCall[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: FakeCall[] }).calls;
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  // Axe counts a target that the sticky rail overlaps as too small, so the check runs from the top, as in m16.spec.ts.
  await page.evaluate(() => window.scrollTo(0, 0));
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test('Dave approves a catalog plugin and one of its skills', async ({ page }) => {
  await page.goto('/catalog');
  const plugin = page.locator('li.strip').filter({ hasText: 'Review a diff for correctness bugs.' });
  await expect(plugin.locator('.strip-kind')).toHaveText('Unreviewed');
  await plugin.getByRole('button', { name: 'Approve code-review' }).first().click();
  await expect(plugin.locator('.strip-kind')).toHaveText('Approved');
  await expect(page.getByRole('status').filter({ hasText: 'code-review is now approved.' })).toBeVisible();

  await plugin.getByRole('button', { name: 'Show 1 skill' }).click();
  const skill = plugin.locator('.catalog-child');
  await expect(skill).toContainText('Review the current diff for correctness bugs.');
  await skill.getByRole('button', { name: 'Approve code-review' }).click();
  await expect(skill.locator('.state-tag')).toHaveText('Approved');

  // The review state survives a reload, and the filter narrows the list.
  await page.reload();
  await page.getByRole('button', { name: /^Rejected/ }).click();
  await expect(page.getByText('No item matches the filter.')).toBeVisible();
  await page.getByRole('button', { name: /^Approved/ }).click();
  await expect(page.locator('li.strip').filter({ hasText: 'Review a diff for correctness bugs.' }).locator('.strip-kind')).toHaveText('Approved');
  await page.getByLabel('Kind').selectOption('mcp_server');
  await page.getByRole('button', { name: /^All/ }).click();
  await expect(page.getByTestId('catalog-list')).toContainText('context7');
  await expect(page.getByTestId('catalog-list')).not.toContainText('github-workflow');
  await page.getByRole('button', { name: 'Rescan' }).click();
  await expect(page.getByText(/The scan found 0 new items/)).toBeVisible();
});

test('Dave creates, validates, and deletes a permission bundle', async ({ page }) => {
  await page.goto('/catalog');
  const panel = page.getByTestId('bundles-panel');
  // The built-in bundle is read-only.
  const trial = panel.getByTestId('bundle-row').filter({ hasText: 'trial-safe' });
  await expect(trial).toContainText('built in, read-only');
  await expect(trial.getByRole('button', { name: /Edit|Delete/ })).toHaveCount(0);

  await panel.getByRole('button', { name: 'New bundle' }).click();
  const editor = panel.getByTestId('bundle-editor');
  await editor.getByLabel('Name').fill('docs-writer');
  await editor.getByLabel('Allow rules').fill('Read\nEdit(./docs/**)\nbash(ls)\nReed');
  await expect(editor.getByTestId('rule-check')).toHaveText('1 rule has a problem. Fix it before you save.');
  await expect(editor).toContainText('The tool name must start with a capital letter');
  await expect(editor).toContainText('Claude Code has no tool named "Reed"');
  const save = editor.getByRole('button', { name: 'Create the bundle docs-writer' });
  await expect(save).toBeDisabled();
  await expectAccessible(page, 'Catalog with the bundle editor');

  await editor.getByLabel('Allow rules').fill('Read\nEdit(./docs/**)\nBash(ls:*)');
  await editor.getByLabel('Deny rules').fill('Bash(git push:*)');
  await expect(editor.getByTestId('rule-check')).toHaveText('Every rule is well formed.');
  await save.click();
  await expect(panel.getByRole('status')).toHaveText('ACC created the bundle docs-writer.');
  const row = panel.getByTestId('bundle-row').filter({ hasText: 'docs-writer' });
  await expect(row).toContainText('3 allow, 1 deny');

  await row.getByRole('button', { name: 'Delete docs-writer' }).click();
  await row.getByRole('button', { name: 'Delete the bundle docs-writer' }).click();
  await expect(panel.getByRole('status')).toHaveText('ACC deleted the bundle docs-writer.');
  await expect(panel.getByTestId('bundle-row').filter({ hasText: 'docs-writer' })).toHaveCount(0);
});

test('The new project page previews everything and creates a GitHub project after the repo confirm', async ({ page, request }) => {
  const home = await homeAccount(request);
  await page.goto('/projects');
  await page.getByTestId('add-project').click();
  await page.getByRole('tab', { name: /^New/ }).click();
  await expect(page).toHaveURL(/\/projects\/add\?tab=new$/);
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');

  await page.getByLabel('Name', { exact: true }).fill('Reading list');
  await page.getByLabel('Description').fill('Books to read and notes on each one.');
  // The account's kind decides the remote (Phase 8 spec section 2, item 15), and only a
  // project with a Bitbucket account can use the Bitbucket login.
  await page.getByRole('combobox', { name: 'Version control account' }).selectOption(home.id);
  await expect(page.getByTestId('vc-picker')).toContainText('ACC creates a private GitHub repo under octo-home');
  await expect(page.getByRole('checkbox', { name: /Bitbucket login/ })).toBeDisabled();
  await page.getByLabel('Template').selectOption('node');
  await page.getByRole('checkbox', { name: /impeccable/ }).check();
  await page.getByRole('checkbox', { name: /read-only/ }).check();
  await expectAccessible(page, 'New project form');
  await page.getByTestId('show-preview').click();

  const preview = page.getByTestId('creation-preview');
  await expect(preview).toContainText('projects/reading-list/CLAUDE.md');
  await expect(preview.getByLabel('Contents of projects/reading-list/CLAUDE.md')).toContainText('Books to read and notes on each one.');
  await expect(preview.getByLabel('Contents of projects/reading-list/.claude/settings.json')).toContainText('"impeccable@impeccable": true');
  await expect(preview).toContainText('git init -b main');
  await expect(preview).toContainText('gh repo create octo-home/reading-list --private');
  await expect(preview).toContainText('git push -u origin main');
  await expect(preview).toContainText('containers/reading-list');
  await expect(page.getByTestId('creation-warnings')).toContainText('unreviewed');

  const create = page.getByTestId('create-project');
  await expect(create).toHaveText('Create projects/reading-list: write 3 files, commit, create the private GitHub repo octo-home/reading-list, and push once');
  await expect(create).toBeDisabled();
  const confirm = page.getByTestId('github-confirm').getByRole('textbox');
  await confirm.fill('octo-home/Reading-List');
  await expect(create).toBeDisabled();
  await confirm.fill('octo-home/reading-list');
  await expect(create).toBeEnabled();
  await bothSchemes(page, 'New project preview');
  await create.click();

  const result = page.getByTestId('creation-result');
  await expect(result).toContainText('ACC created projects/reading-list.');
  await expect(result.locator('.check')).toHaveCount(6);
  await expect(result.locator('.check--fail')).toHaveCount(0);
  const calls = await fakeCalls(request);
  const gh = calls.filter((c) => c.kind === 'github');
  expect(gh.at(-1)?.login).toBe('octo-home');
  expect(gh.at(-1)?.argv?.slice(0, 4)).toEqual(['gh', 'repo', 'create', 'octo-home/reading-list']);
  expect(calls.filter((c) => c.kind === 'push').length).toBeGreaterThan(0);
  await result.getByRole('link', { name: 'Open the project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'reading-list' })).toBeVisible();
});

test('A stale creation plan shows the new preview instead of creating', async ({ page, request, baseURL }) => {
  const home = await homeAccount(request);
  await page.goto('/projects/new');
  await page.getByLabel('Name', { exact: true }).fill('Garden journal');
  await page.getByLabel('Description').fill('Planting dates and harvest notes.');
  await page.getByRole('combobox', { name: 'Version control account' }).selectOption(home.id);
  await page.getByTestId('show-preview').click();
  const create = page.getByTestId('create-project');
  await expect(create).toHaveText(/^Create projects\/garden-journal: write 3 files, commit, create the private GitHub repo octo-home\/garden-journal/);
  await page.getByTestId('github-confirm').getByRole('textbox').fill('octo-home/garden-journal');

  // Someone makes the folder after Dave saw the preview.
  writeFixture(portOf(baseURL), '_agent-command-center/projects/garden-journal', { 'notes.md': 'made by hand\n' });
  await create.click();
  await expect(page.getByTestId('stale-plan')).toBeVisible();
  await expect(page.getByTestId('creation-problems')).toContainText('The folder projects/garden-journal already exists.');
  await expect(create).toBeDisabled();
  expect(existsSync(path.join(fixtureWorkspace(portOf(baseURL)), '_agent-command-center/projects/garden-journal/CLAUDE.md'))).toBe(false);
});

test('A project settings file change goes through preview and apply, and a stale plan shows the new diff', async ({ page, request, baseURL }) => {
  const pid = await projectId(request, 'acme-link-shortener');
  await page.goto(`/projects/${pid}`);
  await page.getByRole('link', { name: 'Project settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings for acme-link-shortener' })).toBeVisible();

  await page.getByLabel('Permission rule for the settings file').fill('Bash(npm test:*)');
  await page.getByLabel('Permission rule for the settings file').press('Enter');
  await expect(page.getByText('The change adds the allow rule')).toBeVisible();
  await page.getByTestId('preview-change').click();
  const prev = page.getByTestId('settings-preview');
  await expect(prev).toContainText('ACC adds the allow rule Bash(npm test:*).');
  await expect(prev.locator('.dl--add').filter({ hasText: '"Bash(npm test:*)"' })).toBeVisible();
  const apply = page.getByTestId('apply-change');
  await expect(apply).toHaveText('Apply: write .claude/settings.json');
  await bothSchemes(page, 'Project settings with a preview');
  await apply.click();
  await expect(page.getByTestId('applied-note')).toHaveText('ACC wrote .claude/settings.json.');
  const file = path.join(fixtureWorkspace(portOf(baseURL)), 'acme-link-shortener/.claude/settings.json');
  expect(readFileSync(file, 'utf8')).toContain('Bash(npm test:*)');
  await expect(page.getByRole('checkbox', { name: 'Remove Bash(npm test:*)' })).toBeVisible();

  // A second change goes stale when the file changes after the preview.
  await page.getByLabel('Permission rule for the settings file').fill('Bash(npm run lint:*)');
  await page.getByLabel('Permission rule for the settings file').press('Enter');
  await page.getByTestId('preview-change').click();
  await expect(page.getByTestId('apply-change')).toBeVisible();
  writeFixture(portOf(baseURL), 'acme-link-shortener', { '.claude/settings.json': '{\n  "permissions": { "allow": ["Read"] }\n}\n' });
  await page.getByTestId('apply-change').click();
  await expect(page.getByTestId('stale-plan')).toBeVisible();
  await expect(page.getByTestId('settings-preview').locator('.dl--add').filter({ hasText: 'npm run lint' })).toBeVisible();
  expect(readFileSync(file, 'utf8')).not.toContain('npm run lint');
  await page.getByTestId('apply-change').click();
  await expect(page.getByTestId('applied-note')).toHaveText('ACC wrote .claude/settings.json.');
  const written = readFileSync(file, 'utf8');
  expect(written).toContain('npm run lint');
  expect(written).toContain('"Read"');
});

test('Dave adds an ACC project rule and copies it for CLAUDE.md', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/projects/${pid}/settings`);
  const rules = page.getByTestId('rules-section');
  await expect(rules).toContainText("Sessions that you start in VS Code don't see them");
  await rules.getByLabel('New rule').fill('Run npm test before you commit.');
  await rules.getByRole('button', { name: 'Add the rule' }).click();
  await expect(rules.getByTestId('saved-note')).toHaveText('ACC added the project rule "Run npm test before you commit.".');
  const row = rules.getByTestId('project-rule').filter({ hasText: 'Run npm test before you commit.' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Copy the rule' }).click();
  await expect(row.getByRole('button', { name: 'Copy the rule' })).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Run npm test before you commit.');
  await row.getByRole('checkbox').click();
  await expect(rules.getByTestId('saved-note')).toHaveText('ACC turned off the project rule "Run npm test before you commit.".');

  await expect(page.getByTestId('agents-section')).toContainText('No project agents or skills yet.');
  // Database-only edits save at once and say what changed.
  await page.getByTestId('targets-section').getByRole('button', { name: 'Add a target' }).click();
  await page.getByLabel('Name of target 1').fill('prod');
  await page.getByRole('button', { name: 'Save the targets' }).click();
  await expect(page.getByTestId('targets-section').getByTestId('saved-note')).toHaveText(
    'The production targets changed from no targets to the Salesforce org prod.',
  );
});

test('The Asana picker fills the start form and the first message', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await setAccounts(request, pid, { asanaAccountId: (await asanaAccount(request)).id });
  await page.goto(`/projects/${pid}`);
  await page.getByRole('button', { name: 'Pick an Asana task' }).click();
  const picker = page.getByTestId('asana-picker');
  await expect(picker).toContainText('Your open Asana tasks in Example University.');
  await expect(picker.getByRole('button')).toHaveCount(3);
  await bothSchemes(page, 'Project page with the Asana picker');
  await picker.getByRole('button', { name: /Add grade filters to the climbing log/ }).click();

  await expect(page.getByLabel('Name')).toHaveValue('Add grade filters to the climbing log');
  await expect(page.getByLabel('Description')).toHaveValue('The gym asked for a V-grade filter on the route list.\nKeep the current sort.');
  await expect(page.getByTestId('asana-picked')).toBeVisible();
  const preview = page.getByTestId('task-preview');
  await expect(preview).toContainText('ACC copies the title and notes of the Asana task "Add grade filters to the climbing log"');
  const seed = page.getByTestId('first-message-seed');
  await seed.getByText('The first message to the agent').click();
  await expect(seed.locator('pre')).toContainText('Asana task: https://app.asana.com/0/0/5001');
  await page.getByTestId('start-task').click();
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  await expect(page.getByLabel('Message to the lead agent')).toHaveValue(/Asana task: https:\/\/app\.asana\.com\/0\/0\/5001/);
  const calls = await fakeCalls(request);
  expect(calls.filter((c) => c.kind === 'asana').every((c) => c.url?.startsWith('https://app.asana.com/api/1.0/'))).toBe(true);
});

test('A project without an Asana account explains why the Asana picker is empty', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  await setAccounts(request, pid, { asanaAccountId: null });
  await page.goto(`/projects/${pid}`);
  await page.getByRole('button', { name: 'Pick an Asana task' }).click();
  await expect(page.getByTestId('asana-error')).toContainText('This project has no Asana account');
  await expect(page.getByTestId('asana-error').getByRole('link', { name: 'Pick one in the project settings' })).toBeVisible();
});

test('Dave adds a NAS account with its key, and a failed check lists the setup steps', async ({ page, request }) => {
  await removeAccount(request, 'Attic NAS');
  await page.goto('/settings#accounts');
  const nas = page.getByTestId('accounts-nas');
  await nas.getByRole('button', { name: /^Add a/ }).click();
  const form = nas.getByTestId('account-form-nas');
  await form.getByLabel('Host').fill('nas.example.invalid');
  await form.getByLabel('SSH user').fill('builder');
  await form.getByLabel('Base path').fill('/volume1/git');
  await form.getByLabel('Commit name').fill('Test Person');
  await form.getByLabel('Commit email').fill('builder@example.invalid');
  await form.getByLabel('Label').fill('Attic NAS');
  await form.getByRole('button', { name: 'Add the NAS account' }).click();
  const mine = nas.getByRole('listitem', { name: 'Attic NAS', exact: true });
  await mine.getByRole('button', { name: 'Generate the key' }).click();
  await expect(mine.getByLabel('Public key', { exact: true })).toContainText('ssh-ed25519 ');
  await mine.getByRole('button', { name: 'Read the host key' }).click();
  await mine.getByRole('button', { name: 'Trust this key' }).click();
  await expect(mine).toContainText('ACC now trusts the NAS host key');
  await mine.getByRole('button', { name: 'Check now' }).click();
  await expect(mine.locator('.tag')).toHaveText('check failed');
  await expect(mine).toContainText('Open DSM on the Synology');
  await bothSchemes(page, 'Settings with a failed NAS check');
  await removeAccount(request, 'Attic NAS');
});

test('A NAS whose host key changed works again after Dave forgets the old key and trusts the new one', async ({ page, request }) => {
  await removeAccount(request, 'Attic NAS');
  const fakes = (data: object) => request.post('/__e2e/fakes', { data });
  await fakes({ sshTest: 'ok', hostKey: 'first' });
  const { id } = await ensureAccount(request, {
    kind: 'nas', label: 'Attic NAS', host: 'nas.example.invalid', user: 'builder', port: 22, basePath: '/volume1/git',
    commitName: 'Test Person', commitEmail: 'builder@example.invalid',
  });
  await request.post(`/api/accounts/${id}/nas-key`, { data: {} });
  const { scanned } = (await (await request.get(`/api/accounts/${id}/host-key`)).json()) as { scanned: { fingerprint: string } };
  expect((await request.post(`/api/accounts/${id}/host-key`, { data: { fingerprint: scanned.fingerprint } })).ok()).toBeTruthy();
  await request.post(`/api/accounts/${id}/check`);

  await page.goto('/settings#accounts');
  const mine = page.getByTestId('accounts-nas').getByRole('listitem', { name: 'Attic NAS', exact: true });
  await expect(mine.locator('.tag')).toHaveText('check passed');
  await fakes({ hostKey: 'changed' });
  await mine.getByText('SSH key and host key').click();
  const read = mine.getByRole('button', { name: 'Read the host key' });
  await read.click();
  await expect(mine).toContainText('The NAS host key changed.');
  await mine.getByRole('button', { name: 'Forget the trusted key' }).click();
  await expect(mine).toContainText('can\u2019t sign in to this NAS until you trust a host key again');
  await bothSchemes(page, 'The question before ACC forgets a host key');
  await mine.getByRole('button', { name: 'Forget the key' }).click();
  await expect(mine).toContainText('ACC forgot the host key.');
  // A check can't pass without a trusted key, so the button waits too.
  await expect(mine.locator('.tag')).toHaveText('needs a trusted host key');
  await expect(mine.getByRole('button', { name: 'Check now' })).toHaveCount(0);
  await expect(read).toBeFocused();

  await page.keyboard.press('Enter');
  await mine.getByRole('button', { name: 'Trust this key' }).click();
  await expect(mine).toContainText('ACC now trusts the NAS host key');
  await mine.getByRole('button', { name: 'Check now' }).click();
  await expect(mine.locator('.tag')).toHaveText('check passed');
  await fakes({ sshTest: 'fail', hostKey: 'first' });
  await removeAccount(request, 'Attic NAS');
});

test('Dave adds Asana accounts, picks a workspace, and the token never comes back', async ({ page, request }) => {
  await removeAccount(request, 'Home tasks');
  await removeAccount(request, 'Sandbox tasks');
  await page.goto('/settings#accounts');
  const asana = page.getByTestId('accounts-asana');
  const add = async (label: string, token: string) => {
    await asana.getByRole('button', { name: /^Add an/ }).click();
    const form = asana.getByTestId('account-form-asana');
    await form.getByLabel('Personal access token').fill(token);
    await form.getByLabel('Label').fill(label);
    await form.getByRole('button', { name: 'Add the Asana account' }).click();
    return asana.getByRole('listitem', { name: label, exact: true });
  };
  // A token that sees one workspace uses it at once.
  const home = await add('Home tasks', 'asana-test-personal-token');
  await expect(home.locator('.tag')).toHaveText('check passed');
  // A token that sees more asks for one.
  const sandbox = await add('Sandbox tasks', 'asana-test-work-token');
  await sandbox.getByLabel('Asana workspace').selectOption({ label: 'Example TSS sandbox' });
  await expect(sandbox.locator('.tag')).toHaveText('check passed');
  await expect(sandbox).toContainText('1002');
  expect(await (await request.get('/api/accounts')).text()).not.toMatch(/asana-test-(personal|work)-token/);
  await expect(page.locator('body')).not.toContainText('asana-test-work-token');
  await removeAccount(request, 'Home tasks');
  await removeAccount(request, 'Sandbox tasks');
});

test('The catalog, new project, and project settings pages pass axe in light and dark mode', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  for (const url of ['/catalog', '/projects/new', `/projects/${pid}/settings`, '/settings']) {
    await page.goto(url);
    await expect(page.locator('main h1').first()).toBeVisible();
    await page.waitForTimeout(300);
    await bothSchemes(page, url);
  }
  await page.goto('/catalog');
  await page.locator('li.strip').filter({ hasText: 'Issue, pull request' }).getByRole('button', { name: /^Show/ }).click();
  await bothSchemes(page, 'Catalog with a plugin open');
});
