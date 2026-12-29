// Browser tests for Home: the conversation list, the selected conversation,
// the model, and the slash commands (spec sections 6.6, item 10, 6.9, item 7,
// 6.16, item 1, and 6.20, item 11a).
import { expect, test, type APIRequestContext } from '@playwright/test';
import { clearAlerts, expectAccessible, projectId, seedAlert, seedPrompt, startTask } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

const seedConversation = async (request: APIRequestContext, pid: number, taskId?: number) => {
  const r = await request.post('/__e2e/conversation', { data: { projectId: pid, taskId } });
  return ((await r.json()) as { conversation: { id: number } }).conversation.id;
};

test('The list shows what needs Dave first, then each project, and a conversation only once', async ({ page, request }) => {
  const climbing = await projectId(request, 'climbing-log');
  const demo = await projectId(request, 'demo-app');
  const task = await startTask(request, climbing, 'Sort by setter');
  const idle = await seedConversation(request, demo);
  const { conversationId } = await seedPrompt(request, { projectId: climbing, taskId: task.id, kind: 'permission', toolName: 'Bash', input: { command: 'npm run lint' } });
  await seedAlert(request, { kind: 'signin', title: 'Google sign-in expired', fixCommand: 'gcloud auth login' });
  await page.goto('/');

  const rows = page.getByTestId('needs-you-list').getByTestId('home-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Google sign-in expired');
  await expect(rows.nth(1)).toContainText(/Sort by setter .* - climbing-log/);
  await expect(rows.nth(1)).toContainText('Bash: npm run lint');
  await expect(page.locator(`[data-key="c${conversationId}"]`)).toHaveCount(1);
  const row = page.getByTestId('home-group').filter({ has: page.getByRole('link', { name: 'demo-app', exact: true }) }).locator(`[data-key="c${idle}"]`);
  await expect(row).toContainText('Add grade filters to the route list - demo-app');
  await expect(row).toContainText('Next I will run the tests.');

  // The full conversation opens on the right, at its end, with the model and the mode.
  await row.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`\\?conversation=${idle}$`));
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText('Add grade filters to the route list - demo-app');
  await expect(chat).toContainText('I will read the route list first');
  await expect(chat.getByText('The reply finished')).toBeInViewport();
  await expect(chat.getByLabel('Mode', { exact: true })).toHaveValue('acceptEdits');
  await expect(chat.getByLabel('Model', { exact: true })).toHaveValue('claude-opus-5-5');
  await chat.getByTestId('usage-row').locator('summary').first().click();
  await expect(chat.getByTestId('usage-row')).toContainText('Explore');
  await expectAccessible(page, 'Home with a conversation');

  await chat.getByLabel('Message to the lead agent').fill('Rename the helper.');
  await page.keyboard.press('Enter');
  await expect(chat).toContainText('Fake agent received: Rename the helper.');
  await expect(row).toContainText('Fake agent received: Rename the helper.');
});

test('A long conversation opens with its last reply, and its row shows the whole closing question', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const question = `Should I commit this ${'with every file that changed '.repeat(15)}and open a pull request against master?`;
  const r = await request.post('/__e2e/long-conversation', { data: { projectId: pid, count: 1200, last: `${'I moved the pins. '.repeat(60)}\n\n${question}` } });
  const { id } = ((await r.json()) as { conversation: { id: number } }).conversation;
  await page.goto('/');
  const row = page.locator(`[data-key="c${id}"]`);
  const shown = row.locator('.home-row-question');
  await expect(shown).toHaveText(question);
  expect(await shown.evaluate((el) => getComputedStyle(el).webkitLineClamp)).toBe('none');
  await row.getByRole('link').click();
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByText(question)).toBeInViewport({ timeout: 15_000 });
  await expect(chat.getByText('Step 1 is done.', { exact: true })).toHaveCount(1);
});

test('Unsent text stays with its conversation', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const a = await seedConversation(request, pid);
  const b = await seedConversation(request, pid);
  await page.goto(`/?conversation=${a}`);
  const box = page.getByLabel('Message to the lead agent');
  await box.fill('Half a sentence');
  await page.locator(`[data-key="c${b}"]`).getByRole('link').click();
  await expect(box).toHaveValue('');
  await page.goBack();
  await expect(box).toHaveValue('Half a sentence');
});

test('Dave changes the model from the menu and with /model, and a refused model says so', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const id = await seedConversation(request, pid);
  const stored = async () => ((await (await request.get(`/api/conversations/${id}`)).json()) as { conversation: { model: string } }).conversation.model;
  await page.goto(`/?conversation=${id}`);
  const chat = page.getByTestId('chat-panel');
  const model = chat.getByLabel('Model', { exact: true });
  const box = chat.getByLabel('Message to the lead agent');
  await model.selectOption('claude-sonnet-5-6');
  await expect.poll(stored).toBe('claude-sonnet-5-6');
  await expect(chat).toContainText('Dave changed the model to claude-sonnet-5-6.');
  // The change is no reply, so the agent stays idle.
  await expect(chat.getByText('Idle', { exact: true })).toBeVisible();

  await box.fill('/model claude-fable-5-2');
  await box.press('Enter');
  await expect(model).toHaveValue('claude-fable-5-2');
  await expect(box).toHaveValue('');
  await box.fill('/model claude-nonsense-9');
  await box.press('Enter');
  await expect(chat.getByTestId('permission-mode').getByRole('status')).toContainText('not found');
  await expect(model).toHaveValue('claude-fable-5-2');
  await box.fill('/model');
  await box.press('Escape');
  await box.press('Enter');
  await expect(model).toBeFocused();
});

test('A slash lists the commands, and /clear starts a new conversation beside the old one', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const id = await seedConversation(request, pid);
  await page.goto(`/?conversation=${id}`);
  const chat = page.getByTestId('chat-panel');
  const box = chat.getByLabel('Message to the lead agent');
  await box.fill('/');
  const menu = page.getByRole('listbox', { name: 'Commands' });
  await expect(menu.getByRole('option', { name: /next-issue/ })).toBeVisible();
  // A command that acts on a terminal does not show.
  await expect(menu.getByRole('option', { name: /color/ })).toHaveCount(0);
  await expectAccessible(page, 'Home with the command menu');
  await box.fill('/con');
  await box.press('Tab');
  await expect(box).toHaveValue('/context ');
  await box.press('Enter');
  await expect(chat).toContainText('Fake agent received: /context');
  // A path is no command.
  await box.fill('/src/app.ts');
  await expect(menu).toHaveCount(0);

  await box.fill('/clear');
  await box.press('Enter');
  await expect(page).toHaveURL(new RegExp(`\\?new=1&project=${pid}&task=none$`));
  await box.fill('Start over.');
  await box.press('Enter');
  await expect(chat).toContainText('Fake agent received: Start over.');
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  expect(page.url()).not.toContain(`conversation=${id}`);
  await expect(page.locator(`[data-key="c${id}"]`)).toBeVisible();
});

test('New conversation starts a task with its own branch, and the chat follows', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto('/');
  await page.getByRole('link', { name: 'New conversation' }).click();
  const form = page.getByTestId('new-conversation');
  await form.getByLabel('Project').selectOption({ label: 'climbing-log' });
  const name = `Home task ${Date.now() % 100000}`;
  await form.getByLabel('Name').fill(name);
  await expect(form.getByTestId('start-task')).toContainText('Start: create branch home-task-');
  await form.getByTestId('start-task').click();
  await expect(page).toHaveURL(new RegExp(`project=${pid}&task=\\d+$`));
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText(`New conversation: ${name} - climbing-log`);
  await expect(chat.getByLabel('Message to the lead agent')).toHaveValue(new RegExp(name));
  await chat.getByRole('button', { name: 'Start the conversation' }).click();
  await expect(chat).toContainText('Fake agent received');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText(`${name} - climbing-log`);
});

test('Finished conversations fold away, and still open', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Done work');
  const id = await seedConversation(request, pid, task.id);
  await request.post(`/api/tasks/${task.id}/done`);
  await clearAlerts(request);
  await page.goto('/');
  const row = page.locator(`[data-key="c${id}"]`);
  const show = page.getByRole('button', { name: /Show \d+ finished in climbing-log/ });
  await expect(show).toBeVisible();
  await expect(row).toHaveCount(0);
  await show.click();
  await row.getByRole('link').click();
  await expect(page.getByTestId('chat-panel')).toContainText('Next I will run the tests.');
  // The address opens it without the list.
  await page.reload();
  await expect(page.getByTestId('chat-panel')).toContainText('Next I will run the tests.');
  await expect(row).toHaveCount(0);
});

test('A narrow window shows the list or the conversation, and a hidden prompt takes no key', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const { promptId } = await seedPrompt(request, { projectId: pid, kind: 'permission', toolName: 'Bash', input: { command: 'npm run lint' } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const row = page.getByTestId('needs-you-list').getByTestId('home-row');
  await expect(row).toBeVisible();
  await expect(page.getByTestId('alert-card')).toBeHidden();
  await page.keyboard.press('y');
  expect(((await (await request.get(`/api/prompts/${promptId}`)).json()) as { prompt: { status: string } }).prompt.status).toBe('open');
  await row.getByRole('link').click();
  await expect(page.getByTestId('alert-card')).toBeVisible();
  await expect(row).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await expectAccessible(page, 'Home on a phone');
  await page.getByRole('link', { name: 'Back to the list' }).click();
  await expect(row).toBeVisible();
});
