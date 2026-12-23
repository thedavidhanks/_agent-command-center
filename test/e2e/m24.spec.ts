// Browser tests for the shared bitbucket-config volume on the Settings page
// (milestone M24, spec sections 6.10, item 6, and 12, item 51). The launcher
// gives the volume service a fake Docker CLI with one in-memory volume (see
// server.mjs, rule 13), so no test runs docker or reads a real credential file.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, expectAccessible } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

const TOKEN = 'bb-e2e-m24-fake-token';

async function fakeCalls(request: APIRequestContext): Promise<{ kind: string; containerKind?: string; mounts?: string[]; stdin?: string | null }[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: { kind: string; containerKind?: string; mounts?: string[]; stdin?: string | null }[] }).calls;
}

async function setVolume(request: APIRequestContext, line: string | null, imageReady?: boolean): Promise<void> {
  const body: Record<string, unknown> = { line };
  if (imageReady !== undefined) body.imageReady = imageReady;
  expect((await request.post('/__e2e/bitbucket-volume', { data: body })).ok()).toBeTruthy();
}

async function saveToken(request: APIRequestContext): Promise<void> {
  const res = await request.put('/api/settings/bitbucket', { data: { token: TOKEN, email: 'builder@example.invalid', workspace: 'example-team' } });
  expect(res.ok()).toBeTruthy();
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => window.scrollTo(0, 0));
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
  await setVolume(request, null, true);
  // Other specs on this shared server may have saved a Bitbucket token. Each
  // test here starts from no token, so the first test's refusal is deterministic.
  await request.delete('/api/settings/bitbucket');
});

test('Settings shows a missing volume, and Dave previews and fills it after saving a token', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('bitbucket-volume');
  await expect(section.getByRole('heading', { name: 'Login volume for ACC containers' })).toBeVisible();
  await section.getByTestId('bitbucket-volume-check').click();
  const status = section.getByTestId('bitbucket-volume-status');
  await expect(status.locator('.tag')).toHaveText('not created');
  await expect(status).toContainText('Docker has no volume named bitbucket-config.');
  await bothSchemes(page, 'The bitbucket-config volume, missing');
  await shootSection(page, section, 'settings-bitbucket-volume');

  // With no stored token, the preview lists the problem and confirming is disabled.
  await status.getByRole('button', { name: 'Preview filling bitbucket-config' }).click();
  const preview = status.getByTestId('bitbucket-volume-preview');
  await expect(preview).toContainText('ACC has no Bitbucket token yet');
  await expect(preview.getByTestId('bitbucket-volume-confirm')).toBeDisabled();
  await preview.getByRole('button', { name: 'Cancel' }).click();

  // Dave saves a token in the section above, then the fill becomes available.
  await saveToken(request);
  await section.getByTestId('bitbucket-volume-check').click();
  const before = (await fakeCalls(request)).length;
  const openButton = status.getByRole('button', { name: 'Preview filling bitbucket-config' });
  await expect(openButton).toBeEnabled();
  await openButton.focus();
  await page.keyboard.press('Enter');
  await expect(preview).toBeFocused();
  await expect(preview.getByRole('heading', { name: 'Fill bitbucket-config' })).toBeVisible();
  await expect(preview).toContainText('Docker creates the volume bitbucket-config');
  await expect(preview).toContainText('mounts only the volume bitbucket-config, with no network access');
  await expect(preview).toContainText('standard input, never on a command line or in a log');
  await expect(preview).toContainText('x-bitbucket-api-token-auth');
  // The preview read and wrote nothing.
  const afterPreview = (await fakeCalls(request)).slice(before);
  expect(afterPreview.filter((c) => c.containerKind === 'acc.kind=bitbucket-volume-fill')).toEqual([]);
  await bothSchemes(page, 'The bitbucket-config fill preview');

  const confirm = preview.getByTestId('bitbucket-volume-confirm');
  await expect(confirm).toHaveText('Confirm: write the Bitbucket credential into bitbucket-config');
  await confirm.click();
  await expect(section.getByTestId('bitbucket-volume-message')).toHaveText(
    'The volume bitbucket-config now holds a Bitbucket credential line. ACC containers with the Bitbucket login add-on can now reach Bitbucket.',
  );
  await expect(status.locator('.tag')).toHaveText('filled');
  await expect(status).toContainText('x-bitbucket-api-token-auth @ bitbucket.org');
  await bothSchemes(page, 'The bitbucket-config volume, filled');
  await shootSection(page, section, 'settings-bitbucket-volume-filled');

  const fills = (await fakeCalls(request)).slice(before).filter((c) => c.containerKind === 'acc.kind=bitbucket-volume-fill');
  expect(fills).toHaveLength(1);
  expect(fills[0]!.mounts).toEqual(['bitbucket-config']);
  expect(fills[0]!.stdin).toBe(`https://x-bitbucket-api-token-auth:${TOKEN}@bitbucket.org`);
  // The token never reaches the page.
  expect(await page.content()).not.toContain(TOKEN);
});

test('A volume that changes after the preview shows the new preview and writes nothing', async ({ page, request }) => {
  await saveToken(request);
  await setVolume(request, '');
  await page.goto('/settings');
  const status = page.getByTestId('bitbucket-volume-status');
  await page.getByTestId('bitbucket-volume-check').click();
  await expect(status.locator('.tag')).toHaveText('empty');
  await status.getByRole('button', { name: 'Preview filling bitbucket-config' }).click();
  const preview = status.getByTestId('bitbucket-volume-preview');
  await expect(preview).toBeVisible();

  // The volume is filled elsewhere before Dave confirms.
  await setVolume(request, 'https://x-bitbucket-api-token-auth:someone-elses-token@bitbucket.org');
  await preview.getByTestId('bitbucket-volume-confirm').click();
  await expect(status.getByTestId('bitbucket-volume-stale')).toBeVisible();
  await expect(preview).toContainText('already holds a credential line');
  await bothSchemes(page, 'A stale bitbucket-config preview');

  await preview.getByTestId('bitbucket-volume-confirm').click();
  await expect(page.getByTestId('bitbucket-volume-message')).toContainText('now holds a Bitbucket credential line');
  await expect(status.locator('.tag')).toHaveText('filled');
});

test('The image notice offers a build, and the section fits a 390px screen', async ({ page, request }) => {
  await saveToken(request);
  await setVolume(request, '', false);
  await page.goto('/settings');
  await page.getByTestId('bitbucket-volume-check').click();
  const image = page.getByTestId('bitbucket-volume-image');
  await expect(image).toContainText('that image is not built yet');
  await expect(page.getByTestId('bitbucket-volume-status').locator('.tag')).toHaveText('not checked');
  await bothSchemes(page, 'The bitbucket-config volume without an image');
  await image.getByRole('button', { name: 'Build the acc-runner:e2e image' }).click();
  await page.getByTestId('bitbucket-volume-check').click();
  await expect(image).toHaveCount(0);
  await expect(page.getByTestId('bitbucket-volume-status').locator('.tag')).toHaveText('empty');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('bitbucket-section')).toBeVisible();
  await page.getByTestId('bitbucket-volume-status').getByRole('button', { name: /Preview/ }).click();
  await expect(page.getByTestId('bitbucket-volume-preview')).toBeVisible();
  await expectNoSideScroll(page, 'Settings at 390px with the bitbucket-config preview open');
  await bothSchemes(page, 'The bitbucket-config volume at 390px');
});
