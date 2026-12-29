// Browser tests for milestone M19: projects are added, never scanned. Dave
// adds a project by its folder or by its git origin, removes one, picks
// a Bitbucket account for a new project, and checks a Bitbucket account.
// The launcher gives the project volumes a fake Docker CLI that clones from a
// local bare repo, and it gives Bitbucket a recording fake (see server.mjs,
// rule 11). No test reaches the network or starts a container.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { bitbucketAccount, clearAlerts, expectAccessible, fixtureWorkspace, homeAccount, portOf, projects } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

interface VolumeState {
  volumes: { name: string; labels: Record<string, string>; files: string[] | null }[];
  calls: { args: string[]; stdinHasToken: boolean; argsHaveToken: boolean }[];
}

async function volumeState(request: APIRequestContext): Promise<VolumeState> {
  return (await (await request.get('/__e2e/project-volumes')).json()) as VolumeState;
}

async function fakeCalls(request: APIRequestContext): Promise<{ kind: string; method?: string; path?: string; body?: unknown; remoteKind?: string }[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: { kind: string }[] }).calls;
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => window.scrollTo(0, 0));
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Saves the page or one section in light and dark mode for design review. */
async function shoot(page: Page, target: Locator | null, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  const unstick = await page.addStyleTag({ content: '.rail { position: static !important; }' });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(200);
    if (target) await target.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
    else await page.screenshot({ path: `${SCREENS}/${name}-${scheme}.png`, fullPage: true });
  }
  await unstick.evaluate((el) => (el as Element).remove());
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

async function expectNoSideScroll(page: Page, label: string): Promise<void> {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `${label} scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
}

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test('Projects offers only Add project, which explains its three ways, and never offers a rescan', async ({ page }) => {
  await page.goto('/projects');
  const panel = page.locator('.projects-panel');
  await expect(panel.getByRole('link', { name: 'Add project' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'New project' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Re-index|Rescan/ })).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText(/scan|discover/i);
  // The un-added fixture folder never shows up on its own.
  await expect(page.getByTestId('project-row').filter({ hasText: 'garden-planner' })).toHaveCount(0);
  await panel.getByRole('link', { name: 'Add project' }).click();
  await expect(page).toHaveURL(/\/projects\/add$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Add project' })).toBeVisible();
  await expect(page.getByRole('tab', { name: /^Local.*already have the folder/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: /^Repo.*clones its own copy/ })).toBeVisible();
  await page.getByRole('tab', { name: /^New.*Nothing exists yet/ }).click();
  await expect(page).toHaveURL(/tab=new$/);
  await expect(page.getByRole('form', { name: 'New project form' })).toBeVisible();
  await expectAccessible(page, 'The New tab');
  // The old address opens the same tab.
  await page.goto('/projects/new');
  await expect(page.getByRole('tab', { name: /^New/ })).toHaveAttribute('aria-selected', 'true');
});

test('The Add project tabs work from the keyboard', async ({ page }) => {
  await page.goto('/projects/add');
  const folder = page.getByRole('tab', { name: /^Local/ });
  const origin = page.getByRole('tab', { name: /^Repo/ });
  await expect(folder).toHaveAttribute('aria-selected', 'true');
  await folder.focus();
  await page.keyboard.press('ArrowRight');
  await expect(origin).toBeFocused();
  await expect(origin).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toContainText('Clone a git origin');
  await expect(page).toHaveURL(/\?tab=origin$/);
  await page.keyboard.press('ArrowLeft');
  await expect(folder).toBeFocused();
  await expect(page.getByRole('tabpanel')).toContainText('Add a folder');
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: /^New/ })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(folder).toBeFocused();
  // Tab moves from the selected tab into the panel, not to the other tab.
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Folder path')).toBeFocused();
});

test('Dave adds a folder after its preview, a stale plan shows the new preview, and ACC writes nothing in the folder', async ({ page, request, baseURL }) => {
  const home = await homeAccount(request);
  const folderPath = path.join(fixtureWorkspace(portOf(baseURL)), 'garden-planner');
  const before = readdirSync(folderPath).sort();
  const statusBefore = gitIn(folderPath, 'status', '--porcelain');

  await page.goto('/projects/add');
  // A path that leaves the workspace is refused in the preview.
  await page.getByLabel('Folder path').fill('../outside');
  await page.getByTestId('folder-preview').click();
  await expect(page.getByTestId('add-problems')).toContainText('..');
  await expect(page.getByTestId('folder-confirm')).toBeDisabled();

  await page.getByLabel('Folder path').fill('garden-planner');
  await page.getByTestId('folder-preview').click();
  const facts = page.getByTestId('folder-facts');
  const summary = page.getByTestId('folder-summary');
  const details = page.getByTestId('folder-details');
  // The summary shows by default, with the full preview one click away.
  await expect(summary).toContainText('garden-planner');
  await expect(summary).toContainText('ACC writes nothing in the folder');
  await expect(details.locator('summary')).toHaveText('Show details');
  expect(await details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(facts).toBeHidden();
  await expect(facts).toContainText('garden-planner');
  await expect(facts).toContainText('https://github.com/octo-home/garden-planner.git');
  await expect(facts).toContainText('The folder has its own dev container.');
  // The remote's owner is the login of an account, so ACC suggests and picks it.
  await expect(page.getByTestId('suggested-account')).toContainText(home.displayName);
  await expect(page.getByRole('combobox', { name: 'Version control account' })).toHaveValue(home.id);
  const confirm = page.getByTestId('folder-confirm');
  await expect(confirm).toHaveText("Add garden-planner: create ACC's record only");
  // Confirming works without opening the details.
  await expect(confirm).toBeEnabled();
  await bothSchemes(page, 'The Add project folder preview');
  await shoot(page, null, 'm19-add-folder');
  await shoot(page, null, 'add-project-summary-folder');

  // A keyboard user can open the details, which reveals the full preview.
  await details.locator('summary').focus();
  await page.keyboard.press('Enter');
  expect(await details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  await expect(facts).toBeVisible();
  await bothSchemes(page, 'The Add project folder preview with details open');
  await shoot(page, null, 'add-project-details-open');
  // The keyboard can close it again.
  await page.keyboard.press('Enter');
  expect(await details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

  // Someone changes the remote after Dave saw the preview.
  gitIn(folderPath, 'remote', 'set-url', 'origin', 'https://github.com/octo-home/garden-planner-2.git');
  await confirm.click();
  await expect(page.getByTestId('stale-plan')).toBeVisible();
  await expect(facts).toContainText('garden-planner-2.git');
  expect((await projects(request)).some((p) => p.relPath === 'garden-planner')).toBe(false);

  await confirm.click();
  const result = page.getByTestId('add-result');
  await expect(result).toContainText('ACC added garden-planner.');
  await result.getByRole('link', { name: 'Open the project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'garden-planner' })).toBeVisible();
  await expect(page.getByTestId('project-place')).toContainText('garden-planner');

  // Adding wrote nothing in the folder.
  expect(readdirSync(folderPath).sort()).toEqual(before);
  expect(gitIn(folderPath, 'status', '--porcelain')).toBe(statusBefore);
  expect(existsSync(path.join(folderPath, '.claude'))).toBe(false);

  // Removing keeps the folder.
  const remove = page.getByTestId('remove-project');
  await remove.getByTestId('remove-preview').click();
  await expect(remove).toContainText('ACC deletes no file');
  await remove.getByTestId('remove-confirm').click();
  await expect(page).toHaveURL(/\/projects$/);
  expect((await projects(request)).some((p) => p.relPath === 'garden-planner')).toBe(false);
  expect(readdirSync(folderPath).sort()).toEqual(before);
});

test('The origin tab offers only accounts of the remote\u2019s kind and refuses unsafe URLs', async ({ page, request }) => {
  const home = await homeAccount(request);
  const team = await bitbucketAccount(request);
  await page.goto('/projects/add?tab=origin');
  const url = page.getByLabel('Clone URL');
  const picker = page.getByRole('combobox', { name: 'Version control account' });
  await url.fill('https://github.com/octo-home/seed-notes.git');
  await expect(picker.locator(`option[value="${home.id}"]`)).toHaveCount(1);
  await expect(picker.locator(`option[value="${team.id}"]`)).toHaveCount(0);
  await url.fill('https://bitbucket.org/example-team/seed-notes.git');
  await expect(picker.locator(`option[value="${home.id}"]`)).toHaveCount(0);
  await expect(picker.locator(`option[value="${team.id}"]`)).toHaveCount(1);

  await url.fill('ext::sh -c touch% /tmp/pwned');
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('add-problems')).toBeVisible();
  await expect(page.getByTestId('clone-confirm')).toBeDisabled();
});

test('Dave picks an account first, then one of its repos or a pasted SSH address', async ({ page, request }) => {
  const home = await homeAccount(request);
  await page.goto('/projects/add?tab=origin');
  const picker = page.getByRole('combobox', { name: 'Version control account' });
  const url = page.getByLabel('Clone URL');
  const list = page.getByLabel('Repos in this account');
  // Without an account, Dave can only paste a URL.
  await expect(url).toBeVisible();
  await expect(page.getByTestId('repo-picker')).toHaveCount(0);

  await picker.selectOption(home.id);
  await expect(url).toHaveCount(0);
  await expect(list.locator('option')).toHaveText(['octo-home/seed-notes', 'octo-home/garden-planner (public)', 'octo-home/secret-plans']);
  await expect(page.getByTestId('clone-preview')).toBeDisabled();
  await page.getByLabel('Filter repos').fill('NOTES');
  await expect(list.locator('option')).toHaveText(['octo-home/seed-notes']);
  await expect(page.getByTestId('repo-picker')).toContainText('1 of 3 repos match.');
  await list.selectOption({ label: 'octo-home/seed-notes' });
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('clone-summary')).toContainText('https://github.com/octo-home/seed-notes.git');
  await expect(page.getByTestId('clone-confirm')).toBeEnabled();
  await bothSchemes(page, 'The origin tab with a repo list');
  await shoot(page, null, 'add-project-repo-list');

  // Another repo drops the old preview. A repo out of reach stops at the preview.
  await page.getByLabel('Filter repos').fill('');
  await list.selectOption({ label: 'octo-home/secret-plans' });
  await expect(page.getByTestId('clone-preview-panel')).toHaveCount(0);
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('add-problems')).toContainText("can't read octo-home/secret-plans on GitHub");
  await expect(page.getByTestId('clone-confirm')).toBeDisabled();

  // The picked account stays when Dave pastes a URL instead.
  await page.getByLabel('Paste a URL').check();
  await url.fill('git@github.com:octo-club/seed-notes.git');
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('clone-summary')).toContainText('ACC turned your SSH address into https');
  await expect(picker).toHaveValue(home.id);

  // None leaves only the URL.
  await picker.selectOption('');
  await expect(url).toHaveValue('git@github.com:octo-club/seed-notes.git');
  await expect(page.getByLabel('Paste a URL')).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await url.fill('');
  await picker.selectOption(home.id);
  await expect(list).toBeVisible();
  await expectNoSideScroll(page, 'The origin tab with a repo list');
});

test('Dave clones a git origin into its own ACC volume and removes it with a typed confirmation', async ({ page, request }) => {
  await page.goto('/projects/add?tab=origin');
  const home = await homeAccount(request);
  await page.getByLabel('Clone URL').fill('https://github.com/octo-home/seed-notes.git');
  await page.getByRole('combobox', { name: 'Version control account' }).selectOption(home.id);
  await page.getByTestId('clone-preview').click();
  const facts = page.getByTestId('clone-facts');
  const cloneSummary = page.getByTestId('clone-summary');
  const cloneDetails = page.getByTestId('clone-details');
  // The summary shows by default. The full preview stays one click away.
  await expect(cloneSummary).toContainText('acc-dev-project-seed-notes');
  await expect(cloneSummary).toContainText('ACC writes nothing on your host');
  expect(await cloneDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(facts).toBeHidden();
  await expect(facts).toContainText('Stored in ACC volume acc-dev-project-seed-notes');
  await expect(facts).toContainText('acc-dev-seed-notes');
  await expect(facts).toContainText('octo-home');
  await expect(page.getByTestId('clone-command')).toContainText('clone --no-recurse-submodules -- https://github.com/octo-home/seed-notes.git /project');
  const confirm = page.getByTestId('clone-confirm');
  await expect(confirm).toHaveText('Clone into the volume acc-dev-project-seed-notes');
  // Confirming works without opening the details.
  await expect(confirm).toBeEnabled();
  await bothSchemes(page, 'The Add project origin preview');
  await shoot(page, null, 'm19-add-origin');
  await shoot(page, null, 'add-project-summary-origin');

  // A mouse click opens the details too.
  await cloneDetails.locator('summary').click();
  expect(await cloneDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  await expect(page.getByTestId('clone-command')).toBeVisible();
  await bothSchemes(page, 'The Add project origin preview with details open');
  // Close it again, so the clone below confirms with the details closed.
  await cloneDetails.locator('summary').click();
  expect(await cloneDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

  await confirm.click();
  const result = page.getByTestId('clone-result');
  await expect(result).toContainText('ACC added seed-notes.');
  await expect(result).toContainText('Dev Containers: Attach to Running Container');

  // The token reached the clone container on stdin and in no argument.
  const state = await volumeState(request);
  const vol = state.volumes.find((v) => v.name === 'acc-dev-project-seed-notes');
  expect(vol?.labels['acc.kind']).toBe('project-volume');
  expect(vol?.files).toContain('CLAUDE.md');
  const clone = state.calls.find((c) => c.args.includes('acc.kind=project-clone'));
  expect(clone?.stdinHasToken).toBe(true);
  expect(state.calls.every((c) => !c.argsHaveToken)).toBe(true);
  // No clone touched the workspace mount.
  expect(state.calls.some((c) => c.args.some((a) => a.includes('/workspace/')))).toBe(false);

  await result.getByRole('link', { name: 'Open the project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'seed-notes' })).toBeVisible();
  await expect(page.getByTestId('project-place')).toHaveText(/Stored in ACC volume acc-dev-project-seed-notes/);
  await expect(page.getByTestId('volume-open-hint')).toContainText('Attach to Running Container');

  // Projects groups the project under ACC volumes, by its name.
  await page.goto('/projects');
  const group = page.locator('.proj-group').filter({ has: page.getByRole('heading', { name: /ACC volumes/ }) });
  await expect(group.getByTestId('project-row')).toHaveCount(1);
  await expect(group.getByRole('link', { name: 'seed-notes' })).toBeVisible();
  await group.getByRole('link', { name: 'seed-notes' }).click();

  // Deleting the volume needs the box, the preview, and the exact name.
  const remove = page.getByTestId('remove-project');
  await remove.getByTestId('remove-delete-volume').check();
  await remove.getByTestId('remove-preview').click();
  await expect(remove).toContainText('lost unless it was pushed');
  const go = remove.getByTestId('remove-confirm');
  await expect(go).toHaveText('Remove seed-notes and delete the volume acc-dev-project-seed-notes');
  await expect(go).toBeDisabled();
  const typed = remove.getByTestId('remove-volume-confirm').getByRole('textbox');
  await typed.fill('acc-dev-project-seed');
  await expect(go).toBeDisabled();
  await typed.fill('acc-dev-project-seed-notes');
  await expect(go).toBeEnabled();
  await bothSchemes(page, 'The remove project panel');
  await shoot(page, remove, 'm19-remove-volume');
  await go.click();
  await expect(page).toHaveURL(/\/projects$/);
  expect((await volumeState(request)).volumes.some((v) => v.name === 'acc-dev-project-seed-notes')).toBe(false);
  expect((await projects(request)).some((p) => p.name === 'seed-notes')).toBe(false);
});

test('The Add project page fits a 390px screen, with the details closed and open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/projects/add');
  await page.getByLabel('Folder path').fill('climbing-log');
  await page.getByTestId('folder-preview').click();
  await expect(page.getByTestId('folder-preview-panel')).toBeVisible();
  await expectNoSideScroll(page, 'The folder tab, summary only');
  await expectAccessible(page, 'The Add project folder tab at 390px, summary only');
  await page.getByTestId('folder-details').locator('summary').click();
  await expectNoSideScroll(page, 'The folder tab, details open');
  await expectAccessible(page, 'The Add project folder tab at 390px, details open');

  await page.getByRole('tab', { name: /^Repo/ }).click();
  await page.getByLabel('Clone URL').fill('https://github.com/octo-home/seed-notes.git');
  await page.getByTestId('clone-preview').click();
  await expectNoSideScroll(page, 'The origin tab, summary only');
  await page.getByTestId('clone-details').locator('summary').click();
  await expect(page.getByTestId('clone-command')).toBeVisible();
  await expectNoSideScroll(page, 'The origin tab, details open');
  await expectAccessible(page, 'The Add project page at 390px');
});

test('Dave adds a Bitbucket account, the token never comes back, and the check passes', async ({ page, request }) => {
  const team = await bitbucketAccount(request);
  await page.goto('/settings#accounts');
  const mine = page.getByTestId('accounts-bitbucket').getByRole('listitem', { name: team.displayName, exact: true });
  await mine.getByRole('button', { name: 'Check now' }).click();
  await expect(mine.locator('.tag')).toHaveText('check passed');
  await mine.getByRole('button', { name: /^Edit/ }).click();
  await expect(mine.getByLabel('API token')).toHaveValue('');
  expect(await (await request.get('/api/accounts')).text()).not.toContain('bb-e2e-good-token');
  await bothSchemes(page, 'The Bitbucket account form');
  await shoot(page, mine, 'm19-bitbucket-account');
  const bb = (await fakeCalls(request)).filter((c) => c.kind === 'bitbucket');
  expect(bb.map((c) => c.path)).toEqual(expect.arrayContaining(['/2.0/user', '/2.0/workspaces/example-team']));
});

test('New project creates a Bitbucket repo with the picked account after the typed confirm', async ({ page, request }) => {
  const team = await bitbucketAccount(request);
  await page.goto('/projects/new');
  await page.getByLabel('Name', { exact: true }).fill('Shift roster');
  await page.getByLabel('Description').fill('Who covers the help desk each week.');
  // The Bitbucket account decides the remote (Phase 8 spec section 2, item 15).
  await page.getByRole('combobox', { name: 'Version control account' }).selectOption(team.id);
  await expect(page.getByTestId('vc-picker')).toContainText('ACC creates a private Bitbucket repo in the workspace example-team');
  await expect(page.getByRole('checkbox', { name: /Bitbucket login/ })).toBeEnabled();
  await shoot(page, page.getByTestId('vc-picker'), 'm19-bitbucket-option');
  await page.getByTestId('show-preview').click();

  const preview = page.getByTestId('creation-preview');
  await expect(preview).toContainText('Bitbucket, the repo example-team/shift-roster');
  await expect(preview).toContainText('https://api.bitbucket.org/2.0/repositories/example-team/shift-roster');
  const create = page.getByTestId('create-project');
  await expect(create).toHaveText(/create the private Bitbucket repo example-team\/shift-roster, and push once$/);
  await expect(create).toBeDisabled();
  const confirm = page.getByTestId('bitbucket-confirm').getByRole('textbox');
  await confirm.fill('example-team/Shift-Roster');
  await expect(create).toBeDisabled();
  await confirm.fill('example-team/shift-roster');
  await expect(create).toBeEnabled();
  await bothSchemes(page, 'The Bitbucket creation preview');
  await create.click();

  const result = page.getByTestId('creation-result');
  await expect(result).toContainText('ACC created projects/shift-roster.');
  await expect(result.locator('.check--fail')).toHaveCount(0);
  const calls = await fakeCalls(request);
  const post = calls.filter((c) => c.kind === 'bitbucket' && c.method === 'POST').at(-1);
  expect(post?.path).toBe('/2.0/repositories/example-team/shift-roster');
  expect(post?.body).toMatchObject({ scm: 'git', is_private: true });
  expect(calls.filter((c) => c.kind === 'push').at(-1)?.remoteKind).toBe('bitbucket');
});
