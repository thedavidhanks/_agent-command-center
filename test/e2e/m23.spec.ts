// Browser tests for the M23 Accounts section (spec section 12, items 70 and
// 2) and the placeholder warning banner (upgrade safety). The launcher seeds
// real-looking identities and a real-looking Vertex project ID (see
// server.mjs), so no test here sees a placeholder unless it asks for one.
import { expect, test, type Page } from '@playwright/test';
import { clearAlerts, expectAccessible } from './helpers.js';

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

test.afterEach(async ({ request }) => {
  // Other specs expect the seeded identities, owner map, and Vertex project ID.
  await request.put('/api/settings/accounts/personal', { data: { login: 'octo-home', name: 'Test Person', email: 'home@example.invalid' } });
  await request.put('/api/settings/accounts/work', { data: { login: 'octo-office', name: 'Test Person', email: 'office@example.invalid' } });
  await request.put('/api/settings/accounts/owner-map', { data: {} });
  await request.post('/__e2e/vertex-project', { data: { projectId: 'example-gcp-project' } });
});

test('Dave reviews and edits the account identities from the keyboard, and a bad value is refused', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('accounts-section');
  await expect(section.getByRole('heading', { name: 'Accounts' })).toBeVisible();
  await expect(section).toContainText('A value you save here always wins');

  const personal = section.getByTestId('identity-personal');
  await expect(personal.getByLabel('GitHub login')).toHaveValue('octo-home');
  await expect(personal.getByLabel('Commit name')).toHaveValue('Test Person');
  await expect(personal.getByLabel('Commit email')).toHaveValue('home@example.invalid');
  await expect(personal.locator('.tag')).toHaveCount(0);
  await bothSchemes(page, 'The accounts section');

  // A bad login is refused with a clear sentence, and nothing saves.
  const login = personal.getByLabel('GitHub login');
  await login.fill('not a login');
  await personal.getByTestId('identity-save-personal').click();
  await expect(personal.getByTestId('identity-message-personal')).toContainText('must be a valid GitHub login');
  expect(((await (await request.get('/api/settings/accounts')).json()) as { identities: { personal: { login: string } } }).identities.personal.login).toBe(
    'octo-home',
  );

  // A good change saves and the new value reads back from the API.
  await login.fill('octo-new-home');
  await personal.getByTestId('identity-save-personal').focus();
  await page.keyboard.press('Enter');
  await expect(personal.getByTestId('identity-message-personal')).toHaveText('ACC saved the personal identity.');
  const saved = (await (await request.get('/api/settings/accounts')).json()) as { identities: { personal: { login: string } } };
  expect(saved.identities.personal.login).toBe('octo-new-home');
});

test('Dave adds and removes an owner-map row from the keyboard', async ({ page, request }) => {
  await page.goto('/settings');
  const owners = page.getByTestId('owner-map');
  await expect(owners.getByRole('heading', { name: 'GitHub owner map' })).toBeVisible();
  await expect(owners.locator('.target-row')).toHaveCount(0);

  await owners.getByRole('button', { name: 'Add an owner' }).click();
  const row = owners.locator('.target-row').first();
  await row.getByLabel('GitHub owner 1').fill('acme-corp');
  await row.getByLabel('Account for owner 1').selectOption('work');
  await owners.getByTestId('owner-map-save').click();
  await expect(owners.getByTestId('owner-map-message')).toHaveText('ACC saved the owner map.');
  const saved = (await (await request.get('/api/settings/accounts')).json()) as { ownerMap: Record<string, string> };
  expect(saved.ownerMap).toEqual({ 'acme-corp': 'work' });
  await bothSchemes(page, 'The owner map with a row');

  await row.getByRole('button', { name: /Remove owner/ }).click();
  await owners.getByTestId('owner-map-save').click();
  await expect(owners.getByTestId('owner-map-message')).toHaveText('ACC saved the owner map.');
  expect(((await (await request.get('/api/settings/accounts')).json()) as { ownerMap: Record<string, string> }).ownerMap).toEqual({});
});

test('The placeholder warning shows on Settings and Home only while a value that matters is still a placeholder', async ({ page, request }) => {
  await page.goto('/settings');
  await expect(page.getByTestId('placeholder-warning')).toHaveCount(0);
  await page.goto('/');
  await expect(page.getByTestId('placeholder-warning')).toHaveCount(0);

  await request.post('/__e2e/vertex-project', { data: { projectId: 'your-gcp-project' } });

  await page.goto('/settings');
  const settingsWarning = page.getByTestId('placeholder-warning');
  await expect(settingsWarning).toBeVisible();
  await expect(settingsWarning).toContainText('The Vertex project ID is still the placeholder your-gcp-project.');
  await expect(settingsWarning).toContainText('Fix a placeholder on the Settings page');
  await bothSchemes(page, 'The Settings page with the placeholder warning');

  await page.goto('/');
  const homeWarning = page.getByTestId('placeholder-warning');
  await expect(homeWarning).toBeVisible();
  await expect(homeWarning).toContainText('The Vertex project ID is still the placeholder your-gcp-project.');
  await bothSchemes(page, 'The Home page with the placeholder warning');

  await request.post('/__e2e/vertex-project', { data: { projectId: 'example-gcp-project' } });
  await page.reload();
  await expect(page.getByTestId('placeholder-warning')).toHaveCount(0);
});

test('Filling a login volume refuses while the account still has the placeholder login (milestone M23, upgrade safety)', async ({ request }) => {
  await request.put('/api/settings/accounts/personal', { data: { login: 'your-personal-login', name: 'Your Name', email: 'you@example.com' } });
  const preview = await (await request.post('/api/settings/github/volumes/personal/preview')).json();
  expect(preview.preview.problems.join(' ')).toMatch(/needs the real personal GitHub login/);
});
