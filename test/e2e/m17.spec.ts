// Browser tests for milestone M17: the ACC container offer, the runtime
// choice on project settings, the template and add-on picker, the effective
// setup panel, the description editor, and the task model pin. The launcher
// seeds a failed capability check and a fake running runtime (see server.mjs).
// No test reaches Docker, Vertex, GitHub, a push, or the real ~/.claude.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clearAlerts, expectAccessible, fixtureWorkspace, portOf, projectId, startTask, writeFixture } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

async function expectNoSideScroll(page: Page, label: string): Promise<void> {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `${label} scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${SCREENS}/${name}-${scheme}.png`, fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

/** A viewport shot around one part, so a narrow page can be read at full size. */
async function shootPart(page: Page, testId: string, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.getByTestId(testId).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await page.getByTestId(testId).first().screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

async function seedFailedCheck(request: APIRequestContext, pid: number): Promise<void> {
  const r = await request.post('/__e2e/runtime-capability', { data: { projectId: pid } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

async function runtimeStatus(request: APIRequestContext, pid: number): Promise<{ choice: string; template: string | null; addons: string[] }> {
  return ((await (await request.get(`/api/projects/${pid}/runtime`)).json()) as { status: { choice: string; template: string | null; addons: string[] } }).status;
}

async function setAccount(request: APIRequestContext, pid: number, account: 'personal' | 'work' | 'none'): Promise<void> {
  const r = await request.put(`/api/projects/${pid}/settings/account`, { data: { account } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test('A failed capability check names each failed item and offers an ACC container with a preview', async ({ page, request }) => {
  const pid = await projectId(request, 'employee-portal');
  await seedFailedCheck(request, pid);
  await page.goto(`/projects/${pid}`);

  const offer = page.getByTestId('acc-offer');
  await expect(offer).toContainText("The repo's dev container failed 2 of 7 checks.");
  await expect(offer).toContainText('ACC never edits the repo to fix a failed check.');
  const failed = offer.getByTestId('failed-checks').getByRole('listitem');
  await expect(failed).toHaveCount(2);
  await expect(failed.first()).toContainText('Shared Claude settings and a /home/vscode home. The remote user "node" has the home folder /home/node.');
  await expect(failed.nth(1)).toContainText("gcloud login for Vertex. Nothing is mounted at /home/node/.config/gcloud, so Claude can't sign in to Vertex.");
  await bothSchemes(page, 'The project page with the ACC offer');

  // The keyboard opens the preview, and the preview says what the switch does before anything changes.
  const open = page.getByTestId('offer-acc');
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(open).toHaveAttribute('aria-expanded', 'true');
  const preview = page.getByTestId('acc-switch-preview');
  await expect(preview).toContainText('ACC stores the choice in its own database. It changes no file in the repo.');
  await expect(preview).toContainText('New conversations run in the container acc-dev-employee-portal.');
  await expect(preview).toContainText('It mounts no GitHub login volume, because the project has the account "none".');
  await expect(preview).toContainText("The repo's dev container keeps running. ACC does not stop it or change it.");
  expect((await runtimeStatus(request, pid)).choice).toBe('devcontainer');
  await bothSchemes(page, 'The ACC switch preview');
  await shoot(page, 'm17-project-acc-offer');

  const confirm = page.getByTestId('confirm-acc');
  await expect(confirm).toHaveText('Switch: run new conversations in acc-dev-employee-portal');
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('acc-offer')).toHaveCount(0);
  await expect(page.getByTestId('runtime-panel')).toContainText('An ACC container');
  expect((await runtimeStatus(request, pid)).choice).toBe('acc');
});

test('Project settings changes the runtime choice later, with what each switch does', async ({ page, request }) => {
  const pid = await projectId(request, 'employee-portal');
  await seedFailedCheck(request, pid);
  await page.goto(`/projects/${pid}/settings`);
  const section = page.getByTestId('runtime-choice-section');
  await expect(section.getByTestId('runtime-choice-now')).toHaveText("The repo's own dev container");
  await expect(section).toContainText('2 failed on');

  await section.getByRole('radio', { name: /An ACC container/ }).check();
  const preview = section.getByTestId('acc-switch-preview');
  await expect(preview).toContainText('You can switch back on the project settings page.');
  await bothSchemes(page, 'Project settings with the ACC switch preview');
  await preview.getByTestId('confirm-acc').click();
  await expect(section.getByTestId('runtime-choice-saved')).toHaveText('ACC saved the choice. New conversations run in the ACC container.');
  await expect(section.getByTestId('runtime-choice-now')).toHaveText('An ACC container');
  expect((await runtimeStatus(request, pid)).choice).toBe('acc');

  // Switching back warns that the repo's container failed its last check.
  await section.getByRole('radio', { name: /The repo's own dev container/ }).check();
  const back = section.getByTestId('repo-switch-preview');
  await expect(back).toContainText("The repo's container failed its last check, so ACC recommends against this switch.");
  await expect(back.getByTestId('failed-checks').getByRole('listitem')).toHaveCount(2);
  await bothSchemes(page, 'Project settings with the switch back');
  await back.getByTestId('confirm-repo').click();
  await expect(section.getByTestId('runtime-choice-now')).toHaveText("The repo's own dev container");
  expect((await runtimeStatus(request, pid)).choice).toBe('devcontainer');

  // A project without a dev container can't pick the repo's container.
  const convos = await projectId(request, 'claude-convos');
  await page.goto(`/projects/${convos}/settings`);
  const repoRadio = page.getByTestId('runtime-choice-section').getByRole('radio', { name: /The repo's own dev container/ });
  await expect(repoRadio).toBeDisabled();
  await expect(page.getByTestId('runtime-choice-section')).toContainText('This project has no dev container of its own.');
});

test('The template and add-on picker keeps the work rules, previews first, and handles a stale preview', async ({ page, request, baseURL }) => {
  const pid = await projectId(request, 'claude-convos');
  const before = ((await (await request.get(`/api/projects/${pid}`)).json()) as { project: { account: 'personal' | 'work' | 'none' } }).project.account;
  await setAccount(request, pid, 'personal');
  await page.goto(`/projects/${pid}`);
  const picker = page.getByTestId('definition-picker');
  await expect(picker).toContainText('Base image only.');
  await picker.getByTestId('change-definition').click();

  // The account rules hold in the page too.
  const salesforce = picker.getByRole('radio', { name: /Salesforce/ });
  await expect(salesforce).toBeDisabled();
  await expect(picker).toContainText("Only work projects can use the Salesforce template. This project's account is personal.");
  await expect(picker.getByRole('checkbox', { name: /Bitbucket login/ })).toBeDisabled();

  // The keyboard picks Node and the Playwright browser.
  await picker.getByRole('radio', { name: 'Node' }).focus();
  await page.keyboard.press('Space');
  await picker.getByRole('checkbox', { name: /Playwright browser/ }).focus();
  await page.keyboard.press('Space');
  await picker.getByTestId('preview-definition').click();
  const preview = picker.getByTestId('definition-preview');
  await expect(preview).toBeFocused();
  await expect(preview).toContainText('ACC creates containers/claude-convos/Dockerfile.');
  await expect(preview).toContainText('The next start of the ACC container builds its image again.');
  const confirm = picker.getByTestId('confirm-definition');
  await expect(confirm).toHaveText('Write containers/claude-convos/Dockerfile and containers/claude-convos/definition.json');
  await bothSchemes(page, 'The definition preview');
  await shoot(page, 'm17-project-definition-preview');

  // A file that changes after the preview makes the key stale. ACC writes nothing and shows the new preview.
  const folder = path.join(fixtureWorkspace(portOf(baseURL)), '_agent-command-center', 'containers', 'claude-convos');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'Dockerfile'), '# edited by hand\n');
  await confirm.click();
  await expect(picker.getByTestId('definition-stale')).toContainText('The definition changed after your preview, so ACC wrote nothing.');
  await expect(preview).toContainText('ACC rewrites containers/claude-convos/Dockerfile.');
  expect(readFileSync(path.join(folder, 'Dockerfile'), 'utf8')).toBe('# edited by hand\n');
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(picker.getByTestId('definition-written')).toContainText('ACC wrote containers/claude-convos/Dockerfile and containers/claude-convos/definition.json.');
  expect(readFileSync(path.join(folder, 'Dockerfile'), 'utf8')).toContain('Template: Node');
  expect(await runtimeStatus(request, pid)).toMatchObject({ template: 'node', addons: ['playwright'] });
  await expect(picker).toContainText('Node with the Playwright browser.');

  // A work project may pick Salesforce.
  await setAccount(request, pid, 'work');
  await page.reload();
  await page.getByTestId('change-definition').click();
  await expect(page.getByTestId('definition-picker').getByRole('radio', { name: /Salesforce/ })).toBeEnabled();
  await setAccount(request, pid, before);
});

test('Project settings shows what the running runtime sees next to the files and marks the differences', async ({ page, request, baseURL }) => {
  const pid = await projectId(request, 'employee-portal');
  expect((await request.post('/api/catalog/scan')).ok()).toBeTruthy();
  writeFixture(portOf(baseURL), 'employee-portal', {
    '.claude/settings.json': JSON.stringify({ enabledPlugins: { 'github-workflow@github-workflows': true, 'playwright@claude-plugins-official': true } }, null, 2),
    '.mcp.json': JSON.stringify({ mcpServers: { 'leave-calendar': { command: 'npx', args: ['leave-calendar-mcp'] } } }, null, 2),
    '.claude/skills/leave-policy/SKILL.md': '---\nname: leave-policy\n---\n',
  });
  await request.post('/__e2e/runtime-running', { data: { projectId: pid, running: false } });
  await page.goto(`/projects/${pid}/settings`);
  const panel = page.getByTestId('effective-setup');
  await expect(panel.getByTestId('runtime-not-running')).toContainText("The project's runtime is not running, so ACC can't read what it sees.");
  await expect(panel.getByTestId('runtime-not-running')).toContainText('ACC does not start it from here.');
  await bothSchemes(page, 'The effective setup without a runtime');

  await request.post('/__e2e/runtime-running', { data: { projectId: pid } });
  await panel.getByTestId('read-runtime').click();
  await expect(panel).toContainText('ACC read vsc-employee-portal as vscode');
  await expect(panel.getByTestId('setup-summary')).toContainText('2 items from the files are missing in the runtime.');
  const diffs = panel.getByTestId('setup-differences');
  await expect(diffs).toContainText('The files turn on the plugin playwright@claude-plugins-official, but the runtime has not installed it.');
  await expect(diffs).toContainText('The files set up the MCP server playwright from the plugin playwright@claude-plugins-official, but the runtime does not see it.');
  const row = (name: string) => panel.getByTestId('setup-row').filter({ hasText: name }).first();
  await expect(row('github-workflow@github-workflows')).toHaveAttribute('data-mark', 'both');
  await expect(row('impeccable@impeccable')).toHaveAttribute('data-mark', 'extra');
  await expect(row('impeccable@impeccable')).toContainText('Only in the runtime');
  await expect(row('leave-policy')).toHaveAttribute('data-mark', 'both');
  await expect(row('next-issue')).toHaveAttribute('data-mark', 'both');
  await expect(row('leave-calendar')).toContainText('Yes, from .mcp.json');
  await expect(row('context7')).toContainText('Yes, from the user config');
  await expect(panel).toContainText('It sets the variables EXAMPLE_FLAG. ACC does not show their values.');
  await expect(page.locator('body')).not.toContainText('fixture-value-never-shown');
  await expect(page.locator('body')).not.toContainText('fixture-not-a-secret');
  await bothSchemes(page, 'The effective setup of a running runtime');
  await shoot(page, 'm17-project-settings');

  await page.setViewportSize({ width: 390, height: 900 });
  await page.reload();
  await expect(page.getByTestId('setup-differences')).toBeVisible();
  await expectNoSideScroll(page, 'Project settings at 390px');
  await shoot(page, 'm17-project-settings-narrow');
  await shootPart(page, 'effective-setup', 'm17-effective-setup-narrow');
  await request.post('/__e2e/runtime-running', { data: { projectId: pid, running: false } });
});

test('Project settings edits the description and keywords, shows the lock, and unlocks', async ({ page, request }) => {
  const pid = await projectId(request, 'claude-convos');
  await page.goto(`/projects/${pid}/settings`);
  const section = page.getByTestId('description-section');
  await expect(section.getByTestId('lock-state')).toContainText('Locked');
  await expect(section.getByTestId('save-description')).toBeDisabled();

  await section.getByTestId('unlock-description').click();
  await expect(section.getByTestId('description-saved')).toHaveText(
    'ACC unlocked the description and keywords. The indexer may replace them the next time it describes the project.',
  );
  await expect(section.getByTestId('lock-state')).toContainText('The indexer writes these.');
  await expect(section.getByTestId('unlock-description')).toHaveCount(0);

  // The keyboard edits both fields and saves.
  const desc = section.getByLabel('Description');
  await desc.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Topic conversations about trips, meals, and the garden.');
  await section.getByLabel('Keywords').fill('Topics, garden, Meals, garden');
  await section.getByTestId('save-description').focus();
  await page.keyboard.press('Enter');
  await expect(section.getByTestId('description-saved')).toHaveText(
    'ACC saved the description and keywords. The indexer will not change them while they stay locked.',
  );
  await expect(section.getByTestId('lock-state')).toContainText('Locked');
  const project = ((await (await request.get(`/api/projects/${pid}`)).json()) as { project: { description: string; keywords: string[]; descriptionLocked: boolean } }).project;
  expect(project).toMatchObject({ description: 'Topic conversations about trips, meals, and the garden.', keywords: ['topics', 'garden', 'meals'], descriptionLocked: true });
  const search = (await (await request.get('/api/search?q=garden')).json()) as { results: { project: { id: number } }[] };
  expect(search.results.map((r) => r.project.id)).toContain(pid);
  await bothSchemes(page, 'The description editor');
});

test('The task page edits the model pin with the model IDs from settings', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Pin a model');
  await page.goto(`/tasks/${task.id}`);
  const pin = page.getByTestId('model-pin');
  await expect(pin.getByTestId('model-pin-value')).toHaveText('No pin');

  await pin.getByTestId('change-pin').click();
  const select = pin.getByLabel('Model pin', { exact: true });
  await expect(select).toBeFocused();
  await expect(select.locator('option')).toHaveText(['No pin', 'Opus (claude-opus-5-5)', 'Sonnet (claude-sonnet-5-6)', 'Haiku (claude-haiku-4-5)', 'Another model ID…']);
  await bothSchemes(page, 'The task page with the pin editor');
  await select.selectOption('sonnet');
  await shoot(page, 'm17-task-model-pin');
  await pin.getByTestId('save-pin').click();
  await expect(pin.getByTestId('pin-saved')).toHaveText('ACC pinned Sonnet (claude-sonnet-5-6). Conversations that start from now on use it.');
  await expect(pin.getByTestId('model-pin-value')).toHaveText('Sonnet (claude-sonnet-5-6)');
  await expect(pin.getByTestId('change-pin')).toBeFocused();
  const stored = async () => ((await (await request.get(`/api/tasks/${task.id}`)).json()) as { task: { modelPin: string | null } }).task.modelPin;
  expect(await stored()).toBe('sonnet');

  // Another model ID, typed by hand.
  await page.keyboard.press('Enter');
  await expect(select).toBeFocused();
  await select.selectOption('other');
  await pin.getByLabel('Model ID').fill('claude-opus-5-5');
  await page.keyboard.press('Enter');
  await expect(pin.getByTestId('model-pin-value')).toHaveText('claude-opus-5-5');
  expect(await stored()).toBe('claude-opus-5-5');

  // Escape cancels without a change and gives focus back.
  await pin.getByTestId('change-pin').click();
  await select.selectOption('');
  await select.focus();
  await page.keyboard.press('Escape');
  await expect(pin.getByTestId('pin-form')).toHaveCount(0);
  await expect(pin.getByTestId('change-pin')).toBeFocused();
  expect(await stored()).toBe('claude-opus-5-5');

  // No pin clears it.
  await pin.getByTestId('change-pin').click();
  await select.selectOption('');
  await pin.getByTestId('save-pin').click();
  await expect(pin.getByTestId('model-pin-value')).toHaveText('No pin');
  expect(await stored()).toBeNull();

  await page.setViewportSize({ width: 390, height: 900 });
  await pin.getByTestId('change-pin').click();
  await expectNoSideScroll(page, 'The task page with the pin editor at 390px');
});

test('The project page with the ACC offer and the picker fits 390px', async ({ page, request }) => {
  const pid = await projectId(request, 'employee-portal');
  await seedFailedCheck(request, pid);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`/projects/${pid}`);
  await page.getByTestId('offer-acc').click();
  await expect(page.getByTestId('acc-switch-preview')).toContainText('acc-dev-employee-portal');
  await page.getByTestId('change-definition').click();
  await page.getByTestId('preview-definition').click();
  await expect(page.getByTestId('definition-preview')).toBeVisible();
  await expectNoSideScroll(page, 'The project page at 390px');
  // Revealing the preview can scroll a control under the sticky rail search,
  // which axe then reports as obscured, so the check runs from the top (see
  // the same workaround in m18.spec.ts's bothSchemes).
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page, 'The project page at 390px');
  await shoot(page, 'm17-project-narrow');
  await shootPart(page, 'runtime-panel', 'm17-runtime-panel-narrow');
});
