// Browser tests for the M18 settings sections: the model IDs, the helper
// model, and the model guidance (spec section 6.20, items 7, 8, and 10), and
// the split GitHub login volumes (spec section 6.10, item 1a). The launcher
// gives the volume service a fake Docker CLI and a fake token reader (see
// server.mjs, rule 9), so no test runs docker, reads a real token, or
// reaches GitHub.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, expectAccessible } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

interface FakeCall {
  kind: string;
  login?: string;
  containerKind?: string;
  mounts?: string[];
  stdin?: string | null;
}

async function fakeCalls(request: APIRequestContext): Promise<FakeCall[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: FakeCall[] }).calls;
}

async function setVolumes(request: APIRequestContext, volumes: Record<string, string[] | null>): Promise<void> {
  expect((await request.post('/__e2e/gh-volumes', { data: { volumes } })).ok()).toBeTruthy();
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // A click can scroll a control under the sticky search bar. Axe then
    // reports the overlap as a small target, so the check runs from the top.
    await page.evaluate(() => window.scrollTo(0, 0));
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Saves one section in light and dark mode for design review. */
async function shootSection(page: Page, section: Locator, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  // The sticky rail would cover part of a section that the shot scrolls to.
  const unstick = await page.addStyleTag({ content: '.rail { position: static !important; }' });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(200);
    await section.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await unstick.evaluate((el) => (el as Element).remove());
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

async function expectNoSideScroll(page: Page, label: string): Promise<void> {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `${label} scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test.afterAll(async ({ request }) => {
  // Other specs on this server expect the default models.
  await request.put('/api/settings/models', { data: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5', subagentModel: 'sonnet', modelGuidance: '' } });
});

test('Dave changes the model IDs, the helper model, and the guidance from the keyboard', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('models-section');
  await expect(section.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expect(section).toContainText('A change applies to new sessions.');
  const opus = section.getByLabel('Opus model ID');
  await expect(opus).toHaveValue('claude-opus-5-5');
  await expect(section.getByLabel('Helper model')).toHaveValue('sonnet');
  await expect(section.getByLabel('Model guidance for the lead agent')).toHaveAttribute('placeholder', /Haiku helpers for searching and reading/);
  await bothSchemes(page, 'The models section');
  await shootSection(page, section, 'settings-models');

  // A bad ID is marked and nothing saves.
  await opus.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('claude opus');
  await page.keyboard.press('Enter');
  await expect(opus).toHaveAttribute('aria-invalid', 'true');
  await expect(section.getByTestId('models-message')).toHaveText('Fix the marked fields first.');
  await expect(section.getByText('Use letters, digits, dots, hyphens, and @ only, with no spaces.')).toBeVisible();
  await bothSchemes(page, 'The models section with a field error');
  expect(((await (await request.get('/api/settings/models')).json()) as { settings: { opus: string } }).settings.opus).toBe('claude-opus-5-5');

  // A good change saves at once and says what changed.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('claude-opus-6-0');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(section.getByLabel('Helper model')).toBeFocused();
  await section.getByLabel('Helper model').selectOption('haiku');
  await section.getByLabel('Model guidance for the lead agent').fill('Use Haiku helpers for reading. Use Opus only to plan.');
  await section.getByTestId('models-save').focus();
  await page.keyboard.press('Enter');
  await expect(section.getByTestId('models-message')).toHaveText(
    'The Opus model ID is now claude-opus-6-0. It was claude-opus-5-5. Helpers now use Haiku unless an agent names its own model. The lead agent now gets your model guidance. New sessions use these settings.',
  );
  const saved = (await (await request.get('/api/settings/models')).json()) as { settings: Record<string, string> };
  expect(saved.settings).toMatchObject({ opus: 'claude-opus-6-0', subagentModel: 'haiku', modelGuidance: 'Use Haiku helpers for reading. Use Opus only to plan.' });

  // The guidance goes back to ACC's default text.
  await section.getByRole('button', { name: 'Use ACC\u2019s default guidance' }).click();
  await section.getByTestId('models-save').click();
  await expect(section.getByTestId('models-message')).toContainText("The lead agent now gets ACC's default model guidance.");
});

test('Dave fills the personal login volume after a preview, and a volume with two logins is refused', async ({ page, request }) => {
  await setVolumes(request, { 'gh-config-personal': null, 'gh-config-work': ['octo-office', 'octo-home'] });
  await page.goto('/settings');
  const volumes = page.getByTestId('gh-volumes');
  await volumes.getByTestId('gh-check').click();
  const personal = volumes.getByTestId('gh-volume-personal');
  const work = volumes.getByTestId('gh-volume-work');
  await expect(personal.locator('.tag')).toHaveText('not created');
  await expect(personal).toContainText('Docker has no volume named gh-config-personal.');
  await expect(work.locator('.tag')).toHaveText('two logins');
  await expect(work).toContainText('A volume must hold only one login');
  await expect(work.getByRole('button', { name: 'Preview filling gh-config-work' })).toBeDisabled();
  await expect(page.getByTestId('github-section')).not.toContainText('A later milestone adds');
  await bothSchemes(page, 'The GitHub login volumes');
  await shootSection(page, page.getByTestId('github-section'), 'settings-github-volumes');

  // The keyboard opens the preview, and focus moves into it.
  const before = (await fakeCalls(request)).length;
  await personal.getByRole('button', { name: 'Preview filling gh-config-personal' }).focus();
  await page.keyboard.press('Enter');
  const preview = personal.getByTestId('gh-preview-personal');
  await expect(preview).toBeFocused();
  await expect(preview.getByRole('heading', { name: 'Fill gh-config-personal with octo-home' })).toBeVisible();
  await expect(preview.locator('.tag')).toHaveText('contacts GitHub');
  await expect(preview).toContainText('ACC reads the token of octo-home from its own shared GitHub login with gh auth token --user octo-home.');
  await expect(preview).toContainText('The container mounts only the volume gh-config-personal.');
  await expect(preview).toContainText('never on a command line or in a log');
  await expect(preview).toContainText('Confirming therefore contacts GitHub');
  await expect(preview).toContainText('The work login octo-office stays out of gh-config-personal.');
  // The preview read no token and filled nothing.
  const afterPreview = (await fakeCalls(request)).slice(before);
  expect(afterPreview.filter((c) => c.kind === 'gh-token')).toEqual([]);
  expect(afterPreview.filter((c) => c.containerKind === 'acc.kind=gh-volume-fill')).toEqual([]);
  await bothSchemes(page, 'The login volume fill preview');
  await shootSection(page, personal, 'settings-github-fill-preview');

  // Cancel returns focus to the preview button.
  await preview.getByRole('button', { name: 'Cancel' }).click();
  await expect(personal.getByRole('button', { name: 'Preview filling gh-config-personal' })).toBeFocused();

  await page.keyboard.press('Enter');
  const confirm = personal.getByTestId('gh-confirm-personal');
  await expect(confirm).toHaveText('Confirm: copy octo-home into gh-config-personal');
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(personal.getByTestId('gh-message-personal')).toHaveText(
    'The volume gh-config-personal now holds only octo-home. ACC containers of personal projects can now use GitHub.',
  );
  await expect(personal.locator('.tag')).toHaveText('signed in');
  await expect(personal.locator('.facts')).toContainText('octo-home');

  const calls = (await fakeCalls(request)).slice(before);
  expect(calls.filter((c) => c.kind === 'gh-token').map((c) => c.login)).toEqual(['octo-home']);
  const fills = calls.filter((c) => c.containerKind === 'acc.kind=gh-volume-fill');
  expect(fills).toHaveLength(1);
  expect(fills[0]!.mounts).toEqual(['gh-config-personal']);
  expect(fills[0]!.stdin).toBe('gho_E2EfakeHOMEtoken0000');
  // The token never reaches the page.
  expect(await page.content()).not.toContain('gho_E2Efake');
});

test('A volume that changes after the preview shows the new preview and writes nothing', async ({ page, request }) => {
  await setVolumes(request, { 'gh-config-work': [] });
  await page.goto('/settings');
  const work = page.getByTestId('gh-volumes').getByTestId('gh-volume-work');
  await page.getByTestId('gh-check').click();
  await expect(work.locator('.tag')).toHaveText('empty');
  await work.getByRole('button', { name: 'Preview filling gh-config-work' }).click();
  await expect(work.getByTestId('gh-preview-work')).toBeVisible();

  // The volume gains its login elsewhere before Dave confirms.
  await setVolumes(request, { 'gh-config-work': ['octo-office'] });
  const before = (await fakeCalls(request)).length;
  await work.getByTestId('gh-confirm-work').click();
  await expect(work.getByTestId('gh-stale-work')).toBeVisible();
  await expect(work.getByTestId('gh-preview-work')).toContainText('already holds octo-office');
  const stale = (await fakeCalls(request)).slice(before);
  expect(stale.filter((c) => c.kind === 'gh-token')).toEqual([]);
  expect(stale.filter((c) => c.containerKind === 'acc.kind=gh-volume-fill')).toEqual([]);
  await bothSchemes(page, 'A stale login volume preview');

  await work.getByTestId('gh-confirm-work').click();
  await expect(work.getByTestId('gh-message-work')).toContainText('now holds only octo-office');
  await expect(work.locator('.tag')).toHaveText('signed in');
});

test('The image notice offers a build, and the sections fit a 390px screen', async ({ page, request }) => {
  expect((await request.post('/__e2e/gh-volumes', { data: { imageReady: false } })).ok()).toBeTruthy();
  await page.goto('/settings');
  await page.getByTestId('gh-check').click();
  const image = page.getByTestId('gh-image');
  await expect(image).toContainText('that image is not built yet');
  await expect(page.getByTestId('gh-volume-work').locator('.tag')).toHaveText('not checked');
  await bothSchemes(page, 'The login volumes without an image');
  await image.getByRole('button', { name: 'Build the acc-runner:e2e image' }).click();
  await page.getByTestId('gh-check').click();
  await expect(image).toHaveCount(0);
  await expect(page.getByTestId('gh-volume-work').locator('.tag')).toHaveText('signed in');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('models-section')).toBeVisible();
  await page.getByTestId('gh-volume-personal').getByRole('button', { name: /Preview/ }).click();
  await expect(page.getByTestId('gh-preview-personal')).toBeVisible();
  await expectNoSideScroll(page, 'Settings at 390px');
  await bothSchemes(page, 'Settings at 390px');
  await shootSection(page, page.getByTestId('github-section'), 'settings-github-390');
  await shootSection(page, page.getByTestId('models-section'), 'settings-models-390');
});
