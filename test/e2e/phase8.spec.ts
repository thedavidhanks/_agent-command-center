// Browser tests for the setup screen, the accounts, and the account pickers
// (Phase 8 spec sections 4 to 6 and 11).
//   1. The first tests answer the Phase 8 routes in the browser with
//      phase8-mocks.ts. They reach states that a real server rarely shows.
//   2. The tests under "On a fresh instance" each start the real server with
//      an empty data folder on port 4397 (see server.mjs, rule 14).
// ACC_SCREENS_DIR saves every state in light and dark mode.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AccountView } from '../../src/shared/account-model.js';
import type { SetupStatus } from '../../src/shared/setup.js';
import { accounts, asanaAccount, bitbucketAccount, ensureAccount, expectAccessible, fixtureWorkspace, homeAccount, officeAccount, portOf, projectId, projects, setAccounts } from './helpers.js';
import { account, freshState, mockPhase8, mockStatus, project, providerDone, readyState } from './phase8-mocks.js';

const SHOTS = process.env.ACC_SCREENS_DIR;
async function look(page: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(200);
    await expectAccessible(page, `${name} (${scheme})`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/p8-${name}-${scheme}.png`, fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}
const step = (page: Page, id: string) => page.getByTestId(`step-${id}`);
const press = (page: Page, name: RegExp | string) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();

test('A fresh instance shows only the setup screen, and Dave finishes it with one GitHub account and Later', async ({ page }) => {
  const s = await mockPhase8(page, freshState());
  await page.goto('/catalog');
  await expect(page.getByRole('heading', { name: 'Set up Agent Command Center' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
  // The header names the app as plain text, because it has no tabs (main spec section 6.16, item 10).
  await expect(page.getByRole('banner').getByText('Agent Command Center')).toBeVisible();
  await expect(page.getByRole('banner').getByRole('link')).toHaveCount(0);
  // Step 0 ran by itself. Later steps stay closed.
  await expect(step(page, 'system')).toContainText('Done');
  await expect(step(page, 'version-control').getByRole('link')).toHaveCount(0);
  await look(page, 'setup-01-system');

  await press(page, 'Continue to model provider');
  await expect(page.getByRole('heading', { name: 'Model provider', level: 2 })).toBeFocused();
  const pid = page.getByLabel('Vertex project ID');
  await expect(pid).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Continue to version control' })).toBeDisabled();
  await press(page, 'Save and check');
  await expect(pid).toBeFocused();
  await expect(page.getByText('Enter the ID of your own Vertex project.')).toBeVisible();
  await look(page, 'setup-02-provider-empty');
  // A ship-time placeholder counts as empty (section 4.2, item 4).
  await pid.fill('your-gcp-project');
  await press(page, 'Save and check');
  expect(s.writes).toEqual([]);
  await pid.fill('example-project');
  await press(page, 'Save and check');
  await expect(page.getByTestId('check-provider')).toContainText('claude-opus-5-5 answered');
  await look(page, 'setup-03-provider-done');

  await press(page, 'Continue to version control');
  const form = page.getByTestId('account-form-github');
  await press(page, 'Add the GitHub account');
  await expect(form.getByLabel('GitHub login')).toBeFocused();
  await form.getByLabel('GitHub login').fill('octo-club');
  await form.getByLabel('Commit name').fill('Test Person');
  await form.getByLabel('Commit email').fill('person@example.invalid');
  await form.getByLabel('Label').fill('Volunteer');
  await look(page, 'setup-04-vc-form');
  await form.getByLabel('Label').press('Enter');
  const card = page.getByTestId('account');
  await expect(card).toContainText('needs a sign-in');
  await expect(page.getByRole('button', { name: 'Continue to optional settings' })).toBeDisabled();
  // Before the sign-in, the page shows only what this stage needs, and nothing counts as failed.
  await expect(card.getByRole('button')).toHaveText([/Sign in to GitHub/, /Copy ACC.s shared login/, 'Edit', 'Remove']);
  await expect(page.getByText('Sign in to Volunteer before you can go on.')).toBeVisible();
  await expect(page.getByTestId('check-version-control')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Add another/ })).toHaveCount(0);
  await expect(card).not.toContainText('No project uses it');
  await look(page, 'setup-04b-vc-signin');
  await card.getByRole('button', { name: /Copy ACC.s shared login/ }).click();
  await look(page, 'setup-05-vc-fill');
  await card.getByRole('button', { name: 'Confirm: fill acc-gh-new1' }).click();
  await expect(card).toContainText('check passed');
  await expect(card.getByRole('button')).toHaveText(['Check now', 'Edit', 'Remove']);
  await expect(page.getByRole('button', { name: 'Add another GitHub account' })).toBeVisible();
  await expect(step(page, 'version-control')).toContainText('Done');
  await look(page, 'setup-06-vc-done');

  await press(page, 'Continue to optional settings');
  await page.getByTestId('optional-asana').getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByTestId('optional-asana')).toContainText('Skipped');
  await page.getByTestId('optional-phone-alerts').getByRole('button', { name: 'Set up' }).click();
  await look(page, 'setup-07-optional');
  await press(page, 'Skip the rest and continue');
  await expect(page.getByRole('heading', { name: 'First project' })).toBeVisible();
  expect(s.skipped).toHaveLength(4);
  await expect(step(page, 'optional')).toContainText('Skipped');
  await look(page, 'setup-08-first-project');

  await press(page, 'Later');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await expect(page.getByTestId('setup-banner')).toHaveCount(0);
});

test('Values from the private defaults file are marked and stay unsaved until Dave confirms them', async ({ page }) => {
  const s = await mockPhase8(
    page,
    freshState({
      prefillProvider: { projectId: 'example-project', region: 'us-east5', source: 'private-defaults' },
      prefillAccounts: [
        { key: 'a', kind: 'github', label: 'Personal', fields: { login: 'octo-home', commitName: 'Test Person', commitEmail: 'home@example.invalid' } },
        { key: 'b', kind: 'github', label: 'Work', fields: { login: 'octo-office', commitName: 'Test Person', commitEmail: 'you@example.com' } },
      ],
    }),
  );
  await page.goto('/setup?step=provider');
  await expect(page.getByLabel('Vertex project ID')).toHaveValue('example-project');
  await expect(page.getByLabel('Region')).toHaveValue('us-east5');
  await expect(page.getByText('From your private defaults file')).toHaveCount(2);
  expect(s.writes).toEqual([]);
  await look(page, 'setup-09-prefill-provider');
  await press(page, 'Save and check');
  await expect(page.getByTestId('check-provider')).toContainText('answered');
  await expect(page.getByText('From your private defaults file')).toHaveCount(0);
  await press(page, 'Continue to version control');
  const forms = page.getByTestId('account-form-github');
  await expect(forms).toHaveCount(2);
  await expect(forms.first().getByLabel('GitHub login')).toHaveValue('octo-home');
  // A placeholder in the file counts as empty.
  await expect(forms.nth(1).getByLabel('Commit email')).toHaveValue('');
  await look(page, 'setup-10-prefill-accounts');
  await forms.first().getByRole('button', { name: 'Confirm and add the GitHub account' }).click();
  await expect(forms).toHaveCount(1);
  await expect(page.getByTestId('account')).toContainText('Personal');
  expect(s.writes.map((w) => w.path)).toEqual(['/api/settings/provider', '/api/accounts']);
});

test('A failed system check names its fix, blocks the next step, and passes after a new run', async ({ page }) => {
  const s = await mockPhase8(
    page,
    freshState({ results: { docker: { message: 'ACC could not reach the Docker socket.', fix: 'Start Docker Desktop and wait until it says that it is running.' } } }),
  );
  await page.goto('/');
  const docker = page.getByTestId('check-docker');
  await expect(docker).toContainText('How to fix it: Start Docker Desktop');
  await expect(step(page, 'system')).toContainText('Failed');
  await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeDisabled();
  await look(page, 'setup-11-system-failed');
  delete s.results.docker;
  await press(page, 'Run these checks again');
  await expect(docker).toContainText('Passed');
  await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeEnabled();
});

test('The agent base image shows as in progress while ACC builds it, and the page goes on by itself when it is done', async ({ page }) => {
  const s = await mockPhase8(page, freshState({ building: true }));
  await page.goto('/setup');
  const image = page.getByTestId('check-runner-image');
  await expect(image).toContainText('Checking');
  await expect(image).toContainText('This takes a few minutes.');
  await expect(step(page, 'system')).toContainText('Checking');
  await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeDisabled();
  await look(page, 'setup-12-building');
  // The terminal needs the image, so Settings keeps its button off too.
  await page.goto('/settings');
  await expect(page.getByTestId('signin-terminal')).toBeDisabled();
  await page.goto('/setup');
  await expect(image).toContainText('Checking');
  s.building = false;
  await expect(image).toContainText('Passed', { timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeEnabled();
});

test('Dave adds a NAS account with its key and host key, and it is enough to go on', async ({ page }) => {
  await mockPhase8(page, providerDone());
  await page.goto('/setup?step=version-control');
  await page.getByRole('tab', { name: 'NAS' }).click();
  const form = page.getByTestId('account-form-nas');
  await form.getByLabel('Host').fill('nas.example.invalid');
  await form.getByLabel('SSH user').fill('builder');
  await form.getByLabel('Base path').fill('volume1/git');
  await form.getByLabel('Commit name').fill('Test Person');
  await form.getByLabel('Commit email').fill('person@example.invalid');
  await press(page, 'Add the NAS account');
  await expect(form.getByText('Enter a full path that starts with a slash.')).toBeVisible();
  await form.getByLabel('Base path').fill('/volume1/git');
  await press(page, 'Add the NAS account');
  await press(page, 'Generate the key');
  await expect(page.getByLabel('Public key', { exact: true })).toContainText('ssh-ed25519');
  await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);
  await press(page, 'Read the host key');
  await expect(page.getByText('The NAS shows ssh-ed25519 SHA256:example.')).toBeVisible();
  await look(page, 'setup-13-nas');
  await press(page, 'Trust this key');
  await expect(page.getByText('ACC now trusts the NAS host key')).toBeVisible();
  await press(page, 'Check now');
  await expect(page.getByRole('button', { name: 'Continue to optional settings' })).toBeEnabled();
});

test('The first project step clones a repo with the suggested account and lands on Home', async ({ page }) => {
  const s = await mockPhase8(
    page,
    readyState({
      complete: false,
      suggested: 'gh2',
      accounts: [
        account({ id: 'gh1', kind: 'github', identifier: 'octo-home', label: 'Personal' }),
        account({ id: 'gh2', kind: 'github', identifier: 'octo-club', label: 'Volunteer' }),
        account({ id: 'bb1', kind: 'bitbucket', identifier: 'octo-bb', settings: { email: 'a@example.invalid', workspace: 'example-team', projectKey: null } }),
      ],
    }),
  );
  await page.goto('/setup?step=first-project');
  await page.getByRole('tab', { name: /^Repo/ }).click();
  const picker = page.getByRole('combobox', { name: 'Version control account' });
  await expect(picker.locator('option')).toHaveText(['None', 'Personal (GitHub)', 'Volunteer (GitHub)', 'octo-bb (Bitbucket)']);
  await page.getByLabel('Clone URL').fill('https://github.com/octo-club/trip-notes.git');
  await expect(picker.locator('option')).toHaveText(['None', 'Personal (GitHub)', 'Volunteer (GitHub)']);
  await page.getByTestId('clone-preview').click();
  await expect(picker).toHaveValue('gh2');
  await expect(page.getByTestId('suggested-account')).toContainText('ACC suggests Volunteer');
  await look(page, 'setup-14-clone');
  await page.getByTestId('clone-confirm').click();
  await page.getByTestId('finish-setup').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Needs you');
  await page.goto('/projects');
  await expect(page.getByTestId('project-row')).toContainText('Volunteer (GitHub)');
  expect(s.writes.find((w) => w.path === '/api/projects/add/clone')?.body).toMatchObject({ vcAccountId: 'gh2', asanaAccountId: null });
  expect(s.complete).toBe(true);
});

test('Settings groups the accounts by kind and refuses to remove one that a project uses', async ({ page }) => {
  await mockPhase8(
    page,
    readyState({
      accounts: [
        account({ id: 'gh1', kind: 'github', identifier: 'octo-home', label: 'Personal', projects: [{ id: 1, name: 'trip-notes' }] }),
        account({
          id: 'gh2', kind: 'github', identifier: 'octo-club', label: 'Volunteer',
          lastCheck: { ok: false, at: '2026-12-25T09:30:00.000Z', message: 'GitHub refused the token of octo-club. Sign in again in a terminal.' },
        }),
        account({ id: 'gh3', kind: 'github', identifier: 'octo-lab' }),
        account({ id: 'as1', kind: 'asana', identifier: '1001', settings: { workspaceGid: '1001', workspaceName: 'Example University' }, displayName: 'Example University' }),
      ],
      ownerMap: { 'octo-club': 'gh2' },
    }),
  );
  await page.goto('/settings#accounts');
  const github = page.getByTestId('accounts-github');
  await expect(github.getByTestId('account')).toHaveCount(3);
  await expect(github.getByRole('heading', { name: 'octo-lab' })).toBeVisible();
  await expect(github.getByRole('listitem', { name: 'Personal' })).toContainText('Used by 1 project');
  await look(page, 'settings-accounts');

  await github.getByRole('button', { name: 'Remove Personal' }).click();
  const box = page.getByTestId('account-remove');
  await expect(box).toBeFocused();
  await expect(box).toContainText('1 project uses this account: trip-notes.');
  await expect(box.getByRole('button', { name: /Confirm/ })).toBeDisabled();
  await look(page, 'settings-remove-refused');
  await box.getByRole('button', { name: 'Cancel' }).click();
  await expect(github.getByRole('button', { name: 'Remove Personal' })).toBeFocused();

  // A label can be cleared, and a label that another account of the kind has is refused.
  await github.getByRole('button', { name: /details of Volunteer/ }).click();
  const form = page.getByTestId('account-form-github');
  await form.getByLabel('Label').fill('personal');
  await press(page, 'Save the account');
  await expect(form.getByText('Another GitHub account already has the label Personal.')).toBeVisible();
  await form.getByLabel('Label').fill('');
  await press(page, 'Save the account');
  await expect(github.getByRole('heading', { name: 'octo-club' })).toBeVisible();

  await github.getByRole('button', { name: 'Remove octo-lab' }).click();
  await press(page, 'Confirm: remove octo-lab (GitHub)');
  await expect(github.getByTestId('account')).toHaveCount(2);
  await expect(page.getByTestId('owner-map').getByLabel('Account for owner 1')).toHaveValue('gh2');
});

test('An Asana account asks for its workspace and never shows the token again', async ({ page }) => {
  await mockPhase8(page, readyState());
  await page.goto('/settings#accounts');
  const asana = page.getByTestId('accounts-asana');
  await asana.getByRole('button', { name: 'Add an Asana account' }).click();
  await asana.getByLabel('Personal access token').fill('asana-e2e-token');
  await asana.getByRole('button', { name: 'Add the Asana account' }).click();
  await asana.getByLabel('Asana workspace').selectOption({ label: 'Example Club' });
  await expect(asana.getByRole('heading', { name: 'Example Club' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('asana-e2e-token');
});

test('A check that fails later shows a banner on every page, and a blocked add links to the step that fixes it', async ({ page }) => {
  await mockPhase8(
    page,
    readyState({
      results: { provider: { message: 'The Google sign-in does not work.', fix: 'Open a terminal and sign in to Google.' } },
      projects: [project({ vcAccountId: 'gh1' })],
    }),
  );
  await page.goto('/');
  const banner = page.getByTestId('setup-banner');
  await expect(banner).toContainText('Setup needs attention');
  await expect(banner).toContainText('The Google sign-in does not work.');
  await look(page, 'banner-home');
  await page.goto('/projects');
  await expect(banner).toBeVisible();
  await expect(page.getByTestId('project-row')).toContainText('Personal (GitHub)');
  await page.goto('/projects/add?tab=origin');
  await expect(banner).toBeVisible();
  await page.getByLabel('Clone URL').fill('https://github.com/octo-club/trip-notes.git');
  await page.getByTestId('clone-preview').click();
  await page.getByTestId('clone-confirm').click();
  const refused = page.getByTestId('not-ready');
  await expect(refused).toContainText('Model provider. The Google sign-in does not work.');
  await look(page, 'add-not-ready');
  await refused.getByRole('link', { name: 'Fix it in the Model provider step' }).click();
  await expect(page).toHaveURL(/\/setup\?step=provider/);
  await expect(page.getByRole('heading', { name: 'Model provider', level: 2 })).toBeVisible();
});

test('"Run setup again" opens the setup screen without a write, and Close setup goes back', async ({ page }) => {
  const s = await mockPhase8(page, readyState());
  await page.goto('/settings');
  await page.getByTestId('run-setup').click();
  await expect(page.getByRole('heading', { name: 'Setup', level: 1 })).toBeVisible();
  await expect(step(page, 'system')).toContainText('Done');
  await look(page, 'setup-15-again');
  expect(s.writes).toEqual([]);
  await page.getByRole('link', { name: 'Close setup' }).click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
});

test('During setup, Settings shows only the sections that a step links to', async ({ page }) => {
  await mockPhase8(page, freshState());
  await page.goto('/setup?step=provider');
  await page.getByRole('link', { name: 'Change the default model' }).click();
  await expect(page.getByTestId('models-section')).toBeVisible();
  await expect(page.getByTestId('accounts-section')).toBeVisible();
  await expect(page.getByRole('heading', { name: /judge/i })).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to setup' }).click();
  await expect(page.getByRole('heading', { name: 'Set up Agent Command Center' })).toBeVisible();
});

test('New project has no remote choice: the account decides it, and Dave can add one in place', async ({ page }) => {
  await mockPhase8(page, readyState());
  await page.goto('/projects/new');
  // The only account starts picked, and the list has no "None" (Phase 8 spec section 2, item 15).
  const picker = page.getByRole('combobox', { name: 'Version control account' });
  await expect(picker).toHaveValue('gh1');
  await expect(picker.locator('option')).toHaveText(['Personal (GitHub)']);
  await expect(page.getByRole('group', { name: 'Remote' })).toHaveCount(0);
  await expect(page.getByTestId('vc-picker')).toContainText('ACC creates a private GitHub repo under octo-home');
  await press(page, 'Add an account for version control');
  const add = page.getByTestId('vc-picker-add');
  await add.getByRole('radio', { name: 'Bitbucket' }).check();
  await add.getByLabel('Atlassian account email').fill('builder@example.invalid');
  await add.getByLabel('API token').fill('bb-e2e-token');
  await add.getByLabel('Workspace').fill('example-team');
  await add.getByLabel('Commit name').fill('Test Person');
  await add.getByLabel('Commit email').fill('builder@example.invalid');
  await look(page, 'new-project-add-account');
  // Enter in the inner form saves the account. It must not submit the project form around it.
  await add.getByLabel('Commit email').press('Enter');
  await expect(picker.locator('option:checked')).toHaveText('octo-bb (Bitbucket)');
  await expect(picker.locator('optgroup')).toHaveCount(2);
  await expect(page.getByTestId('vc-picker-created')).toContainText('check passed');
  await expect(page.getByTestId('creation-preview')).toHaveCount(0);
});

const NARROW: { name: string; path: string; ready: boolean }[] = [
  { name: 'system', path: '/setup?step=system', ready: false },
  { name: 'provider', path: '/setup?step=provider', ready: false },
  { name: 'version-control', path: '/setup?step=version-control', ready: false },
  { name: 'optional', path: '/setup?step=optional', ready: true },
  { name: 'first-project', path: '/setup?step=first-project', ready: true },
  { name: 'settings', path: '/settings#accounts', ready: true },
  { name: 'new-project', path: '/projects/new', ready: true },
];
for (const n of NARROW) {
  test(`The ${n.name} page fits a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockPhase8(page, n.ready ? readyState() : providerDone());
    await page.goto(n.path);
    const step = /step=(.*)/.exec(n.path)?.[1];
    await (step ? page.getByTestId(`setup-${step}`) : page.getByRole('heading', { level: 1 })).waitFor();
    await look(page, `phone-${n.name}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}

test('A slow status answer does not undo a check that finished after it', async ({ page }) => {
  await mockPhase8(page, providerDone());
  let checked!: () => void;
  const checkDone = new Promise<void>((r) => (checked = r));
  let held = 0;
  // The second read starts before the check, and its answer arrives after the check's.
  await page.route('**/api/setup/status', async (route) => {
    if (++held !== 2) return route.fallback();
    const fresh = freshState();
    await checkDone;
    await page.waitForTimeout(200);
    return route.fulfill({ json: mockStatus(fresh) });
  });
  page.on('response', (r) => {
    if (r.url().endsWith('/api/setup/check')) checked();
  });
  await page.goto('/setup?step=provider');
  await expect(page.getByTestId('setup-provider')).toBeVisible();
  await expect.poll(() => held).toBeGreaterThan(2);
  await expect(step(page, 'system')).toContainText('Done');
  await expect(page.getByTestId('setup-provider')).toBeVisible();
});

test('A project whose remote moved to another host says why its account no longer fits', async ({ page, request, baseURL }) => {
  const pid = await projectId(request, 'climbing-log');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path.join(fixtureWorkspace(portOf(baseURL)), 'climbing-log') });
  await setAccounts(request, pid, { vcAccountId: (await homeAccount(request)).id });
  const team = await bitbucketAccount(request);
  git('remote', 'add', 'origin', 'https://bitbucket.org/example-team/climbing-log.git');
  try {
    await request.post('/__e2e/index');
    await page.goto(`/projects/${pid}`);
    const problem = page.getByTestId('account-problem');
    await expect(problem).toContainText('it needs a Bitbucket account');
    await look(page, 'project-account-problem');
    await problem.getByRole('link', { name: 'Pick another account' }).click();
    const picker = page.getByRole('combobox', { name: 'Version control account' });
    await expect(picker).toBeFocused();
    await expect(problem).toContainText('its agents get no login and no commit identity');
    await look(page, 'project-settings-account-problem');
    await picker.selectOption(team.id);
    await expect(problem).toHaveCount(0);
    await press(page, 'Save the accounts');
    await expect(page.getByTestId('project-accounts')).toContainText('This project now uses Team repos (Bitbucket)');
    await page.goto(`/projects/${pid}`);
    await expect(page.getByRole('heading', { level: 1, name: 'climbing-log' })).toBeVisible();
    await expect(problem).toHaveCount(0);
  } finally {
    git('remote', 'remove', 'origin');
    await request.post('/__e2e/index');
    await setAccounts(request, pid, { vcAccountId: null });
  }
});

test.describe('On a fresh instance', () => {
  const PORT = 4397;
  test.use({ baseURL: `http://127.0.0.1:${PORT}` });
  let server: ChildProcess | null = null;

  /** Starts the real server with an empty data folder, no account, and no project. */
  async function start(privateDefaults?: object): Promise<void> {
    let log = '';
    const child = spawn(process.execPath, ['test/e2e/server.mjs'], {
      env: { ...process.env, ACC_E2E_PORT: String(PORT), ACC_E2E_FRESH: '1', ACC_E2E_PRIVATE_DEFAULTS: privateDefaults ? JSON.stringify(privateDefaults) : '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server = child;
    await new Promise<void>((resolve, reject) => {
      const read = (d: Buffer) => {
        log += d.toString();
        if (log.includes('ACC e2e server on')) resolve();
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', (code) => reject(new Error(`The fresh server stopped with exit code ${code}. ${log}`)));
    });
  }
  test.afterEach(async () => {
    const child = server;
    server = null;
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await gone;
  });

  const status = async (request: APIRequestContext) => (await (await request.get('/api/setup/status')).json()) as SetupStatus;
  const probes = async (request: APIRequestContext) =>
    ((await (await request.get('/__e2e/calls')).json()) as { calls: { kind: string; projectId?: string }[] }).calls.filter((c) => c.kind === 'model-probe');

  /** Finishes setup through the API with the home account, for tests about later pages. */
  async function finish(request: APIRequestContext): Promise<AccountView> {
    expect((await request.put('/api/settings/provider', { data: { kind: 'vertex', projectId: 'example-project', region: 'global' } })).ok()).toBeTruthy();
    const home = await ensureAccount(request, { kind: 'github', label: 'Personal', login: 'octo-home', commitName: 'Test Person', commitEmail: 'home@example.invalid' });
    const { planKey } = (await (await request.get(`/api/accounts/${home.id}/fill`)).json()) as { planKey: string };
    expect((await request.post(`/api/accounts/${home.id}/fill`, { data: { planKey } })).ok()).toBeTruthy();
    const done = await request.post('/api/setup/complete');
    expect(done.ok(), await done.text()).toBeTruthy();
    return home;
  }

  /** Passes the system and provider steps in the page. */
  async function toVersionControl(page: Page): Promise<void> {
    await page.goto('/');
    await press(page, 'Continue to model provider');
    await page.getByLabel('Vertex project ID').fill('example-project');
    await press(page, 'Save and check');
    await press(page, 'Continue to version control');
  }

  test('Every page shows only the setup screen, and every route that adds a project answers 409', async ({ page, request }) => {
    await start();
    // The routes refuse even before any page asked for a check.
    for (const url of ['/api/projects/add/folder', '/api/projects/add/clone', '/api/creation']) {
      const r = await request.post(url, { data: {} });
      expect([url, r.status()]).toEqual([url, 409]);
      const body = (await r.json()) as { code: string; failing: { id: string }[] };
      expect(body.code).toBe('setup-not-ready');
      expect(body.failing.map((c) => c.id)).toEqual(['provider', 'version-control']);
    }
    expect((await request.post('/api/setup/complete')).status()).toBe(409);
    expect(await projects(request)).toEqual([]);
    for (const url of ['/', '/catalog', '/projects/new', '/projects/add', '/projects/1', '/tasks/1', '/review', '/conversations', '/no-such-page', '/setup']) {
      await page.goto(url);
      await expect(page.getByRole('heading', { level: 1 }), url).toHaveText('Set up Agent Command Center');
      await expect(page.getByRole('navigation', { name: 'Main' }), url).toHaveCount(0);
    }
    // The adds above ran the version control check, but Dave has not reached that step.
    await expect(step(page, 'version-control')).toContainText('Not yet');
    await look(page, 'real-setup-provider');
    await page.setViewportSize({ width: 390, height: 844 });
    await look(page, 'real-setup-provider-phone');
    expect(await probes(request)).toEqual([]);
  });

  test('ACC builds the agent base image and lets Dave go on when it is ready', async ({ page, request }) => {
    await start();
    await request.post('/__e2e/setup', { data: { image: 'missing' } });
    await page.goto('/');
    await expect(step(page, 'system')).toContainText('Checking');
    await expect(page.getByTestId('check-runner-image')).toContainText('ACC is building the image');
    await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeDisabled();
    await look(page, 'real-setup-building');
    await request.post('/__e2e/setup', { data: { image: 'ready' } });
    await expect(page.getByRole('button', { name: 'Continue to model provider' })).toBeEnabled();
  });

  test('A value from the private defaults file is not saved until Dave confirms it', async ({ page, request }) => {
    await start({
      vertexProjectId: 'defaults-project',
      accounts: [{ kind: 'github', label: 'Volunteer', login: 'octo-home', commitName: 'Test Person', commitEmail: 'home@example.invalid' }],
    });
    await page.goto('/');
    await press(page, 'Continue to model provider');
    await expect(page.getByLabel('Vertex project ID')).toHaveValue('defaults-project');
    await expect(page.getByText('From your private defaults file').first()).toBeVisible();
    // A check without a save must not use the value.
    await request.post('/api/setup/check', { data: { checks: ['provider'] } });
    expect((await status(request)).checks.find((c) => c.id === 'provider')!.state).toBe('fail');
    expect((await status(request)).prefill.provider).toMatchObject({ projectId: 'defaults-project', source: 'private-defaults' });
    expect(await probes(request)).toEqual([]);

    await press(page, 'Save and check');
    await expect(page.getByTestId('check-provider')).toContainText('Passed');
    expect((await status(request)).prefill.provider).toBeNull();
    expect((await probes(request)).map((c) => c.projectId)).toEqual(['defaults-project']);

    await press(page, 'Continue to version control');
    const form = page.getByTestId('account-form-github');
    await expect(form.getByLabel('GitHub login')).toHaveValue('octo-home');
    await expect(form.getByLabel('Label')).toHaveValue('Volunteer');
    await look(page, 'real-setup-prefill');
    expect(await accounts(request)).toEqual([]);
    await press(page, 'Confirm and add the GitHub account');
    await expect(page.getByTestId('account')).toContainText('Volunteer');
    expect((await accounts(request)).map((a) => [a.label, a.identifier])).toEqual([['Volunteer', 'octo-home']]);
    expect((await status(request)).prefill.accounts).toEqual([]);
  });

  const only: Record<'GitHub' | 'Bitbucket' | 'NAS', (page: Page, request: APIRequestContext) => Promise<void>> = {
    GitHub: async (page) => {
      const form = page.getByTestId('account-form-github');
      await form.getByLabel('GitHub login').fill('octo-home');
      await form.getByLabel('Commit name').fill('Test Person');
      await form.getByLabel('Commit email').fill('home@example.invalid');
      await press(page, 'Add the GitHub account');
      await page.getByTestId('account').getByRole('button', { name: 'Copy ACC\u2019s shared login' }).click();
      await look(page, 'real-setup-github-fill');
      await page.getByRole('button', { name: /^Confirm: fill/ }).click();
    },
    Bitbucket: async (page) => {
      await page.getByRole('tab', { name: 'Bitbucket' }).click();
      const form = page.getByTestId('account-form-bitbucket');
      await form.getByLabel('Atlassian account email').fill('builder@example.invalid');
      await form.getByLabel('API token').fill('bb-e2e-good-token');
      await form.getByLabel('Workspace').fill('example-team');
      await form.getByLabel('Commit name').fill('Test Person');
      await form.getByLabel('Commit email').fill('builder@example.invalid');
      await press(page, 'Add the Bitbucket account');
    },
    NAS: async (page, request) => {
      await request.post('/__e2e/fakes', { data: { sshTest: 'ok' } });
      await page.getByRole('tab', { name: 'NAS' }).click();
      const form = page.getByTestId('account-form-nas');
      await form.getByLabel('Host').fill('nas.example.invalid');
      await form.getByLabel('SSH user').fill('builder');
      await form.getByLabel('Base path').fill('/volume1/git');
      await form.getByLabel('Commit name').fill('Test Person');
      await form.getByLabel('Commit email').fill('builder@example.invalid');
      await press(page, 'Add the NAS account');
      await press(page, 'Generate the key');
      await press(page, 'Read the host key');
      await look(page, 'real-setup-nas');
      await press(page, 'Trust this key');
      await press(page, 'Check now');
    },
  };
  for (const [kind, add] of Object.entries(only)) {
    test(`Dave finishes setup with only a ${kind} account and Later, and a reload stays on Home`, async ({ page, request }) => {
      await start();
      await toVersionControl(page);
      await add(page, request);
      await expect(page.getByTestId('account').locator('.tag').first()).toHaveText('check passed');
      expect((await accounts(request)).map((a) => a.kind)).toEqual([kind.toLowerCase()]);
      await press(page, 'Continue to optional settings');
      await press(page, 'Skip all and continue');
      await expect(page.getByTestId('setup-first-project')).toBeVisible();
      await look(page, `real-setup-first-project-${kind.toLowerCase()}`);
      await press(page, 'Later');
      await expect(page).toHaveURL(/\/$/);
      await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
      await page.reload();
      await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
      await expect(page).toHaveURL(/\/$/);
      await expect(page.getByTestId('setup-banner')).toHaveCount(0);
      expect(await status(request)).toMatchObject({ complete: true, ready: true });
      await look(page, 'real-home');
    });
  }

  test('Dave adds a second and a third GitHub account, picks one for a project, and cannot remove it while the project uses it', async ({ page, request }) => {
    await start();
    const home = await finish(request);
    await page.goto('/settings#accounts');
    const github = page.getByTestId('accounts-github');
    const add = async (login: string, label: string) => {
      await press(page, 'Add another GitHub account');
      const form = page.getByTestId('account-form-github');
      await form.getByLabel('GitHub login').fill(login);
      await form.getByLabel('Commit name').fill('Test Person');
      await form.getByLabel('Commit email').fill('person@example.invalid');
      await form.getByLabel('Label').fill(label);
      await press(page, 'Add the GitHub account');
    };
    await add('octo-office', 'Volunteer');
    await expect(github.getByRole('listitem', { name: 'Volunteer', exact: true })).toContainText('octo-office');
    await add('octo-lab', '');
    await expect(github.getByRole('listitem', { name: 'octo-lab', exact: true })).toBeVisible();
    // A label is unique within its kind, whatever its case.
    await press(page, 'Add another GitHub account');
    const form = page.getByTestId('account-form-github');
    await form.getByLabel('GitHub login').fill('octo-other');
    await form.getByLabel('Label').fill('volunteer');
    await press(page, 'Add the GitHub account');
    await expect(form).toContainText('already has the label Volunteer');
    await press(page, 'Cancel');
    expect((await accounts(request)).map((a) => a.displayName).sort()).toEqual(['Personal', 'Volunteer', 'octo-lab']);

    // The add form suggests the account whose login owns the remote.
    await page.goto('/projects/add');
    await page.getByLabel('Folder path').fill('garden-planner');
    await page.getByTestId('folder-preview').click();
    const picker = page.getByRole('combobox', { name: 'Version control account' });
    await expect(picker).toHaveValue(home.id);
    await expect(picker.locator('option')).toHaveText(['None', 'octo-lab (GitHub)', 'Personal (GitHub)', 'Volunteer (GitHub)']);
    await look(page, 'real-add-project');
    await page.setViewportSize({ width: 390, height: 844 });
    await look(page, 'real-add-project-phone');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('folder-confirm').click();
    await expect(page.getByTestId('add-result')).toContainText('ACC added garden-planner.');

    await page.goto('/settings#accounts');
    const mine = github.getByRole('listitem', { name: 'Personal', exact: true });
    await expect(mine).toContainText('Used by 1 project');
    await mine.getByRole('button', { name: 'Remove Personal' }).click();
    const plan = mine.getByTestId('account-remove');
    await expect(plan).toContainText('garden-planner');
    await expect(plan.getByRole('button', { name: /^Confirm/ })).toBeDisabled();
    await look(page, 'real-settings-remove-refused');
    const { planKey } = (await (await request.get(`/api/accounts/${home.id}/removal`)).json()) as { planKey: string };
    const refused = await request.delete(`/api/accounts/${home.id}`, { data: { planKey } });
    expect(refused.status()).toBe(409);
    expect(await refused.text()).toContain('garden-planner');

    // An account that no project uses goes after its preview.
    await plan.getByRole('button', { name: 'Cancel' }).click();
    await github.getByRole('button', { name: 'Remove octo-lab' }).click();
    await page.getByRole('button', { name: /^Confirm: remove octo-lab/ }).click();
    await expect(github.getByRole('listitem', { name: 'octo-lab', exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await look(page, 'real-settings-phone');
  });

  test('The pickers offer only accounts that fit the remote, and the server refuses another kind', async ({ page, request }) => {
    await start();
    const home = await finish(request);
    const office = await officeAccount(request);
    const team = await bitbucketAccount(request);
    const asana = await asanaAccount(request);
    const planned = await request.post('/api/projects/add/folder/preview', { data: { path: 'garden-planner', vcAccountId: team.id, asanaAccountId: null } });
    expect(((await planned.json()) as { preview: { problems: string[] } }).preview.problems.join(' ')).toContain('needs a GitHub account');

    await page.goto('/projects/add');
    await page.getByLabel('Folder path').fill('garden-planner');
    await page.getByTestId('folder-preview').click();
    await expect(page.getByRole('combobox', { name: 'Version control account' })).toHaveValue(home.id);
    await page.getByTestId('folder-confirm').click();
    await expect(page.getByTestId('add-result')).toBeVisible();
    const pid = await projectId(request, 'garden-planner');
    const wrong = await request.put(`/api/projects/${pid}/accounts`, { data: { vcAccountId: team.id } });
    expect(wrong.ok()).toBe(false);
    expect(await wrong.text()).toContain('needs a GitHub account');

    await page.goto(`/projects/${pid}/settings`);
    const picker = page.getByRole('combobox', { name: 'Version control account' });
    await expect(picker.locator('option')).toHaveText(['None', 'octo-office (GitHub)', 'Personal (GitHub)']);
    await picker.selectOption(office.id);
    await page.getByRole('combobox', { name: 'Asana account' }).selectOption(asana.id);
    await press(page, 'Save the accounts');
    await expect(page.getByTestId('project-accounts')).toContainText('This project now uses octo-office (GitHub) and Office tasks (Asana).');

    // A host that ACC doesn't know takes any account.
    await page.goto('/projects/add?tab=origin');
    await page.getByLabel('Clone URL').fill('https://git.example.invalid/team/tool.git');
    await expect(picker.locator('option')).toHaveText(['None', 'octo-office (GitHub)', 'Personal (GitHub)', 'Team repos (Bitbucket)']);

    // The owner in the URL picks the account at once, before any preview (section 2, item 14).
    const url = page.getByLabel('Clone URL');
    await url.fill('https://github.com/Octo-Office/tool');
    await expect(picker).toHaveValue(office.id);
    // Another owner drops that choice, and the form offers to add an account for the owner.
    await url.fill('https://github.com/octo-nobody/tool');
    await expect(picker).toHaveValue('');
    await expect(page.getByTestId('missing-account')).toContainText('octo-nobody');
    await page.getByRole('button', { name: 'Add an account for version control' }).click();
    await expect(page.getByTestId('vc-picker-add').getByLabel('GitHub login')).toHaveValue('octo-nobody');
    // An account that Dave picks after the URL stays through the preview.
    await url.fill('https://github.com/octo-office/tool');
    await expect(picker).toHaveValue(office.id);
    await picker.selectOption('');
    await page.getByTestId('clone-preview').click();
    await expect(page.getByTestId('clone-summary')).toBeVisible();
    await expect(picker).toHaveValue('');
  });

  test('A sign-in that fails later shows the banner on every page and blocks a new project until it works again', async ({ page, request }) => {
    await start();
    await finish(request);
    await request.post('/__e2e/setup', { data: { probe: false } });
    await request.post('/api/setup/check', { data: { checks: ['provider'] } });
    for (const url of ['/', '/settings', '/catalog']) {
      await page.goto(url);
      await expect(page.getByTestId('setup-banner')).toContainText('Model provider');
    }
    await look(page, 'real-banner');
    await page.goto('/projects/add');
    await page.getByLabel('Folder path').fill('garden-planner');
    await page.getByTestId('folder-preview').click();
    await page.getByTestId('folder-confirm').click();
    await page.getByTestId('not-ready').getByRole('link').click();
    await expect(page.getByTestId('setup-provider')).toBeVisible();
    await request.post('/__e2e/setup', { data: { probe: true } });
    await page.getByRole('button', { name: /^(Save and check|Check again|Run this check again)/ }).first().click();
    await expect(page.getByTestId('check-provider')).toContainText('Passed');
    await page.goto('/');
    await expect(page.getByTestId('setup-banner')).toHaveCount(0);
  });
});
