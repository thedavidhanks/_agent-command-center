// Browser tests for the front end as main ships it, without the session
// manager (milestone M7, spec sections 6.9, 6.13, and 6.16).
import { expect, test } from '@playwright/test';
import { clearAlerts, expectAccessible, portOf, projectId, seedAlert, startTask, writeFixture } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

test('Projects lists the fixture projects grouped by folder', async ({ page }) => {
  await page.goto('/projects');
  const rows = page.getByTestId('project-row');
  await expect(rows).toHaveCount(6);
  await expect(page.getByRole('main').getByRole('link', { name: 'climbing-log' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'trip-assistant' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /sample-notes/ })).toBeVisible();
  await expect(page.getByText('A small web app that tracks climbing routes')).toBeVisible();
});

test('The header starts with the Home tab and shows no second brand link to Home', async ({ page }) => {
  await page.goto('/projects');
  const header = page.getByRole('banner');
  await expect(header.getByRole('link').first()).toHaveText('Home');
  await expect(header.locator('a[href="/"]')).toHaveCount(1);
  await expect(header).not.toContainText('Agent Command Center');
  await header.getByRole('link', { name: 'Home' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(header.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
});

test('Search narrows the projects', async ({ page }) => {
  await page.goto('/projects');
  await expect(page.getByTestId('project-row')).toHaveCount(6);
  await page.getByRole('searchbox', { name: 'Search projects' }).fill('itinerary');
  const results = page.getByTestId('search-results').getByTestId('project-row');
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText('sample-notes/trip-assistant');
  await expect(page).toHaveURL(/\?q=itinerary$/);
  // "/" focuses the search bar, and Escape clears it.
  await page.getByRole('searchbox', { name: 'Search projects' }).press('Escape');
  await expect(page.getByTestId('project-row')).toHaveCount(6);
  // From Home, Enter opens the results. An old search link still works.
  await page.goto('/');
  await page.getByRole('searchbox', { name: 'Search projects' }).fill('itinerary');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/projects\?q=itinerary$/);
  await page.goto('/?q=climbing');
  await expect(page).toHaveURL(/\/projects\?q=climbing$/);
  await expect(results.first()).toContainText('climbing-log');
});

test('A seeded alert appears in the list, the header count, and the tab title', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Agent Command Center');
  const pid = await projectId(request, 'climbing-log');
  await seedAlert(request, { kind: 'runtime_failed', title: 'The climbing-log container failed to start', projectId: pid, body: 'docker start returned an error.' });
  const list = page.getByTestId('needs-you-list');
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  await expect(list).toContainText('The climbing-log container failed to start');
  await expect(page.getByTestId('header-count')).toHaveText('1 needs you');
  await expect(page).toHaveTitle('(1) Agent Command Center');
});

test('Later moves an alert to the Later group and out of the count and the tab title', async ({ page, request }) => {
  await seedAlert(request, { kind: 'container_choice', title: 'Finished: add grade filters' });
  await seedAlert(request, { kind: 'runtime_failed', title: 'demo-app has its own dev container now' });
  await page.goto('/');
  await expect(page).toHaveTitle('(2) Agent Command Center');
  const list = page.getByTestId('needs-you-list');
  // The order follows spec section 6.9: a failed container comes before a container choice.
  await expect(list.getByTestId('home-row').first()).toContainText('demo-app has its own dev container now');
  // The first alert is open, so its Later button is visible.
  await page.getByTestId('alert-card').getByRole('button', { name: /^Later/ }).click();
  await expect(page.getByTestId('later-list')).toContainText('demo-app has its own dev container now');
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  await expect(page.getByTestId('header-count')).toHaveText('1 needs you, 1 later');
  await expect(page).toHaveTitle('(1) Agent Command Center');
  // The next alert opened by itself (spec section 6.9, item 7).
  await expect(list.getByRole('link', { name: /Finished: add grade filters/ })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('alert-card')).toContainText('Finished: add grade filters');
});

test('Dave can clear the queue from the keyboard', async ({ page, request }) => {
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: first' });
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: second' });
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: third' });
  await page.goto('/');
  const list = page.getByTestId('needs-you-list');
  await expect(list.getByTestId('home-row')).toHaveCount(3);
  await page.keyboard.press('d');
  await expect(list.getByTestId('home-row')).toHaveCount(2);
  await page.keyboard.press('l');
  await expect(page.getByTestId('later-list').getByTestId('home-row')).toHaveCount(1);
  await page.keyboard.press('d');
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  await expect(page).toHaveTitle('Agent Command Center');
  // Active sits above Later (spec section 6.16, item 1.1). The fixture's live outside conversation is listed there
  // while it counts as live, so j steps past each Active row before it reaches the postponed alert.
  const active = await page.getByRole('list', { name: 'Conversations whose agent works now' }).getByTestId('home-row').count();
  for (let i = 0; i <= active; i++) await page.keyboard.press('j');
  await expect(page.getByTestId('later-list').getByRole('link', { name: /Finished/ })).toBeFocused();
  // o opens the postponed alert. Opening it moves it out of Later (spec section 6.9, item 11).
  await page.keyboard.press('o');
  const reopened = page.getByTestId('needs-you-list').getByRole('link', { name: /Finished/ });
  await expect(reopened).toHaveAttribute('aria-current', 'true');
  await expect(page).toHaveTitle('(1) Agent Command Center');
  // The row moved lists, and focus followed it.
  await expect(reopened).toBeFocused();
});

test('A held key clears only one alert', async ({ page, request }) => {
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: one' });
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: two' });
  await page.goto('/');
  const list = page.getByTestId('needs-you-list');
  await expect(list.getByTestId('home-row')).toHaveCount(2);
  await page.keyboard.down('d');
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  // A second keydown without a keyup is a browser repeat.
  await page.keyboard.down('d');
  await page.keyboard.down('d');
  await page.keyboard.up('d');
  await page.waitForTimeout(300);
  await expect(list.getByTestId('home-row')).toHaveCount(1);
});

test('Done dismisses a prompt alert that ACC cannot answer', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await seedAlert(request, { kind: 'permission', title: 'Allow Bash: npm test', projectId: pid });
  await page.goto('/');
  const list = page.getByTestId('needs-you-list');
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  await expect(page.getByTestId('alert-card')).toContainText('ACC no longer holds this prompt.');
  await page.keyboard.press('d');
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
});

test('The project page renders the task preview that the start button names', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/projects/${pid}`);
  await expect(page.getByRole('heading', { level: 1, name: 'climbing-log' })).toBeVisible();
  await page.getByLabel('Name').fill('Add grade filters');
  await page.getByLabel('What does done look like?').fill('The route list filters by grade.');
  const preview = page.getByTestId('task-preview');
  await expect(preview.getByRole('listitem').first()).toBeVisible();
  await expect(preview).toContainText('.claude/worktrees/add-grade-filters');
  await expect(page.getByLabel('Proposed branch')).toHaveValue('add-grade-filters');
  await expect(page.getByTestId('start-task')).toHaveText('Start: create branch add-grade-filters in .claude/worktrees/add-grade-filters');
  await expect(page.getByTestId('runtime-panel')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Conversations without a task' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Host conversations' })).toBeVisible();
  await expectAccessible(page, 'Project page');
});

test('The start button carries the first message from the preview into the chat', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/projects/${pid}`);
  await page.getByLabel('Name').fill('Show weekly sessions');
  await page.getByLabel('What does done look like?').fill('A bar chart shows the last 12 weeks.');
  const seed = page.getByTestId('first-message-seed');
  await expect(seed).toBeVisible();
  await seed.getByText('The first message to the agent').click();
  await expect(seed.locator('pre')).toHaveText('Show weekly sessions\n\nWhat done looks like:\nA bar chart shows the last 12 weeks.');
  const start = page.getByTestId('start-task');
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  await expect(page.getByLabel('Message to the lead agent')).toHaveValue('Show weekly sessions\n\nWhat done looks like:\nA bar chart shows the last 12 weeks.');
});

test("The task page renders the branch's changed files", async ({ page, request, baseURL }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Change routes');
  expect(task.worktreeRelPath).toBeTruthy();
  const port = portOf(baseURL);
  writeFixture(port, `climbing-log/${task.worktreeRelPath}`, { 'src/routes.ts': "export const routes = ['Arete', 'Crimp line', 'Slab'];\n" }, 'Add the Slab route');
  writeFixture(port, `climbing-log/${task.worktreeRelPath}`, { 'src/grades.ts': "export const grades = ['V0', 'V1'];\n" });
  await page.goto(`/tasks/${task.id}`);
  const files = page.getByTestId('changed-files');
  await expect(files.getByRole('button')).toHaveCount(2);
  await expect(files).toContainText('src/routes.ts');
  await expect(files).toContainText('src/grades.ts');
  await expect(page.locator('pre.diff')).toContainText("'Slab'");
  // The task has no conversation yet, so the chat offers to start one.
  await expect(page.getByTestId('chat-panel')).toContainText('Send the first message to start the lead agent');
  await expect(page.getByTestId('usage-panel')).toContainText('Usage appears once a conversation starts.');
  await page.getByRole('tab', { name: 'File tree' }).click();
  await expect(page.getByTestId('file-tree')).toContainText('src/');
  await expectAccessible(page, 'Task page');
});

test('Settings shows the sign-in status and placeholders', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.getByTestId('signin-status')).toContainText('Last sign-in');
  await expect(page.getByLabel('Sign-in lifetime in hours')).toHaveValue('16');
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'NAS', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Judge runs per day' })).toBeVisible();
  await expectAccessible(page, 'Settings page');
});

test('Every page passes the accessibility check', async ({ page, request }) => {
  const pid = await projectId(request, 'acme-link-shortener');
  await seedAlert(request, { kind: 'signin', title: 'Google sign-in failed in acc-dev-climbing-log', fixCommand: 'gcloud auth login --update-adc', runtimeId: 'acc-dev-climbing-log' });
  await seedAlert(request, { kind: 'task_done', title: 'Finished: tidy the README', projectId: pid });
  for (const url of ['/', '/?new=1', `/?new=1&project=${pid}`, '/projects', '/projects?q=links', '/catalog', '/review', `/projects/${pid}/settings`, '/nowhere']) {
    await page.goto(url);
    await expect(page.locator('main h1').first()).toBeVisible();
    await expectAccessible(page, url);
  }
  await page.goto('/');
  await page.getByRole('button', { name: /Keys/ }).click();
  await expectAccessible(page, 'Home with the key list');
});

test('Every page passes the accessibility check in dark mode', async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const pid = await projectId(request, 'climbing-log');
  await seedAlert(request, { kind: 'signin', title: 'Google sign-in failed', fixCommand: 'gcloud auth login --update-adc' });
  await seedAlert(request, { kind: 'question', title: 'Question from climbing-log', projectId: pid });
  await seedAlert(request, { kind: 'runtime_failed', title: 'A container failed', projectId: pid });
  await seedAlert(request, { kind: 'container_choice', title: 'A container choice', projectId: pid });
  const later = await seedAlert(request, { kind: 'container_choice', title: 'Finished: something', projectId: pid });
  await request.post(`/api/alerts/${later}/later`);
  const task = await startTask(request, pid, 'Dark check');
  for (const url of ['/', '/projects', `/projects/${pid}`, `/tasks/${task.id}`, '/settings', '/review']) {
    await page.goto(url);
    await expect(page.locator('main h1').first()).toBeVisible();
    await expectAccessible(page, `${url} in dark mode`);
  }
});
