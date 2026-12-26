// Browser tests for milestone M36a: the Settings page's "Model provider"
// section for the default (spec section 6.14, item 2), and the Project
// settings page's three-way provider choice (spec section 6.14, item 1).
// The launcher seeds a real-looking default Vertex project ID (see
// server.mjs's /__e2e/vertex-project route), so this spec forces the
// placeholder back on where it needs to see it, and restores the seeded
// value afterward so other specs keep seeing what they expect.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expectAccessible, projectId } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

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
  const unstick = await page.addStyleTag({ content: '.rail { position: static !important; }' });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(200);
    await section.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await unstick.evaluate((el) => (el as Element).remove());
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

test.afterEach(async ({ request }) => {
  // Other specs expect the seeded, non-placeholder default Vertex project ID.
  await request.post('/__e2e/vertex-project', { data: { projectId: 'example-gcp-project' } });
});

test('Dave sees the placeholder warning on the default provider, then saves a real project ID and region', async ({ page, request }) => {
  await request.post('/__e2e/vertex-project', { data: { projectId: 'your-gcp-project' } });

  await page.goto('/settings');
  const section = page.getByTestId('provider-section');
  await expect(section.getByRole('heading', { name: 'Model provider' })).toBeVisible();
  await expect(section).toContainText('placeholder');
  // The placeholder tag sits next to the "Vertex project ID" label, not on its own row.
  const pidLabelRow = section.locator('.field-label-row').filter({ hasText: 'Vertex project ID' });
  await expect(pidLabelRow.getByText('placeholder', { exact: true })).toBeVisible();
  await shootSection(page, section, 'settings-model-provider-before');

  await section.getByLabel('Vertex project ID').fill('example-gcp-project');
  await section.getByLabel('Region').fill('us-east5');
  await section.getByTestId('provider-save').click();
  await expect(section.getByTestId('provider-message')).toContainText('ACC saved the default provider.');
  await expect(section).not.toContainText('placeholder');
  // A real saved project ID hides the "Default: your-gcp-project" hint, which only ever named the placeholder.
  await expect(section.getByText('Default: your-gcp-project')).toHaveCount(0);
  // The region keeps its hint, because "global" is a real value, not a placeholder.
  await expect(section.getByText('Default: global')).toBeVisible();
  await bothSchemes(page, 'The Settings page with the Model provider section');
  await shootSection(page, section, 'settings-model-provider-after');

  const saved = (await (await request.get('/api/settings/provider')).json()) as { projectId: string; region: string; source: string };
  expect(saved.projectId).toBe('example-gcp-project');
  expect(saved.region).toBe('us-east5');
  expect(saved.source).toBe('saved');
});

test('A project with no provider of its own shows "own setup" on its settings page, and the three choices are reachable from the keyboard', async ({
  page,
  request,
}) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/projects/${pid}/settings`);
  const section = page.getByTestId('account-section');
  await expect(section.getByRole('heading', { name: 'Accounts, provider, and remote' })).toBeVisible();

  const ownRadio = section.getByRole('radio', { name: "The project\u2019s own setup" });
  const defaultRadio = section.getByRole('radio', { name: 'The default provider' });
  const vertexRadio = section.getByRole('radio', { name: 'Another Vertex setup' });
  await expect(ownRadio).toBeChecked();
  await expect(section).toContainText('ACC found no provider named');

  // The tightened stack still gives each choice at least a 24x24px target (WCAG 2.2, 2.5.8).
  for (const radio of [ownRadio, defaultRadio, vertexRadio]) {
    const box = await radio.locator('xpath=..').boundingBox();
    expect(box!.width, 'A Model provider choice is narrower than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
    expect(box!.height, 'A Model provider choice is shorter than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  }

  await bothSchemes(page, 'The Project settings page with the Model provider choice');
  await shootSection(page, section, 'project-settings-provider');

  await defaultRadio.focus();
  await expect(defaultRadio).toBeFocused();
  await page.keyboard.press(' ');
  await expect(defaultRadio).toBeChecked();
  await expect(section).toContainText('This choice wins over the project\u2019s own files.');

  await page.keyboard.press('ArrowDown');
  await expect(vertexRadio).toBeChecked();
  await expect(section.getByLabel('Vertex project')).toBeVisible();

  // Leave the project back on its own setup, which is what other specs expect.
  await ownRadio.check();
  await section.getByRole('button', { name: 'Save the provider' }).click();
});
