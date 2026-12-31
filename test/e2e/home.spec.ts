// Browser tests for Home: the conversation list, the selected conversation,
// the model, and the slash commands (spec sections 6.6, item 10, 6.9, item 7,
// 6.16, items 1 and 1.7, and 6.20, item 11a).
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import { writeRecord } from '../helpers/history-fixture.js';
import { clearAlerts,expectAccessible, projectId, seedAlert, seedPrompt, startTask } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

/** A project's group under "Idle and finished", found by its fold button. */
const projectGroup = (page: Page, name: string) => page.getByTestId('home-group').filter({ has: page.getByRole('button', { name: new RegExp(`^${name} `) }) });
/** Unfolds a project's group. Every group starts folded (spec section 6.16, item 1.10). */
const unfold = async (page: Page, name: string) => {
  const toggle = projectGroup(page, name).getByRole('button', { name: new RegExp(`^${name} `) });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
};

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
  const row = projectGroup(page, 'demo-app').locator(`[data-key="c${idle}"]`);
  await expect(row).toHaveCount(0);
  await unfold(page, 'demo-app');
  await expect(row).toContainText('Add grade filters to the route list - demo-app');
  await expect(row).toContainText('Next I will run the tests.');

  // The full conversation opens on the right, at its end, with the model and the mode.
  await row.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`\\?conversation=${idle}$`));
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText('Add grade filters to the route list - demo-app');
  await expect(chat).toContainText('I will read the route list first');
  await expect(chat.getByText('The reply finished')).toBeInViewport();
  await expect(chat.getByTestId('mode-picker')).toHaveText('Accept edits');
  await expect(chat.getByTestId('model-picker')).toHaveText('Opus 5.5');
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
  await unfold(page, 'demo-app');
  const row = page.locator(`[data-key="c${id}"]`);
  const shown = row.locator('.home-row-question');
  await expect(shown).toHaveText(question);
  expect(await shown.evaluate((el) => getComputedStyle(el).webkitLineClamp)).toBe('none');
  await row.getByRole('link').click();
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByText(question)).toBeInViewport({ timeout: 15_000 });
  await expect(chat.getByText('Step 1 is done.', { exact: true })).toHaveCount(1);
});

test('A working agent shows under Active, and Dave can add an instruction while it works', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  await seedAlert(request, { kind: 'signin', title: 'Google sign-in expired' });
  const later = await seedAlert(request, { kind: 'container_choice', title: 'A container choice' });
  await request.post(`/api/alerts/${later}/later`);
  await seedAlert(request, { kind: 'task_done', title: 'A finished reply' });
  const steps = Array.from({ length: 80 }, (_, i) => `Working on part ${i + 1}.`);
  const r = await request.post('/__e2e/working', { data: { projectId: pid, title: 'Move the forms', message: 'Move every form.', steps } });
  const { id } = ((await r.json()) as { conversation: { id: number } }).conversation;
  await page.goto('/');
  const row = page.getByTestId('active-list').locator(`[data-key="c${id}"]`);
  await expect(row).toContainText('Move the forms - demo-app');
  await expect(row).toContainText('Running');
  await expect(page.locator(`[data-key="c${id}"]`)).toHaveCount(1);
  // The order that Dave chose: Needs you, Ready to review, Active, Later.
  const top = async (testId: string) => (await page.getByTestId(testId).boundingBox())!.y;
  expect(await top('needs-you-list')).toBeLessThan(await top('review-list'));
  expect(await top('review-list')).toBeLessThan(await top('active-list'));
  expect(await top('active-list')).toBeLessThan(await top('later-list'));

  await row.getByRole('link').click();
  const chat = page.getByTestId('chat-panel');
  await expect(chat).toContainText('Working on part 5.');
  await expectAccessible(page, 'Home with an active conversation');
  const box = chat.getByLabel('Message to the lead agent');
  await box.fill('Keep the old labels.');
  await box.press('Enter');
  await expect(chat).toContainText('I read your new instruction: Keep the old labels.');
  await expect(row).toBeVisible();
  // The row leaves Active once the agent stops.
  await box.fill('Finish now.');
  await box.press('Enter');
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('home-group').locator(`[data-key="c${id}"]`)).toBeVisible();
});

test('A finished reply waits under Ready to review, outside the count, until Dave goes on', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Review me');
  const id = await seedConversation(request, pid, task.id);
  await page.goto('/');
  const row = page.getByTestId('review-list').locator(`[data-key="c${id}"]`);
  await expect(row).toContainText('Ready to review');
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  await expect(page.getByTestId('header-count')).toHaveText('0 need you');
  await expect(page.getByText('Finished', { exact: true })).toHaveCount(0);
  await row.getByRole('link').click();
  const card = page.getByTestId('alert-card');
  await expect(card).toContainText('nothing is blocked');
  await expect(card.getByRole('button', { name: /^Later/ })).toHaveCount(0);
  await expectAccessible(page, 'Home with a finished reply');
  await card.getByRole('button', { name: /Mark reviewed/ }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('home-group').locator(`[data-key="c${id}"]`)).toBeVisible();
  // A new message brings a new result. Closing the task clears it.
  const box = page.getByLabel('Message to the lead agent');
  await box.fill('One more change.');
  await box.press('Enter');
  await expect(row).toBeVisible();
  await request.post(`/api/tasks/${task.id}/done`);
  await expect(page.getByTestId('review-list')).toHaveCount(0);
});

test('A reply that ends with a question needs Dave, with or without a task', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const r = await request.post('/__e2e/working', { data: { projectId: pid, title: 'Tidy the forms', message: 'Tidy the forms.', steps: ['All forms are tidy.\n\nShould I commit this?'], everyMs: 50 } });
  const { id } = ((await r.json()) as { conversation: { id: number } }).conversation;
  await page.goto('/');
  const row = page.getByTestId('needs-you-list').locator(`[data-key="c${id}"]`);
  await expect(row).toContainText('Question');
  await expect(row).toContainText('Should I commit this?');
  await expect(page.getByTestId('header-count')).toHaveText('1 needs you');
  await row.getByRole('link').click();
  const card = page.getByTestId('alert-card');
  await expect(card).toContainText('The agent waits for your reply.');
  await expect(card.getByRole('button', { name: /No reply needed/ })).toBeVisible();
  await expectAccessible(page, 'Home with a closing question');
  const box = page.getByLabel('Message to the lead agent');
  await box.fill('Yes, commit it.');
  await box.press('Enter');
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('header-count')).toHaveText('0 need you');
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
  const model = chat.getByTestId('model-picker');
  const menu = page.getByRole('menu', { name: 'Model' });
  const box = chat.getByLabel('Message to the lead agent');
  await model.click();
  await menu.getByRole('menuitemradio', { name: /Sonnet 5.6/ }).click();
  await expect(menu).toBeHidden();
  await expect(model).toHaveText('Sonnet 5.6');
  await expect.poll(stored).toBe('claude-sonnet-5-6');
  await expect(chat).toContainText('Dave changed the model to claude-sonnet-5-6.');
  // The change is no reply, so the agent stays idle.
  await expect(chat.getByText('Idle', { exact: true })).toBeVisible();

  await box.fill('/model claude-fable-5-2');
  await box.press('Enter');
  await expect(model).toHaveText('Fable 5.2');
  await expect(box).toHaveValue('');
  await box.fill('/model claude-nonsense-9');
  await box.press('Enter');
  await expect(chat.getByTestId('permission-mode').getByRole('status')).toContainText('not found');
  await expect(model).toHaveText('Fable 5.2');
  await box.fill('/model');
  await box.press('Escape');
  await box.press('Enter');
  // /model without a name opens the menu at the current model.
  await expect(menu.getByRole('menuitemradio', { checked: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(model).toBeFocused();
});

test('The mode menu flies out of its button, and its keys stay in it', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const id = await seedConversation(request, pid);
  await seedAlert(request, { kind: 'runtime_failed', title: 'Finished: a key must not close this' });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/?conversation=${id}`);
    const mode = page.getByTestId('mode-picker');
    const menu = page.getByRole('menu', { name: 'Mode' });
    await expect(page.getByTestId('permission-mode').locator('select, label')).toHaveCount(0);
    await mode.focus();
    await page.keyboard.press('ArrowUp');
    await expect(menu.getByRole('menuitemradio', { name: /Accept edits/ })).toBeFocused();
    await expectAccessible(page, `The mode menu at ${width}px`);
    await page.waitForTimeout(250);
    const box = (await page.locator('.flyout-menu:popover-open').boundingBox())!;
    const button = (await mode.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(button.y);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    // On the page, d closes an alert. Here it does nothing, and p moves to Plan.
    await page.keyboard.press('d');
    await page.keyboard.press('p');
    await expect(menu.getByRole('menuitemradio', { name: /Plan/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(mode).toHaveText('Plan');
    await expect(mode).toBeFocused();
    // A second click on the button, and a click elsewhere, both close the menu.
    await mode.click();
    await expect(menu).toBeVisible();
    await mode.click();
    await expect(menu).toBeHidden();
    await mode.click();
    await page.getByTestId('chat-panel').getByRole('heading', { level: 2 }).click({ force: true });
    await expect(menu).toBeHidden();
    await mode.click();
    await menu.getByRole('menuitemradio', { name: /Accept edits/ }).click();
    await expect(mode).toHaveText('Accept edits');
    await expect.poll(async () => ((await (await request.get(`/api/conversations/${id}`)).json()) as { conversation: { permissionMode: string } }).conversation.permissionMode).toBe('acceptEdits');
  }
  const { needYou } = (await (await request.get('/api/alerts')).json()) as { needYou: { title: string }[] };
  expect(needYou.map((a) => a.title)).toContain('Finished: a key must not close this');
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

test('New conversation starts in one step, in its own worktree', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto('/');
  await page.getByRole('link', { name: 'New conversation' }).click();
  const form = page.getByTestId('new-conversation');
  await form.getByLabel('Project').selectOption({ label: 'climbing-log' });
  await expect(form.getByTestId('start-now')).toBeDisabled();
  const n = Date.now() % 100000;
  await form.getByLabel('Prompt').fill(`Quick task ${n}. Say which files you see.`);
  await expect(form.getByTestId('start-plan')).toContainText(`Start creates the branch quick-task-${n} from`);
  await expect(form.getByTestId('start-plan')).toContainText(`.claude/worktrees/quick-task-${n}`);
  await expectAccessible(page, 'Home with the one-step New conversation');
  await form.getByLabel('Prompt').press('Enter');
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  const chat = page.getByTestId('chat-panel');
  await expect(chat).toContainText(`Fake agent received: Quick task ${n}. Say which files you see.`);
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText(`Quick task ${n} - climbing-log`);
  const { tasks } = (await (await request.get(`/api/projects/${pid}/tasks`)).json()) as { tasks: { name: string; mode: string }[] };
  expect(tasks.filter((t) => t.name === `Quick task ${n}`)).toMatchObject([{ mode: 'worktree' }]);
  // The next one starts empty, in the same project.
  await page.goto('/?new=1');
  await expect(form.getByLabel('Project')).toHaveValue(String(pid));
  await expect(form.getByLabel('Prompt')).toHaveValue('');
});

test('New conversation works in the main checkout or in an open task', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const open = await startTask(request, pid, 'Open task for a prompt');
  const count = async () => ((await (await request.get(`/api/projects/${pid}/tasks`)).json()) as { tasks: unknown[] }).tasks.length;
  const before = await count();
  const last = async () => {
    const id = Number(/conversation=(\d+)/.exec(page.url())![1]);
    return ((await (await request.get(`/api/conversations/${id}`)).json()) as { conversation: { taskId: number | null } }).conversation;
  };
  const form = page.getByTestId('new-conversation');
  await page.goto(`/?new=1&project=${pid}`);
  await form.getByLabel('Prompt').fill('What did I leave uncommitted?');
  await form.getByLabel('Work in the main checkout').check();
  await expect(form.getByTestId('start-plan')).toContainText('no task, branch, or worktree');
  await form.getByTestId('start-now').click();
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  expect((await last()).taskId).toBeNull();

  await page.goto(`/?new=1&project=${pid}`);
  await form.getByLabel('Prompt').fill('Carry on.');
  await form.getByText('More options').click();
  await form.getByLabel('Continue in an open task').selectOption(String(open.id));
  await form.getByTestId('start-now').click();
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  expect((await last()).taskId).toBe(open.id);
  expect(await count()).toBe(before);
});

test('A failed Start keeps the prompt, and the next Start makes no second task', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const name = `Retry ${Date.now() % 100000}`;
  await page.goto(`/?new=1&project=${pid}`);
  const form = page.getByTestId('new-conversation');
  await page.route('**/api/projects/*/conversations', (r) => r.fulfill({ status: 503, json: { error: 'ACC is shutting down' } }), { times: 1 });
  await form.getByLabel('Prompt').fill(name);
  await form.getByTestId('start-now').click();
  await expect(form.getByRole('alert')).toHaveText('ACC is shutting down');
  await expect(form.getByLabel('Prompt')).toHaveValue(name);
  await expect(form.getByTestId('start-plan')).toContainText('creates no second task');
  // The rule holds after a visit to the full form too.
  await form.getByText('More options').click();
  await form.getByRole('button', { name: 'Open the full form' }).click();
  await form.getByRole('button', { name: 'Back to the short form' }).click();
  await expect(form.getByTestId('start-plan')).toContainText('creates no second task');
  await form.getByTestId('start-now').click();
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  const { tasks } = (await (await request.get(`/api/projects/${pid}/tasks`)).json()) as { tasks: { name: string }[] };
  expect(tasks.filter((t) => t.name === name)).toHaveLength(1);
});

test('The full form takes the prompt along, and the chat follows', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await page.goto(`/?new=1&project=${pid}`);
  const form = page.getByTestId('new-conversation');
  await form.getByLabel('Prompt').fill('Add a grade filter.');
  await form.getByText('More options').click();
  await form.getByRole('button', { name: 'Open the full form' }).click();
  await expect(form.getByLabel('Description')).toHaveValue('Add a grade filter.');
  const name = `Home task ${Date.now() % 100000}`;
  await form.getByLabel('Name').fill(name);
  await expect(form.getByTestId('start-task')).toContainText('Start: create branch home-task-');
  await form.getByTestId('start-task').click();
  await expect(page).toHaveURL(new RegExp(`project=${pid}&task=\\d+$`));
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText(`New conversation: ${name} - climbing-log`);
  await expect(chat.getByLabel('Message to the lead agent')).toHaveValue(/Add a grade filter/);
  await chat.getByRole('button', { name: 'Start the conversation' }).click();
  await expect(chat).toContainText('Fake agent received');
  await expect(chat.getByRole('heading', { level: 2 })).toHaveText(`${name} - climbing-log`);
});

test('Idle conversations sit folded under their project until Dave unfolds it', async ({ page, request }) => {
  const demo = await projectId(request, 'demo-app');
  const first = await seedConversation(request, demo);
  const second = await seedConversation(request, demo);
  await clearAlerts(request);
  await page.goto('/');

  const groups = page.getByTestId('project-groups');
  await expect(groups.getByRole('heading', { level: 2, name: 'Idle and finished' })).toBeVisible();
  const group = projectGroup(page, 'demo-app');
  await expect(group.getByRole('heading', { level: 3 })).toContainText('demo-app');
  await expect(group.getByRole('link', { name: 'Project page for demo-app' })).toHaveAttribute('href', `/projects/${demo}`);
  const rows = group.getByTestId('home-row');
  await expect(rows).toHaveCount(0);
  await expectAccessible(page, 'Home with folded projects');

  // The keyboard skips a folded group.
  await page.locator('body').click();
  await page.keyboard.press('j');
  await expect(page.locator(`[data-key="c${first}"], [data-key="c${second}"]`)).toHaveCount(0);

  // The button unfolds and folds the group again.
  await unfold(page, 'demo-app');
  await expect(group.locator(`[data-key="c${first}"]`)).toBeVisible();
  await expect(group.locator(`[data-key="c${second}"]`)).toBeVisible();
  await expectAccessible(page, 'Home with an unfolded project');
  await group.getByRole('button', { name: /^demo-app / }).click();
  await expect(rows).toHaveCount(0);

  // A link to a conversation in a folded group unfolds that group, and Dave can fold it again.
  await page.goto(`/?conversation=${first}`);
  await expect(group.locator(`[data-key="c${first}"]`)).toHaveClass(/is-current/);
  await group.getByRole('button', { name: /^demo-app / }).click();
  await expect(rows).toHaveCount(0);
  await page.waitForTimeout(1000);
  await expect(rows).toHaveCount(0);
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
  await expect(show).toHaveCount(0);
  await unfold(page, 'climbing-log');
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

test('The prompts above the message box fold away, so the log has room, and a folded prompt takes no key', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const { promptId, conversationId } = await seedPrompt(request, { projectId: pid, kind: 'permission', toolName: 'Bash', input: { command: 'npm run lint' } });
  const other = await seedConversation(request, pid);
  await page.goto(`/?conversation=${conversationId}`);
  const card = page.getByTestId('alert-card');
  const toggle = page.getByTestId('alert-dock-toggle');
  const log = page.getByTestId('chat-panel').getByRole('list', { name: 'Conversation', exact: true });
  await expect(card).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toContainText('1 item needs you');
  await expect(toggle).toContainText('Hide');
  const before = (await log.boundingBox())!.height;

  await toggle.click();
  await expect(card).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('Show');
  expect((await log.boundingBox())!.height).toBeGreaterThan(before);
  await expectAccessible(page, 'Home with folded prompts');
  // A key must not answer a prompt that Dave cannot see.
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('y');
  expect(((await (await request.get(`/api/prompts/${promptId}`)).json()) as { prompt: { status: string } }).prompt.status).toBe('open');

  await toggle.click();
  await expect(card).toBeVisible();
  await toggle.click();
  await expect(card).toBeHidden();
  // Another conversation and the way back open the prompts again.
  await unfold(page, 'climbing-log');
  await projectGroup(page, 'climbing-log').locator(`[data-key="c${other}"]`).getByRole('link').click();
  await expect(card).toHaveCount(0);
  await page.getByTestId('needs-you-list').locator(`[data-key="c${conversationId}"]`).getByRole('link').click();
  await expect(card).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

// ---- Outside conversations (spec section 6.16, item 1.7) -----------------------------------

const DEMO_HOST = '/home/dave/workspace/demo-app';
const seeded: string[] = [];
let outsideRun = 0;

/** Writes one host record for demo-app into the server's fixture records. */
async function seedOutside(request: APIRequestContext, o: { title: string; entrypoint: string; live?: boolean }) {
  const { records } = (await (await request.get('/__e2e/paths')).json()) as { records: string };
  const sessionId = `0f5e7a11-0000-4000-8000-${String(Date.now() * 10 + outsideRun++).slice(-12)}`;
  const pid = await projectId(request, 'demo-app');
  const turns = [{ user: `Please do this: ${o.title}.`, assistant: `Finished the work for ${o.title}.` }];
  const startedAt = new Date(Date.now() - 4 * 3600_000);
  seeded.push(
    writeRecord(records, DEMO_HOST.replace(/[^A-Za-z0-9]/g, '-'), { sessionId, cwd: DEMO_HOST, turns, entrypoint: o.entrypoint, title: o.title, startedAt }, o.live ? new Date() : undefined),
  );
  return { sessionId, pid, key: `o${pid}:host:${sessionId}` };
}

test.afterEach(() => {
  for (const file of seeded.splice(0)) rmSync(file, { force: true });
});

const demoGroup = (page: Page) => projectGroup(page, 'demo-app');

test('Outside conversations sit on Home, and open read-only until Dave continues one', async ({ page, request }) => {
  const terminal = await seedOutside(request, { title: 'Tune the leave form', entrypoint: 'cli' });
  const editor = await seedOutside(request, { title: 'Rename the staff field', entrypoint: 'claude-vscode' });
  const live = await seedOutside(request, { title: 'Check the payroll export', entrypoint: 'claude-vscode', live: true });
  await page.goto('/');
  await unfold(page, 'demo-app');

  const terminalRow = demoGroup(page).locator(`[data-key="${terminal.key}"]`);
  await expect(terminalRow).toContainText('Tune the leave form - demo-app');
  await expect(terminalRow).toContainText('In the terminal');
  await expect(demoGroup(page).locator(`[data-key="${editor.key}"]`)).toContainText('In VS Code');
  const liveRow = page.getByTestId('active-list').locator(`[data-key="${live.key}"]`);
  await expect(liveRow).toContainText('Live in VS Code');
  await expect(page.locator(`[data-key="${live.key}"]`)).toHaveCount(1);

  // The keyboard opens a row.
  await terminalRow.getByRole('link').focus();
  await page.keyboard.press('Enter');
  const panel = page.getByTestId('outside-panel');
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('Tune the leave form - demo-app');
  await expect(panel).toContainText('Please do this: Tune the leave form.');
  await expect(panel).toContainText('Finished the work for Tune the leave form.');
  await expect(panel.locator('textarea')).toHaveCount(0);
  await expect(page.getByLabel('Message to the lead agent')).toHaveCount(0);

  const out = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';
  mkdirSync(out, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(400);
    await expectAccessible(page, `Home with an outside conversation in ${scheme} mode`);
    await page.screenshot({ path: `${out}/home-outside-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // The button reveals the form, and the focus moves into it.
  await panel.getByTestId('outside-continue').focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('continue-go')).toBeVisible();
  await expect(panel.getByRole('textbox', { name: /First message/ })).toBeFocused();
  await expectAccessible(page, 'The outside continue form');
  await page.screenshot({ path: `${out}/home-outside-continue.png` });

  // A live conversation says why it counts as live.
  await liveRow.getByRole('link').click();
  await expect(panel.getByTestId('outside-live')).toContainText('The conversation record changed');
  await page.screenshot({ path: `${out}/home-outside-live.png` });

  // A narrow window has no sideways scroll.
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await expectAccessible(page, 'An outside conversation on a phone');
  await page.screenshot({ path: `${out}/home-outside-phone.png`, fullPage: true });
});

test('Continuing an outside conversation from Home opens it in ACC and moves the focus there', async ({ page, request }) => {
  const o = await seedOutside(request, { title: 'Tidy the holiday list', entrypoint: 'claude-vscode' });
  await page.goto(`/?outside=${encodeURIComponent(`${o.pid}:host:${o.sessionId}`)}`);
  const panel = page.getByTestId('outside-panel');
  await panel.getByTestId('outside-continue').click();
  await panel.getByTestId('continue-go').press('Enter');
  await expect(page).toHaveURL(/\?conversation=\d+$/);
  const chat = page.getByTestId('chat-panel');
  await expect(chat).toContainText('Finished the work for Tidy the holiday list.');
  await expect(chat.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(page.locator(`[data-key="${o.key}"]`)).toHaveCount(0);

  // Back returns to the record, which now links to its ACC conversation and offers no second copy.
  const continued = page.url();
  await page.goBack();
  await expect(panel.getByRole('link', { name: 'Open the conversation in ACC' })).toBeVisible();
  await expect(panel.getByTestId('outside-continue')).toHaveCount(0);
  await panel.getByRole('link', { name: 'Open the conversation in ACC' }).click();
  await expect(page).toHaveURL(continued);
});

test('A prompt from an outside conversation puts its row under Needs you', async ({ page, request }) => {
  const o = await seedOutside(request, { title: 'Update the badge export', entrypoint: 'claude-vscode' });
  const { secret } = (await (await request.get('/api/hook/install/host/files/permission-hook.json')).json()) as { secret: string };
  const r = await request.post('/api/hook/v1/prompts', {
    headers: { 'x-acc-hook-secret': secret },
    data: { hookVersion: 1, location: 'host', hostname: 'example-laptop', sessionId: o.sessionId, cwd: DEMO_HOST, toolName: 'Bash', toolInput: { command: 'npm run lint' } },
  });
  expect(r.status(), await r.text()).toBe(201);
  await page.goto('/');
  const row = page.getByTestId('needs-you-list').locator(`[data-key="${o.key}"]`);
  await expect(row).toContainText('Update the badge export - demo-app');
  await expect(page.locator(`[data-key="${o.key}"]`)).toHaveCount(1);
  await row.getByRole('link').click();
  const panel = page.getByTestId('outside-panel');
  await expect(panel.getByTestId('alert-card')).toContainText('npm run lint');
  await expect(panel).toContainText('Finished the work for Update the badge export.');
  await expectAccessible(page, 'An outside conversation with a prompt');
});

test('An agent\'s Markdown shows formatted, and its row shows the words without marks', async ({ page, request }) => {
  const pid = await projectId(request, 'demo-app');
  const last = [
    '# Import result',
    '**All 12 routes** moved, and `npm test` passes.\nThe second line stays apart.',
    '## Next steps\n\n1. Check the grades.\n   - Font scale\n   - V scale\n2. Read [the guide](https://example.com/guide) or [the code](src/app.ts:4).\n\n- [x] Tests\n- [ ] Docs',
    '| Route | Grade |\n|---|---|\n| North face | 6b |',
    '> Nothing was deleted.',
    '```ts\nconst grade = "**6b**";\n```',
    'About ~5 files and ~10 tests. <b>raw</b> ![shot](https://tracker.invalid/x.png)',
  ].join('\n\n');
  const outside: string[] = [];
  page.on('request', (r) => r.url().includes('tracker.invalid') && outside.push(r.url()));
  const r = await request.post('/__e2e/long-conversation', { data: { projectId: pid, count: 1, last } });
  const { id } = ((await r.json()) as { conversation: { id: number } }).conversation;
  await page.goto('/');
  await unfold(page, 'demo-app');
  const row = page.locator(`[data-key="c${id}"]`);
  await expect(row).toContainText('Import result All 12 routes moved, and npm test passes.');
  await row.getByRole('link').click();
  const chat = page.getByTestId('chat-panel');
  await expect(chat.getByRole('heading', { name: 'Import result', level: 3 })).toBeVisible();
  await expect(chat.locator('.md strong')).toHaveText('All 12 routes');
  await expect(chat.locator('.md p br')).toHaveCount(1);
  await expect(chat.locator('.md ol ul li')).toHaveText(['Font scale', 'V scale']);
  await expect(chat.getByRole('link', { name: 'the guide' })).toHaveAttribute('target', '_blank');
  await expect(chat.getByText('the code', { exact: true })).toHaveAttribute('title', 'src/app.ts:4');
  await expect(chat.getByRole('link', { name: 'the code' })).toHaveCount(0);
  await expect(chat.getByRole('img', { name: 'Not done' })).toBeVisible();
  await expect(chat.getByRole('cell', { name: 'North face' })).toBeVisible();
  await expect(chat.locator('.md pre')).toHaveText('const grade = "**6b**";');
  await expect(chat.getByText('About ~5 files and ~10 tests. <b>raw</b>')).toBeVisible();
  await expect(chat.locator('.md img, .md b, .md del')).toHaveCount(0);
  expect(outside).toEqual([]);
  await expectAccessible(page, 'Home with formatted Markdown');
  if (process.env.ACC_SCREENS_DIR) await page.screenshot({ path: `${process.env.ACC_SCREENS_DIR}/markdown.png` });
});
