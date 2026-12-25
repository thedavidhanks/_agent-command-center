// Browser tests for the login volume of a Bitbucket account on the Settings
// page (spec section 6.10, item 6, and Phase 8 spec section 5). The launcher
// gives the volume service a fake Docker CLI with in-memory volumes (see
// server.mjs, rule 13), so no test runs docker or reads a real credential file.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { bitbucketAccount, clearAlerts, expectAccessible, loginVolume } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

async function fakeCalls(request: APIRequestContext): Promise<{ kind: string; containerKind?: string; mounts?: string[]; stdin?: string | null }[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: { kind: string; containerKind?: string; mounts?: string[]; stdin?: string | null }[] }).calls;
}

async function setVolume(request: APIRequestContext, volume: string, line: string | null): Promise<void> {
  expect((await request.post('/__e2e/bitbucket-volume', { data: { volume, line, imageReady: true } })).ok()).toBeTruthy();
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
});

test('Dave previews and fills the login volume of a Bitbucket account, and a stale preview writes nothing', async ({ page, request }) => {
  const team = await bitbucketAccount(request);
  const volume = await loginVolume(request, team.id);
  await setVolume(request, volume, null);
  await page.goto('/settings#accounts');
  const mine = page.getByTestId('accounts-bitbucket').getByRole('listitem', { name: team.displayName, exact: true });
  const before = (await fakeCalls(request)).length;
  const fills = async () => (await fakeCalls(request)).slice(before).filter((c) => c.containerKind === 'acc.kind=bitbucket-volume-fill');
  await mine.getByRole('button', { name: 'Fill the login volume' }).focus();
  await page.keyboard.press('Enter');
  const preview = mine.getByTestId('account-fill');
  await expect(preview).toBeFocused();
  await expect(preview).toContainText(`Docker creates the volume ${volume}`);
  await expect(preview).toContainText(`mounts only the volume ${volume}, with no network access`);
  await expect(preview).toContainText('standard input, never on a command line or in a log');
  expect(await fills()).toEqual([]);
  await bothSchemes(page, 'The Bitbucket fill preview');
  await shootSection(page, mine, 'settings-bitbucket-fill');

  // The volume is filled elsewhere before Dave confirms.
  await setVolume(request, volume, 'https://x-bitbucket-api-token-auth:another-token@bitbucket.org');
  const confirm = preview.getByRole('button', { name: `Confirm: fill ${volume}` });
  await confirm.click();
  await expect(preview).toContainText('Something changed after you saw the preview, so ACC did nothing.');
  await expect(preview).toContainText('already holds a credential line');
  expect(await fills()).toEqual([]);

  await confirm.click();
  await expect(mine).toContainText(`ACC filled the volume ${volume}.`);
  const done = await fills();
  expect(done).toHaveLength(1);
  expect(done[0]!.mounts).toEqual([volume]);
  expect(done[0]!.stdin).toBe('https://x-bitbucket-api-token-auth:bb-e2e-good-token@bitbucket.org');
  // The token never reaches the page.
  expect(await page.content()).not.toContain('bb-e2e-good-token');
});

test('The Bitbucket fill preview fits a 390px screen', async ({ page, request }) => {
  const team = await bitbucketAccount(request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings#accounts');
  await page.getByRole('listitem', { name: team.displayName, exact: true }).getByRole('button', { name: 'Fill the login volume' }).click();
  await expect(page.getByTestId('account-fill')).toBeVisible();
  await expectNoSideScroll(page, 'Settings at 390px with the Bitbucket fill preview open');
  await bothSchemes(page, 'The Bitbucket fill preview at 390px');
});
