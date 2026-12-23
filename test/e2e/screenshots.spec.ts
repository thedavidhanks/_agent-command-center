// Captures every page in light and dark mode into /tmp/acc-screens for design
// review (milestone M7). The fake agent fills the prompt and chat panels with
// real content through the session manager.
import { test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, portOf, projectId, seedAlert, seedPrompt, startTask, writeFixture } from './helpers.js';

const OUT = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';

test.skip(!!process.env.CI, 'Screenshots are for local design review.');

async function shoot(page: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    // A sticky rail would land mid-page in a full-page shot taken after a scroll.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${OUT}/${name}-${scheme}.png`, fullPage: true });
  }
}

test('capture every page', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  await clearAlerts(request);
  const climbing = await projectId(request, 'climbing-log');
  const portal = await projectId(request, 'employee-portal');
  const travel = await projectId(request, 'claude-convos/travel-assistant');

  const task = await startTask(request, climbing, 'Add grade filters', { doneCriteria: 'The route list filters by V grade and keeps its sort.' });
  const port = portOf(baseURL);
  writeFixture(port, `climbing-log/${task.worktreeRelPath}`, { 'src/routes.ts': "export const routes = ['Arete', 'Crimp line', 'Slab'];\nexport const byGrade = (g: string) => routes.filter(Boolean);\n" }, 'Add a grade filter');
  writeFixture(port, `climbing-log/${task.worktreeRelPath}`, { 'src/grades.ts': "export const grades = ['V0', 'V1', 'V2'];\n" });
  await startTask(request, travel, 'Print the Chicago itinerary', { mode: 'worktree' }).catch(() => null);
  const seeded = await request.post('/__e2e/conversation', { data: { projectId: climbing, taskId: task.id } });
  const { conversation } = (await seeded.json()) as { conversation: { id: number } };

  await seedAlert(request, {
    kind: 'signin',
    title: 'Google sign-in expired for 3 runtimes',
    body: 'Vertex calls fail until you sign in again. One sign-in fixes every runtime that shares the gcloud-config volume.',
    fixCommand: 'gcloud auth login --update-adc',
    runtimeId: 'acc-dev-climbing-log',
    meta: { runtimes: ['acc-dev-climbing-log', 'acc-dev-travel-assistant', 'employee-portal'] },
  });
  await seedPrompt(request, {
    projectId: climbing,
    conversationId: conversation.id,
    kind: 'question',
    toolName: 'AskUserQuestion',
    summary: 'Which grade scale should the filter use?',
    input: {
      questions: [
        {
          question: 'Which grade scale should the filter use?',
          header: 'Scale',
          multiSelect: false,
          options: [
            { label: 'V scale (Recommended)', description: 'The gym already labels routes this way.' },
            { label: 'Font scale', description: 'Common in Europe, so visitors may expect it.' },
          ],
        },
      ],
    },
  });
  // A second conversation in the task asks this one, because one agent asks one thing at a time.
  await seedPrompt(request, {
    projectId: climbing,
    taskId: task.id,
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'npm run lint -- --fix', description: 'Fix lint errors' },
    helpersActive: true,
  });
  await seedAlert(request, { kind: 'runtime_failed', title: 'The employee-portal dev container failed to start', projectId: portal, body: 'The config uses Docker Compose. Open it once in VS Code, and ACC attaches to it after that.' });
  await seedAlert(request, { kind: 'container_choice', title: 'employee-portal now has its own dev container', projectId: portal });
  const later = await seedAlert(request, { kind: 'task_done', title: 'Finished: tidy the README', projectId: travel });
  await request.post(`/api/alerts/${later}/later`);
  await seedAlert(request, { kind: 'task_done', title: 'Finished: print the Chicago itinerary', projectId: travel });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByTestId('needs-you-list').waitFor();
  await page.waitForTimeout(400);
  await shoot(page, 'home');

  await page.goto('/?q=climbing');
  await page.getByTestId('search-results').waitFor();
  await shoot(page, 'home-search');

  await page.goto(`/projects/${climbing}`);
  await page.getByLabel('Name').fill('Show a chart of sessions per week');
  await page.getByLabel('What does done look like?').fill('The dashboard shows a weekly bar chart with the last 12 weeks.');
  await page.getByTestId('task-preview').getByRole('listitem').first().waitFor();
  await shoot(page, 'project');

  await page.goto(`/tasks/${task.id}`);
  await page.getByTestId('changed-files').waitFor();
  await page.waitForTimeout(400);
  await shoot(page, 'task');

  // Phase 3 pages (milestone M13).
  await page.goto('/catalog');
  await page.locator('li.strip').filter({ hasText: 'Issue, pull request' }).getByRole('button', { name: /^Show/ }).click();
  await page.waitForTimeout(300);
  await shoot(page, 'catalog');
  await page.getByTestId('bundles-panel').getByRole('button', { name: 'New bundle' }).click();
  await page.getByTestId('bundle-editor').getByLabel('Name').fill('docs-writer');
  await page.getByTestId('bundle-editor').getByLabel('Allow rules').fill('Read\nEdit(./docs/**)\nbash(ls)');
  await page.getByTestId('bundle-editor').getByText('1 rule has a problem').waitFor();
  await shoot(page, 'catalog-bundle-editor');

  await page.goto('/projects/new');
  await page.getByLabel('Name', { exact: true }).fill('Reading list');
  await page.getByLabel('Description').fill('Books to read, with a short note on each one.');
  await page.getByRole('radio', { name: /GitHub personal/ }).check();
  await page.getByLabel('Template').selectOption('node');
  await page.getByRole('checkbox', { name: /impeccable/ }).check();
  await page.getByRole('checkbox', { name: /read-only/ }).check();
  await shoot(page, 'new-project');
  await page.getByTestId('show-preview').click();
  await page.getByTestId('creation-preview').waitFor();
  await page.getByTestId('github-confirm').getByRole('textbox').fill('thedavidhanks/reading-list');
  await shoot(page, 'new-project-preview');

  await request.post(`/api/projects/${climbing}/settings/rules`, { data: { text: 'Run npm test before you commit, and paste the summary in the chat.' } });
  await request.post(`/api/projects/${climbing}/settings/permission-rules`, { data: { behavior: 'allow', rule: 'Bash(npm run lint:*)' } });
  await page.goto(`/projects/${climbing}/settings`);
  await page.getByLabel('Permission rule for the settings file').fill('Bash(npm test:*)');
  await page.getByLabel('Permission rule for the settings file').press('Enter');
  await page.getByTestId('preview-change').click();
  await page.getByTestId('settings-preview').waitFor();
  await shoot(page, 'project-settings');

  await request.post('/api/settings/nas/key', { data: {} });
  await request.put('/api/settings/asana/work', { data: { token: 'asana-test-work-token' } });
  await request.put('/api/settings/asana/work/workspace', { data: { workspaceGid: '1001' } });
  await page.goto('/settings');
  await page.getByTestId('nas-section').getByRole('button', { name: 'Test connection' }).click();
  await page.getByTestId('nas-test').waitFor();
  await shoot(page, 'settings');

  await request.patch(`/api/projects/${climbing}`, { data: { account: 'work' } });
  await page.goto(`/projects/${climbing}`);
  await page.getByRole('button', { name: 'Pick an Asana task' }).click();
  await page.getByTestId('asana-picker').waitFor();
  await shoot(page, 'project-asana');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTestId('needs-you-list').waitFor();
  await shoot(page, 'home-narrow');
});

// The pages of milestone M15: Review, the hook settings, and the host conversations.
test('capture the review, hook, and history pages', async ({ page, request }) => {
  test.setTimeout(120_000);
  mkdirSync(OUT, { recursive: true });
  await clearAlerts(request);
  const climbing = await projectId(request, 'climbing-log');
  const meal = await projectId(request, 'claude-convos/meal-planner');
  const task = await startTask(request, climbing, 'Filter routes by wall');
  const { conversation } = (await (await request.post('/__e2e/conversation', { data: { projectId: climbing, taskId: task.id } })).json()) as { conversation: { id: number } };
  const messages = (await (await request.get(`/api/conversations/${conversation.id}/messages`)).json()) as { messages: { id: number; origin: string }[] };
  const daveMessage = messages.messages.find((m) => m.origin === 'dave')!;
  await request.post(`/api/messages/${daveMessage.id}/went-wrong`, { data: { reason: 'It ran the whole test suite when I asked for one file.' } });
  await request.post('/__e2e/judge-next', {
    data: {
      findings: [
        { whatWentWrong: 'The agent ran every test instead of the one file that Dave named.', messageIndexes: [0, 3], cause: 'missing_instruction', signKind: 'corrected', proposal: { kind: 'project_rule', summary: 'Limits test runs to the changed files.', text: 'Run only the tests for the files that you changed, unless Dave asks for the whole suite.' } },
        { whatWentWrong: 'The agent wrote a long paragraph where the style asks for one idea per sentence.', messageIndexes: [2], cause: 'ignored_rule', proposal: { kind: 'global_claude_md', summary: 'Adds a line about short summaries.', text: '7. Keep a summary under five sentences.' } },
        { whatWentWrong: 'The agent misread the route file once.', messageIndexes: [1], cause: 'unclear_request', proposal: null },
      ],
    },
  });
  await request.post(`/api/review/conversations/${conversation.id}/judge`);
  for (let i = 0; i < 5; i++) {
    const r = await request.post('/__e2e/prompt', { data: { projectId: meal, kind: 'permission', toolName: 'Bash', input: { command: `npm run shopping-list -- week${i}` } } });
    const { promptId } = (await r.json()) as { promptId: number };
    await request.post(`/api/prompts/${promptId}/answer`, { data: { decision: 'allow_once' } });
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/review');
  await page.getByTestId('finding').first().waitFor();
  await shoot(page, 'review');
  const rule = page.getByTestId('finding').filter({ hasText: 'ran every test' });
  await rule.locator('.strip-main').click();
  await rule.getByRole('button', { name: 'Apply…' }).click();
  const manual = page.getByTestId('finding').filter({ hasText: 'long paragraph' });
  await manual.locator('.strip-main').click();
  await manual.getByRole('button', { name: 'Apply…' }).click();
  await manual.getByTestId('manual-change').waitFor();
  await shoot(page, 'review-preview');

  await page.goto('/settings#hook');
  await page.getByTestId('hook-preview-install').click();
  await page.getByTestId('hook-preview').waitFor();
  await page.getByTestId('host-check').click();
  await page.getByTestId('host-settings-check').waitFor();
  await shoot(page, 'settings-hook');

  await page.goto(`/conversations?project=${climbing}`);
  const entry = page.getByTestId('history-entry').filter({ hasText: 'Fix the grade parser' });
  await entry.locator('.strip-main').click();
  await entry.getByTestId('continue-go').waitFor();
  await shoot(page, 'conversations');

  await page.goto(`/tasks/${task.id}?conversation=${conversation.id}&message=${daveMessage.id}`);
  const first = page.locator('.chat-entry--dave').first();
  await first.hover();
  await first.getByTestId('went-wrong').click();
  await page.getByLabel('What went wrong? The judge reads your reason.').fill('It ignored the sort order.');
  await page.getByTestId('continue-in-vscode').click();
  await page.getByTestId('handoff-confirm').waitFor();
  await shoot(page, 'chat-flag-handoff');
  await page.getByTestId('handoff-go').click();
  await page.getByTestId('resume-command').waitFor();
  await shoot(page, 'chat-in-vscode');

  await page.goto(`/projects/${climbing}`);
  await page.getByTestId('host-conversations').waitFor();
  await shoot(page, 'project-history');

  await page.goto(`/projects/${meal}/settings`);
  await page.getByTestId('agents-section').getByRole('button', { name: 'Add an agent or skill' }).click();
  await shoot(page, 'project-agents');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/review');
  await page.getByTestId('finding').first().waitFor();
  await shoot(page, 'review-narrow');
  await page.goto(`/conversations?project=${climbing}`);
  await page.getByTestId('history-entry').first().waitFor();
  await shoot(page, 'conversations-narrow');
});
