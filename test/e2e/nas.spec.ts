// Browser tests for the NAS panel on the project page (spec section 6.11,
// items 8 to 10). The launcher runs the NAS commands in a fixture folder, so
// git really pushes and no test reaches a real NAS (see server.mjs, rule 16).
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { accounts, clearAlerts, expectAccessible, fixtureWorkspace, portOf } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';
const LABEL = 'Cellar NAS';

async function shoot(page: Page, target: Locator, name: string): Promise<void> {
  mkdirSync(SCREENS, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectAccessible(page, `${name} in ${scheme} mode`);
    if (!process.env.CI) await target.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

async function addNas(request: APIRequestContext, basePath: string): Promise<void> {
  const r = await request.post('/api/accounts', {
    data: { kind: 'nas', label: LABEL, host: 'cellar.example.invalid', user: 'builder', port: 22, basePath, commitName: 'Test Person', commitEmail: 'builder@example.invalid' },
  });
  expect(r.status(), await r.text()).toBe(201);
  const { id } = ((await r.json()) as { account: { id: string } }).account;
  await request.post(`/api/accounts/${id}/nas-key`, { data: {} });
  const check = (await (await request.get(`/api/accounts/${id}/host-key`)).json()) as { scanned: { fingerprint: string } };
  const trusted = await request.post(`/api/accounts/${id}/host-key`, { data: { fingerprint: check.scanned.fingerprint } });
  expect(trusted.ok(), await trusted.text()).toBeTruthy();
}

test('Dave puts a folder without git on the NAS, and later pushes a new commit', async ({ page, request, baseURL }) => {
  await clearAlerts(request);
  const workspace = fixtureWorkspace(portOf(baseURL));
  const dir = path.join(workspace, 'cellar-notes');
  const nas = path.join(path.dirname(workspace), 'nas', 'git');
  mkdirSync(dir, { recursive: true });
  mkdirSync(nas, { recursive: true });
  writeFileSync(path.join(dir, 'wine.md'), '# Wine\n');
  writeFileSync(path.join(dir, '.env'), 'TOKEN=abc\n');
  await addNas(request, nas);
  const input = { path: 'cellar-notes', vcAccountId: null, asanaAccountId: null };
  const plan = (await (await request.post('/api/projects/add/folder/preview', { data: input })).json()) as { preview: { planKey: string } };
  const added = await request.post('/api/projects/add/folder', { data: { ...input, planKey: plan.preview.planKey } });
  expect(added.status(), await added.text()).toBe(201);
  const { id } = ((await added.json()) as { result: { project: { id: number } } }).result.project;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  await page.goto(`/projects/${id}`);
  const panel = page.getByTestId('nas-panel');
  await expect(panel.getByLabel('Repo name on the NAS')).toHaveValue('cellar-notes');
  await panel.getByRole('button', { name: 'Show the NAS preview' }).click();
  const preview = panel.getByTestId('nas-link-preview');
  await expect(preview).toContainText('ACC commits 1 file');
  await expect(preview).toContainText('leaves out 1 file that may hold secrets');
  await preview.getByText('Show the 1 file in the first commit').click();
  await expect(preview.locator('.code-block').first()).toHaveText('wine.md');
  await shoot(page, panel, 'nas-link');
  // The choice shows its effect at once, and Dave can take it back.
  await preview.getByLabel('Commit the files that may hold secrets too').check();
  await expect(preview).toContainText('ACC commits 2 files');
  await preview.getByLabel('Commit the files that may hold secrets too').uncheck();
  await expect(preview).toContainText('ACC commits 1 file');
  await preview.getByRole('button', { name: 'Put this project on the NAS' }).click();
  await expect(panel.getByTestId('nas-result')).toContainText('ACC pushed "main" to the NAS.');
  const bare = path.join(nas, 'cellar-notes.git');
  expect(git(bare, 'ls-tree', '-r', '--name-only', 'main')).toBe('wine.md');

  await panel.getByRole('button', { name: 'Check for commits to push' }).click();
  await expect(panel.getByTestId('nas-up-to-date')).toContainText('already has every commit');

  // A new commit, and a repo that is gone from the NAS: ACC creates the folder again.
  writeFileSync(path.join(dir, 'cheese.md'), '# Cheese\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Add cheese');
  rmSync(bare, { recursive: true });
  await panel.getByRole('button', { name: 'Check for commits to push' }).click();
  const push = panel.getByTestId('nas-push-preview');
  await expect(push).toContainText('creates that folder as an empty git repo');
  await expect(push).toContainText('ACC pushes 2 commits');
  await push.getByText('Show the 2 commits').click();
  await expect(push).toContainText('Add cheese');
  await shoot(page, panel, 'nas-push');
  await push.getByRole('button', { name: 'Push main to the NAS' }).click();
  await expect(panel.getByTestId('nas-result')).toContainText('ACC pushed "main" to the NAS.');
  expect(git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['cheese.md', 'wine.md']);

  // The specs share one server, so this one puts it back as it was.
  const rm = (await (await request.post(`/api/projects/${id}/remove/preview`, { data: {} })).json()) as { preview: { planKey: string } };
  expect((await request.post(`/api/projects/${id}/remove`, { data: { planKey: rm.preview.planKey } })).ok()).toBeTruthy();
  const account = (await accounts(request)).find((a) => a.label === LABEL)!;
  const gone = (await (await request.get(`/api/accounts/${account.id}/removal`)).json()) as { planKey: string };
  const removed = await request.delete(`/api/accounts/${account.id}`, { data: { planKey: gone.planKey } });
  expect(removed.ok(), await removed.text()).toBeTruthy();
});
