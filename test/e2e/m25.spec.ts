// Browser tests for milestone M25: phone push alerts through ntfy (Phase 7,
// GitHub issue #1). The launcher gives the push sender a recording fake
// fetch (see server.mjs, "pushFetch"), so no test reaches the network.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, expectAccessible, projectId } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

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

async function pushCalls(request: APIRequestContext): Promise<{ kind: string; method?: string; headers?: Record<string, string> }[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: { kind: string }[] }).calls.filter((c) => c.kind === 'ntfy-push');
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
  await request.delete('/api/settings/push');
});

test('Dave saves the push settings, the topic and token never come back, and a test push goes out', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('push-section');
  await expect(section.getByRole('heading', { name: 'Phone push' })).toBeVisible();
  await expect(section).toContainText('not set up');
  await shootSection(page, section, 'settings-phone-push');

  await section.getByLabel('ntfy server').fill('https://ntfy.example.invalid');
  await section.getByLabel('Topic').fill('acc-e2e-made-up-topic');
  await section.getByLabel('Access token', { exact: false }).fill('tk_e2eFakeToken0123456789');
  await section.getByLabel('Push to my phone').check();
  await section.getByTestId('push-save').click();
  await expect(section).toContainText('ACC saved the push settings.');
  await expect(section.getByLabel('Topic')).toHaveValue('');
  await expect(section.getByLabel('Access token', { exact: false })).toHaveValue('');
  await expect(section).toContainText('…pic');

  const raw = await (await request.get('/api/settings/push')).text();
  expect(raw).not.toContain('acc-e2e-made-up-topic');
  expect(raw).not.toContain('tk_e2eFakeToken0123456789');

  await section.getByTestId('push-test').click();
  await expect(section).toContainText('ACC sent a test push.');
  await bothSchemes(page, 'The push settings');
  await shootSection(page, section, 'settings-phone-push-ready');

  const calls = await pushCalls(request);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.headers?.Title).toMatch(/^ACC alert/);
  expect(calls[0]!.headers?.Authorization).toBe('Bearer tk_e2eFakeToken0123456789');
});

test('The Settings page with the push section fits a 390px screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings');
  const section = page.getByTestId('push-section');
  await expect(section.getByRole('heading', { name: 'Phone push' })).toBeVisible();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, 'The Settings page scrolls sideways').toBeLessThanOrEqual(1);
  await expectAccessible(page, 'The Settings page with the push section at 390px');
});

test("The per-project Phone alerts switch starts off, toggles from the keyboard, persists, and the page passes dark-mode axe and fits 390px", async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/projects/${pid}/settings`);
  const section = page.getByTestId('phone-alerts-section');
  await expect(section.getByRole('heading', { name: 'Phone alerts' })).toBeVisible();
  const checkbox = section.getByRole('checkbox', { name: "Push this project's alerts to my phone" });

  // Dave decided on 2026-12-23 at 19:43 UTC that every project starts with phone alerts off.
  await expect(checkbox).not.toBeChecked();

  await checkbox.focus();
  await expect(checkbox).toBeFocused();
  await page.keyboard.press('Space');
  await expect(checkbox).toBeChecked();
  await expect(section.getByTestId('saved-note')).toBeVisible();

  // The switch's new value survives a reload, so it really reached the server.
  await page.reload();
  await expect(page.getByTestId('phone-alerts-section').getByRole('checkbox', { name: "Push this project's alerts to my phone" })).toBeChecked();

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await expectAccessible(page, 'Project settings with the phone alerts switch in dark mode');
  await shootSection(page, section, 'project-phone-alerts');
  await page.emulateMedia({ colorScheme: 'light' });

  await page.setViewportSize({ width: 390, height: 844 });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, 'Project settings scrolls sideways').toBeLessThanOrEqual(1);
  await expectAccessible(page, 'Project settings with the phone alerts switch at 390px');
});
