// Browser tests for the prompt, chat, and usage panels (spec sections 6.6 and
// 6.7). They run against the real session manager and prompt broker. The
// launcher's scripted fake agent stands in for Claude (see fake-sdk.mjs).
import { expect, test } from '@playwright/test';
import { clearAlerts, expectAccessible, projectId, seedPrompt, startTask } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

const QUESTION = {
  questions: [
    {
      question: 'Which grade scale should the filter use?',
      header: 'Scale',
      multiSelect: false,
      options: [
        { label: 'V scale (Recommended)', description: 'The gym already labels routes this way.' },
        { label: 'Font scale', description: 'Common in Europe.' },
      ],
    },
    {
      question: 'Which pages need the filter?',
      header: 'Pages',
      multiSelect: true,
      options: [
        { label: 'Route list', description: null },
        { label: 'Session log', description: null },
      ],
    },
  ],
};

test('A permission prompt can be allowed once on Home. Dave stays in the conversation, and g opens the next one', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const first = await seedPrompt(request, {
    projectId: pid,
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'npm test -- routes', description: 'Run the route tests' },
    suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }],
    summary: 'npm test -- routes',
  });
  await seedPrompt(request, { projectId: pid, kind: 'permission', toolName: 'Edit', input: { file_path: 'src/routes.ts' }, summary: 'Edit src/routes.ts' });
  await page.goto('/');
  const list = page.getByTestId('needs-you-list');
  await expect(list.getByTestId('home-row')).toHaveCount(2);
  const card = page.getByTestId('alert-card');
  await expect(card.locator('pre.code-block').first()).toHaveText('npm test -- routes');
  await page.keyboard.press('y');
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  // The answered conversation stays open, and the agent's reply arrives in it (spec section 6.9, item 7).
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('chat-panel')).toContainText('Thanks. I will go ahead.');
  await expect(page.getByTestId('next-need')).toContainText('1 more needs you');
  await page.keyboard.press('g');
  await expect(card).toContainText('src/routes.ts');
  await expect(list.getByTestId('home-row')).toHaveClass(/is-current/);
  const r = await request.get(`/api/prompts/${first.promptId}`);
  expect(((await r.json()) as { prompt: { answer: unknown } }).prompt.answer).toEqual({ decision: 'allow_once' });
  await expectAccessible(page, 'Home with a permission prompt');
});

test('Allow always sends the suggested rule, and deny needs a reason', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const a = await seedPrompt(request, {
    projectId: pid,
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'npm test' },
    suggestions: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }],
  });
  const b = await seedPrompt(request, { projectId: pid, kind: 'permission', toolName: 'Bash', input: { command: 'git push --force' } });
  await page.goto('/');
  const list = page.getByTestId('needs-you-list');
  const card = page.getByTestId('alert-card');
  await card.getByRole('button', { name: /Allow always/ }).click();
  await expect(card.getByLabel('Rule to store for this project')).toHaveValue('Bash(npm test:*)');
  await card.getByRole('button', { name: 'Allow always', exact: true }).click();
  await expect(list.getByTestId('home-row')).toHaveCount(1);
  const ra = await request.get(`/api/prompts/${a.promptId}`);
  expect(((await ra.json()) as { prompt: { answer: unknown } }).prompt.answer).toEqual({ decision: 'allow_always', rule: 'Bash(npm test:*)' });

  await page.getByTestId('next-need').click();
  await expect(card).toContainText('git push --force');
  await page.keyboard.press('n');
  const reason = card.getByLabel('Why deny it? The agent reads this reason.');
  await expect(reason).toBeFocused();
  await expect(card.getByRole('button', { name: 'Deny with this reason' })).toBeDisabled();
  await reason.fill('Never force-push from a task.');
  await reason.press('Enter');
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  const rb = await request.get(`/api/prompts/${b.promptId}`);
  expect(((await rb.json()) as { prompt: { answer: unknown } }).prompt.answer).toEqual({ decision: 'deny', message: 'Never force-push from a task.' });
});

test('A question shows its options, marks the recommended one, and accepts an Other answer', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const q = await seedPrompt(request, { projectId: pid, kind: 'question', toolName: 'AskUserQuestion', input: QUESTION, summary: QUESTION.questions[0]!.question });
  await page.goto('/');
  const card = page.getByTestId('alert-card');
  await expect(card.getByText('Which grade scale should the filter use?', { exact: true })).toBeVisible();
  const recommended = card.locator('.option.is-recommended');
  await expect(recommended).toContainText('V scale');
  await expect(recommended).toContainText('Recommended');
  const send = card.getByRole('button', { name: 'Send answers' });
  await expect(send).toBeDisabled();
  await page.keyboard.press('1');
  await expect(card.getByRole('radio', { name: /V scale/ })).toBeChecked();
  // A single choice makes the next question active, so the next number key answers it.
  await page.keyboard.press('1');
  await expect(card.getByRole('checkbox', { name: /Route list/ })).toBeChecked();
  await expect(card.getByRole('radio', { name: /V scale/ })).toBeChecked();
  await card.getByRole('group', { name: /Which pages need the filter/ }).getByRole('checkbox', { name: /Other/ }).check();
  await card.getByLabel('Your own answer to: Which pages need the filter?').fill('The leaderboard');
  await expect(send).toBeEnabled();
  await send.click();
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  const r = await request.get(`/api/prompts/${q.promptId}`);
  expect(((await r.json()) as { prompt: { answer: unknown } }).prompt.answer).toEqual({
    decision: 'answer',
    answers: {
      'Which grade scale should the filter use?': 'V scale (Recommended)',
      'Which pages need the filter?': ['Route list', 'The leaderboard'],
    },
  });
});

test('The task page shows the chat, the pending prompts, and the usage', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Grade filters');
  const seeded = await request.post('/__e2e/conversation', { data: { projectId: pid, taskId: task.id } });
  const { conversation } = (await seeded.json()) as { conversation: { id: number } };
  await seedPrompt(request, { projectId: pid, conversationId: conversation.id, kind: 'permission', toolName: 'Bash', input: { command: 'npm run lint' } });
  await page.goto(`/tasks/${task.id}`);
  const chat = page.getByTestId('chat-panel');
  await expect(chat).toContainText('Add a filter by grade to the route list.');
  await expect(chat).toContainText('Two files import routes');
  await expect(chat.locator('.chat-body pre.code-block').first()).toContainText('byGrade');
  await expect(chat).toContainText('The reply finished: 48 s, 6 turns, $0.41.');
  const usage = page.getByTestId('usage-panel');
  await expect(usage).toContainText('Helpers working');
  await expect(usage).toContainText('$0.41');
  await expect(usage).toContainText('Explore');
  const prompts = page.getByTestId('prompts-panel');
  await expect(prompts.locator('pre.code-block')).toHaveText('npm run lint');

  // The answer reaches the waiting agent through the broker, and the agent carries on.
  await prompts.getByRole('button', { name: /Allow once/ }).click();
  await expect(prompts).toContainText('No agent in this task waits on you.');
  await expect(chat).toContainText('Thanks. I will go ahead.');

  await chat.getByLabel('Message to the lead agent').fill('Also add a reset button.');
  await chat.getByLabel('Message to the lead agent').press('Enter');
  await expect(chat).toContainText('Fake agent received: Also add a reset button.');
  await expectAccessible(page, 'Task page with sessions');
});

test('A permission prompt says what the call does and why the agent asks (Phase 9, spec section 6.7, items 21 to 28)', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Cache cleanup');
  await seedPrompt(request, {
    projectId: pid,
    taskId: task.id,
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'ls build && rm -rf build/cache', description: 'List the build files' },
  });
  await page.goto(`/tasks/${task.id}`);
  const prompts = page.getByTestId('prompts-panel');
  // The agent's own description shows at once, and it leaves the other input.
  await expect(prompts.getByTestId('agent-says')).toContainText('List the build files');
  await expect(prompts.getByText(/Other input/)).toHaveCount(0);
  // ACC's explanation names what the description leaves out.
  const explain = prompts.getByTestId('acc-explanation');
  await expect(explain.getByTestId('explain-mismatch')).toContainText('also deletes build/cache');
  await expect(explain.getByTestId('explain-risks')).toContainText('cannot be undone');
  await expect(explain).toContainText('Deletes the build/cache folder.');
  // Why: the task's title and the agent's last words, as it wrote them.
  const why = prompts.getByTestId('why-asked');
  await expect(why).toContainText('Task: Cache cleanup');
  await expect(why.getByTestId('last-words')).toHaveText('I need your go-ahead to use Bash.');
  await expectAccessible(page, 'Task page with an explained permission prompt');

  // A reload shows the stored explanation (item 25).
  await page.reload();
  await expect(prompts.getByTestId('explain-mismatch')).toContainText('also deletes build/cache');
});

test('A permission prompt still works when ACC cannot explain it (Phase 9, spec section 6.7, item 24)', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Lint fixes');
  await seedPrompt(request, { projectId: pid, taskId: task.id, kind: 'permission', toolName: 'Bash', input: { command: 'npm run explain-fails' } });
  await page.goto(`/tasks/${task.id}`);
  const prompts = page.getByTestId('prompts-panel');
  await expect(prompts.getByTestId('acc-explanation')).toContainText('ACC could not explain this call. No Vertex project is set');
  await expect(prompts.getByTestId('agent-says')).toHaveCount(0);
  await prompts.getByRole('button', { name: /Allow once/ }).click();
  await expect(prompts).toContainText('No agent in this task waits on you.');
});

test('A new task can start its first conversation from the chat panel', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Empty chat');
  await page.goto(`/tasks/${task.id}`);
  const chat = page.getByTestId('chat-panel');
  await expect(chat).toContainText('Send the first message to start the lead agent');
  await chat.getByLabel('Message to the lead agent').fill('Write the README.');
  await chat.getByRole('button', { name: 'Start the conversation' }).click();
  await expect(chat).toContainText('Fake agent received: Write the README.');
});

test('Each conversation has its own permission mode, and Shift+Tab changes it', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Permission modes');
  await page.goto(`/tasks/${task.id}`);
  const chat = page.getByTestId('chat-panel');
  const box = chat.getByLabel('Message to the lead agent');
  const mode = chat.getByTestId('mode-picker');
  const stored = async () => {
    const r = await request.get(`/api/conversations?taskId=${task.id}`);
    return ((await r.json()) as { conversations: { permissionMode: string }[] }).conversations.map((c) => c.permissionMode);
  };

  // The choice before the first message starts the conversation in that mode.
  await expect(mode).toHaveText('Auto');
  await box.fill('Plan the filter.');
  await box.press('Shift+Tab');
  await box.press('Shift+Tab');
  await expect(mode).toHaveText('Plan');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('Plan the filter.');
  await box.press('Enter');
  await expect(chat).toContainText('Fake agent received: Plan the filter.');
  expect(await stored()).toEqual(['plan']);
  await expect(mode).toHaveText('Plan');

  // Two presses go through Manual to Auto. The mode survives a reload.
  await box.press('Shift+Tab');
  await box.press('Shift+Tab');
  await expect(mode).toHaveText('Auto');
  await expect(chat.getByTestId('permission-mode').getByRole('status')).toContainText('without asking');
  await expect.poll(stored).toEqual(['auto']);
  await page.reload();
  await expect(mode).toHaveText('Auto');

  // A message right after the shortcut leaves in the new mode.
  await box.fill('Go on.');
  await box.press('Shift+Tab');
  await box.press('Enter');
  await expect(chat).toContainText('Fake agent received: Go on.');
  expect(await stored()).toEqual(['acceptEdits']);

  // The message list takes the shortcut too, and the menu works with a mouse.
  await chat.getByRole('list', { name: 'Conversation' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(mode).toHaveText('Plan');
  await mode.click();
  await page.getByRole('menuitemradio', { name: /^Manual/ }).click();
  await expect.poll(stored).toEqual(['default']);

  // Tab leaves the box, and other controls keep Shift+Tab.
  await box.focus();
  await page.keyboard.press('Tab');
  await expect(mode).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(box).toBeFocused();
  await expect(mode).toHaveText('Manual');

  // A new conversation starts in the default mode, and the old one keeps its own.
  await chat.getByRole('button', { name: 'New conversation' }).click();
  await expect(mode).toHaveText('Auto');
  expect(await stored()).toEqual(['default']);
  await expectAccessible(page, 'Task page with a permission mode');
});

test('A plan prompt shows the plan, and offers approval or more planning', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  await seedPrompt(request, { projectId: pid, kind: 'permission', toolName: 'ExitPlanMode', input: { plan: '## Plan\n\n1. Add the **filter**.' } });
  await page.goto('/');
  const list = page.getByTestId('alert-card');
  await expect(list.locator('.plan-text').getByRole('heading', { name: 'Plan' })).toBeVisible();
  await expect(list.locator('.plan-text ol li')).toHaveText('Add the filter.');
  await expect(list.getByRole('button', { name: /Keep planning/ })).toBeVisible();
  await expect(list.getByRole('button', { name: /Allow always/ })).toHaveCount(0);
  await list.getByRole('button', { name: /Approve the plan/ }).click();
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
});

test('A model without auto mode does not show Auto, and Shift+Tab skips it', async ({ page, request }) => {
  const pid = await projectId(request, 'climbing-log');
  const task = await startTask(request, pid, 'Haiku modes');
  await page.goto(`/tasks/${task.id}`);
  const chat = page.getByTestId('chat-panel');
  const options = page.locator('.flyout-menu').first().locator('.flyout-option-label');
  await expect(options).toHaveText(['Accept edits', 'Plan', 'Manual', 'Auto']);

  // The menu follows a new model pin without a reload.
  expect((await request.patch(`/api/tasks/${task.id}`, { data: { modelPin: 'claude-haiku-4-5' } })).ok()).toBe(true);
  await expect(options).toHaveText(['Accept edits', 'Plan', 'Manual']);
  const box = chat.getByLabel('Message to the lead agent');
  await box.fill('Go.');
  for (let i = 0; i < 3; i++) await box.press('Shift+Tab');
  await expect(chat.getByTestId('mode-picker')).toHaveText('Accept edits');
  await box.press('Enter');
  await expect(chat).toContainText('Fake agent received: Go.');
  await expect(options).toHaveText(['Accept edits', 'Plan', 'Manual']);
});
