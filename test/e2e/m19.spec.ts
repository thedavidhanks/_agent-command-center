// Browser tests for milestone M19: projects are added, never scanned. Dave
// adds a project by its folder or by its git origin, removes one, picks
// Bitbucket for a new work project, and saves the Bitbucket settings.
// The launcher gives the project volumes a fake Docker CLI that clones from a
// local bare repo, and it gives Bitbucket a recording fake (see server.mjs,
// rule 11). No test reaches the network or starts a container.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { clearAlerts, expectAccessible, fixtureWorkspace, portOf, projects } from './helpers.js';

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

test('Home offers Add project and New project and never offers a rescan', async ({ page }) => {
  await page.goto('/');
  const panel = page.locator('.projects-panel');
  await expect(panel.getByRole('link', { name: 'Add project' })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'New project' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Re-index|Rescan/ })).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText(/scan|discover/i);
  // The un-added fixture folder never shows up on its own.
  await expect(page.getByTestId('project-row').filter({ hasText: 'garden-planner' })).toHaveCount(0);
  await panel.getByRole('link', { name: 'Add project' }).click();
  await expect(page).toHaveURL(/\/projects\/add$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Add project' })).toBeVisible();
});

test('The Add project tabs work from the keyboard', async ({ page }) => {
  await page.goto('/projects/add');
  const folder = page.getByRole('tab', { name: 'Folder' });
  const origin = page.getByRole('tab', { name: 'Git origin' });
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
  await expect(origin).toBeFocused();
  await page.keyboard.press('Home');
  await expect(folder).toBeFocused();
  // Tab moves from the selected tab into the panel, not to the other tab.
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Folder path')).toBeFocused();
});

test('Dave adds a folder after its preview, a stale plan shows the new preview, and ACC writes nothing in the folder', async ({ page, request, baseURL }) => {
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
  // The remote's owner is the personal login, so ACC suggests that account.
  await page.getByTestId('suggested-account').getByRole('button', { name: 'Use the personal account' }).click();
  await expect(page.getByRole('radio', { name: 'Personal' })).toBeChecked();
  await expect(page.getByTestId('suggested-account')).toHaveCount(0);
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
  await expect(page).toHaveURL(/\/$/);
  expect((await projects(request)).some((p) => p.relPath === 'garden-planner')).toBe(false);
  expect(readdirSync(folderPath).sort()).toEqual(before);
});

test('The origin preview refuses the wrong account and unsafe URLs', async ({ page }) => {
  await page.goto('/projects/add?tab=origin');
  const url = page.getByLabel('Clone URL');
  await url.fill('https://github.com/octo-home/seed-notes.git');
  await page.getByRole('radio', { name: 'Work' }).check();
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('add-problems')).toContainText('personal');
  await expect(page.getByTestId('clone-confirm')).toBeDisabled();

  await url.fill('https://bitbucket.org/example-team/seed-notes.git');
  await page.getByRole('radio', { name: 'Personal' }).check();
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('add-problems')).toContainText('Bitbucket');
  await expect(page.getByTestId('clone-confirm')).toBeDisabled();

  await url.fill('ext::sh -c touch% /tmp/pwned');
  await page.getByTestId('clone-preview').click();
  await expect(page.getByTestId('add-problems')).toBeVisible();
  await expect(page.getByTestId('clone-confirm')).toBeDisabled();
});

test('Dave clones a git origin into its own ACC volume and removes it with a typed confirmation', async ({ page, request }) => {
  await page.goto('/projects/add?tab=origin');
  await page.getByLabel('Clone URL').fill('https://github.com/octo-home/seed-notes.git');
  await page.getByRole('radio', { name: 'Personal' }).check();
  await page.getByTestId('clone-preview').click();
  const facts = page.getByTestId('clone-facts');
  const cloneSummary = page.getByTestId('clone-summary');
  const cloneDetails = page.getByTestId('clone-details');
  // The summary shows by default, and the full preview stays one click away.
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

  // Home groups the project under ACC volumes, by its name.
  await page.goto('/');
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
  await expect(page).toHaveURL(/\/$/);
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

  await page.getByRole('tab', { name: 'Git origin' }).click();
  await page.getByLabel('Clone URL').fill('https://github.com/octo-home/seed-notes.git');
  await page.getByTestId('clone-preview').click();
  await expectNoSideScroll(page, 'The origin tab, summary only');
  await page.getByTestId('clone-details').locator('summary').click();
  await expect(page.getByTestId('clone-command')).toBeVisible();
  await expectNoSideScroll(page, 'The origin tab, details open');
  await expectAccessible(page, 'The Add project page at 390px');
});

test('Dave saves the Bitbucket settings, the token never comes back, and the test passes', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('bitbucket-section');
  await expect(section.getByRole('heading', { name: 'Bitbucket' })).toBeVisible();
  await expect(section).toContainText('no token');
  await section.getByLabel('API token').fill('bb-e2e-good-token');
  await section.getByLabel('Atlassian account email').fill('builder@example.invalid');
  await section.getByLabel('Workspace').fill('example-team');
  await section.getByTestId('bitbucket-save').click();
  await expect(section).toContainText('ACC saved the Bitbucket settings.');
  await expect(section.getByLabel('API token')).toHaveValue('');
  await expect(section).toContainText('token saved');
  const raw = await (await request.get('/api/settings/bitbucket')).text();
  expect(raw).not.toContain('bb-e2e-good-token');

  await section.getByTestId('bitbucket-test').click();
  await expect(section).toContainText('The token works for Test Builder');
  await bothSchemes(page, 'The Bitbucket settings');
  await shoot(page, section, 'm19-bitbucket-settings');
  const bb = (await fakeCalls(request)).filter((c) => c.kind === 'bitbucket');
  expect(bb.map((c) => c.path)).toEqual(expect.arrayContaining(['/2.0/user', '/2.0/workspaces/example-team']));
});

test('New project offers Bitbucket only to work projects and creates the repo after the typed confirm', async ({ page, request }) => {
  // The previous test saved the settings, but this test must also pass alone.
  await request.put('/api/settings/bitbucket', { data: { token: 'bb-e2e-good-token', email: 'builder@example.invalid', workspace: 'example-team' } });
  await page.goto('/projects/new');
  await page.getByLabel('Name', { exact: true }).fill('Shift roster');
  await page.getByLabel('Description').fill('Who covers the help desk each week.');
  const bitbucket = page.getByRole('radio', { name: /Bitbucket \(work only\)/ });
  await expect(bitbucket).toBeDisabled();
  await expect(page.locator('.option').filter({ has: bitbucket })).toContainText('Only work projects can use Bitbucket.');
  await page.getByRole('radio', { name: 'Work', exact: true }).check();
  await expect(bitbucket).toBeEnabled();
  await bitbucket.check();
  await shoot(page, page.locator('fieldset').filter({ has: bitbucket }), 'm19-bitbucket-option');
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
