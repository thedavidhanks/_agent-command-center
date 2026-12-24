// Browser tests for milestone M36b: the Add project page's "Model provider"
// choice (spec section 6.14, item 5), in both its Folder tab and its Git
// origin tab. Milestone M36a already covered the same three-way choice on
// the Settings page and on a project's own settings page (test/e2e/m36a.spec.ts).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expectAccessible, portOf, writeFixture } from './helpers.js';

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

/** Saves one panel in light and dark mode for design review. */
async function shootPanel(page: Page, panel: Locator, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  const unstick = await page.addStyleTag({ content: '.rail { position: static !important; }' });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(200);
    await panel.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await unstick.evaluate((el) => (el as Element).remove());
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

test('The Folder tab detects a provider the folder already names, and Dave can still pick another Vertex setup', async ({ page, request, baseURL }) => {
  const port = portOf(baseURL);
  writeFixture(port, 'vertex-fixture-folder', {
    'CLAUDE.md': '# Vertex fixture folder\n',
    '.claude/settings.json': JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-folder-project' } }),
  });

  await page.goto('/projects/add');
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Add a folder' }) });
  await expect(form.locator('legend', { hasText: 'Model provider' })).toBeVisible();

  const ownRadio = form.getByRole('radio', { name: 'The project\u2019s own setup' });
  const defaultRadio = form.getByRole('radio', { name: 'The default provider' });
  const vertexRadio = form.getByRole('radio', { name: 'Another Vertex setup' });

  // The tightened stack still gives each choice at least a 24x24px target (WCAG 2.2, 2.5.8).
  for (const radio of [ownRadio, defaultRadio, vertexRadio]) {
    const box = await radio.locator('xpath=..').boundingBox();
    expect(box!.width, 'A Model provider choice is narrower than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
    expect(box!.height, 'A Model provider choice is shorter than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  }

  await page.getByLabel('Folder path').fill('vertex-fixture-folder');
  await page.getByTestId('folder-preview').click();

  // The folder already names a Vertex project, so ACC starts on "own" and says so.
  await expect(ownRadio).toBeChecked();
  const summary = page.getByTestId('folder-summary');
  await expect(summary).toContainText("Sessions use the project's own Vertex setup.");
  await expect(form).toContainText('ANTHROPIC_VERTEX_PROJECT_ID');

  const previewPanel = page.getByTestId('folder-preview-panel');
  await bothSchemes(page, 'The Add project folder tab with a detected provider, collapsed');
  await shootPanel(page, previewPanel, 'm36b-folder-preview-collapsed');

  // Dave can still force the default provider or his own Vertex setup.
  await defaultRadio.focus();
  await expect(defaultRadio).toBeFocused();
  await page.keyboard.press(' ');
  await expect(defaultRadio).toBeChecked();
  await expect(summary).toContainText('Sessions use the default provider');

  await page.keyboard.press('ArrowDown');
  await expect(vertexRadio).toBeChecked();
  await expect(form.getByLabel('Vertex project')).toBeVisible();
  await form.getByLabel('Vertex project').fill('example-another-project');
  await form.getByLabel('Region').fill('us-east5');

  await bothSchemes(page, 'The Add project folder tab with Another Vertex setup open');
  await shootPanel(page, form, 'm36b-folder-vertex-open');

  await page.getByTestId('folder-preview').click();
  await expect(summary).toContainText('example-another-project');
  await expect(page.getByTestId('folder-facts').locator('dt').filter({ hasText: 'Model provider' })).toBeHidden();
  await page.getByTestId('folder-details').locator('summary').click();
  await expect(page.getByTestId('folder-facts').locator('dt').filter({ hasText: 'Model provider' })).toBeVisible();
});

test('The Git origin tab starts on the repo\u2019s own setup and lets Dave force a choice, with keyboard and axe checks', async ({ page }) => {
  await page.goto('/projects/add?tab=origin');
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Clone a git origin' }) });

  const ownRadio = form.getByRole('radio', { name: 'The project\u2019s own setup' });
  const defaultRadio = form.getByRole('radio', { name: 'The default provider' });
  const vertexRadio = form.getByRole('radio', { name: 'Another Vertex setup' });
  await expect(ownRadio).toBeChecked();

  await page.getByLabel('Clone URL').fill('https://github.com/octo-home/seed-notes.git');
  await page.getByTestId('clone-preview').click();
  const summary = page.getByTestId('clone-summary');
  await expect(summary).toContainText("Sessions use the project's own setup");

  await bothSchemes(page, 'The Add project git origin tab with the provider choice');
  await shootPanel(page, form, 'm36b-origin-choice');

  // Keyboard-only use of the three-way choice.
  await ownRadio.focus();
  await expect(ownRadio).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(defaultRadio).toBeFocused();
  await expect(defaultRadio).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(vertexRadio).toBeChecked();
  await expect(form.getByLabel('Vertex project')).toBeVisible();

  await page.getByTestId('clone-preview').click();
  await expect(summary).toContainText('Sessions use another Vertex setup');
  await page.getByTestId('clone-details').locator('summary').click();
  await expect(page.getByTestId('clone-facts').locator('dt').filter({ hasText: 'Model provider' })).toBeVisible();
});
