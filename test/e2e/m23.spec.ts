// Browser tests for editing accounts and the owner map on the Settings page
// (Phase 8 spec sections 5.2 and 5.5). phase8.spec.ts covers the banner that
// replaced the placeholder warning.
import { expect, test, type Page } from '@playwright/test';
import { accounts, clearAlerts, ensureAccount, expectAccessible, officeAccount, removeAccount } from './helpers.js';

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test('Dave edits an account from the keyboard, and a bad value is refused', async ({ page, request }) => {
  await removeAccount(request, 'Lab');
  await removeAccount(request, 'Volunteer lab');
  const lab = await ensureAccount(request, { kind: 'github', label: 'Lab', login: 'octo-lab', commitName: 'Test Person', commitEmail: 'lab@example.invalid' });
  await page.goto('/settings#accounts');
  const section = page.getByTestId('accounts-section');
  await expect(section.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible();
  await section.getByRole('button', { name: 'Edit the label and details of Lab' }).focus();
  await page.keyboard.press('Enter');
  const form = section.getByTestId('account-form-github');
  await expect(form.getByLabel('GitHub login')).toHaveValue('octo-lab');
  await bothSchemes(page, 'The accounts section with an open form');

  // A bad login is refused with a clear sentence, and nothing saves.
  await form.getByLabel('GitHub login').fill('not a login');
  await page.keyboard.press('Enter');
  await expect(form.getByLabel('GitHub login')).toHaveAttribute('aria-invalid', 'true');
  expect((await accounts(request)).find((a) => a.id === lab.id)!.identifier).toBe('octo-lab');

  // A new label saves, and the account keeps its ID.
  await form.getByLabel('GitHub login').fill('octo-lab');
  await form.getByLabel('Label').fill('Volunteer lab');
  await page.keyboard.press('Enter');
  await expect(section.getByRole('listitem', { name: 'Volunteer lab', exact: true })).toContainText('ACC saved the account.');
  expect((await accounts(request)).find((a) => a.id === lab.id)!.label).toBe('Volunteer lab');
  await removeAccount(request, 'Volunteer lab');
});

test('Dave adds and removes an owner-map row from the keyboard', async ({ page, request }) => {
  const office = await officeAccount(request);
  await request.put('/api/accounts/owner-map', { data: { ownerMap: {} } });
  const saved = async () => ((await (await request.get('/api/accounts/owner-map')).json()) as { ownerMap: Record<string, string> }).ownerMap;
  await page.goto('/settings#accounts');
  const owners = page.getByTestId('owner-map');
  await expect(owners.locator('.owner-row')).toHaveCount(0);
  await owners.getByRole('button', { name: 'Add an owner' }).click();
  await owners.getByLabel('Owner 1', { exact: true }).fill('acme-corp');
  await owners.getByLabel('Account for owner 1').selectOption(office.id);
  await owners.getByRole('button', { name: 'Save the owner map' }).click();
  await expect(owners).toContainText('ACC saved the owner map.');
  expect(await saved()).toEqual({ 'acme-corp': office.id });
  await bothSchemes(page, 'The owner map with a row');

  await owners.getByRole('button', { name: /Remove owner/ }).click();
  await owners.getByRole('button', { name: 'Save the owner map' }).click();
  await expect.poll(saved).toEqual({});
});
