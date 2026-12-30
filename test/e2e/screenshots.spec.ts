// Captures every page in light and dark mode into /tmp/acc-screens for design
// review (milestone M7). The fake agent fills the prompt and chat panels with
// real content through the session manager.
import { test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { asanaAccount, clearAlerts, homeAccount, portOf, projectId, seedAlert, seedPrompt, setAccounts, startTask, writeFixture } from './helpers.js';
import { adviseOne, applyThroughApi, HAIKU, roomyTrialSettings, runTrial, seedPageReviews, seedUsage, SONNET } from './m16-helpers.js';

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

/** Captures only the viewport at the current scroll, so a shot can show where a focused control sits under the rail. */
async function shootView(page: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${OUT}/${name}-${scheme}.png` });
  }
}

test('capture every page', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  await clearAlerts(request);
  const climbing = await projectId(request, 'climbing-log');
  const portal = await projectId(request, 'demo-app');
  const travel = await projectId(request, 'sample-notes/trip-assistant');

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
    meta: { runtimes: ['acc-dev-climbing-log', 'acc-dev-trip-assistant', 'demo-app'] },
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
  await seedAlert(request, { kind: 'runtime_failed', title: 'The demo-app dev container failed to start', projectId: portal, body: 'The config uses Docker Compose. Open it once in VS Code, and ACC attaches to it after that.' });
  await seedAlert(request, { kind: 'container_choice', title: 'demo-app now has its own dev container', projectId: portal });
  const later = await seedAlert(request, { kind: 'container_choice', title: 'trip-assistant now has its own dev container', projectId: travel });
  await request.post(`/api/alerts/${later}/later`);
  await seedAlert(request, { kind: 'task_done', title: 'Finished: print the Chicago itinerary', projectId: travel });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByTestId('needs-you-list').waitFor();
  await page.waitForTimeout(400);
  await shoot(page, 'home');
  await page.goto(`/?conversation=${conversation.id}`);
  await page.getByTestId('alert-card').waitFor();
  await page.waitForTimeout(400);
  await shoot(page, 'home-question');
  const { conversations: idle } = (await (await request.post('/__e2e/conversation', { data: { projectId: portal } }).then(() => request.get(`/api/conversations?projectId=${portal}`))).json()) as { conversations: { id: number }[] };
  await page.goto(`/?conversation=${idle[0]!.id}`);
  await page.getByTestId('chat-panel').getByRole('listitem').first().waitFor();
  await page.getByLabel('Message to the lead agent').fill('/c');
  await page.waitForTimeout(400);
  await shoot(page, 'home-commands');
  await page.getByLabel('Message to the lead agent').fill('');
  await page.goto(`/?new=1&project=${climbing}`);
  await page.getByTestId('new-conversation').getByLabel('Prompt').fill('Show a chart of sessions per week. Use the last 12 weeks.');
  await page.getByTestId('start-plan').getByText('Start creates the branch').waitFor();
  await shoot(page, 'home-new');

  await page.goto('/projects');
  await page.getByTestId('project-row').first().waitFor();
  await shoot(page, 'projects');
  await page.goto('/projects?q=climbing');
  await page.getByTestId('search-results').waitFor();
  await shoot(page, 'projects-search');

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

  const reader = await homeAccount(request);
  await page.goto('/projects/add?tab=new');
  await page.getByLabel('Name', { exact: true }).fill('Reading list');
  await page.getByLabel('Description').fill('Books to read, with a short note on each one.');
  await page.getByRole('combobox', { name: 'Version control account' }).selectOption(reader.id);
  await page.getByLabel('Template').selectOption('node');
  await page.getByRole('checkbox', { name: /impeccable/ }).check();
  await page.getByRole('checkbox', { name: /read-only/ }).check();
  await shoot(page, 'new-project');
  await page.getByTestId('show-preview').click();
  await page.getByTestId('creation-preview').waitFor();
  await page.getByTestId('github-confirm').getByRole('textbox').fill('octo-home/reading-list');
  await shoot(page, 'new-project-preview');

  await request.post(`/api/projects/${climbing}/settings/rules`, { data: { text: 'Run npm test before you commit, and paste the summary in the chat.' } });
  await request.post(`/api/projects/${climbing}/settings/permission-rules`, { data: { behavior: 'allow', rule: 'Bash(npm run lint:*)' } });
  await page.goto(`/projects/${climbing}/settings`);
  await page.getByLabel('Permission rule for the settings file').fill('Bash(npm test:*)');
  await page.getByLabel('Permission rule for the settings file').press('Enter');
  await page.getByTestId('preview-change').click();
  await page.getByTestId('settings-preview').waitFor();
  await shoot(page, 'project-settings');

  await homeAccount(request);
  const asana = await asanaAccount(request);
  await page.goto('/settings');
  await page.getByTestId('accounts-asana').getByTestId('account').first().waitFor();
  await shoot(page, 'settings');

  await setAccounts(request, climbing, { asanaAccountId: asana.id });
  await page.goto(`/projects/${climbing}`);
  await page.getByRole('button', { name: 'Pick an Asana task' }).click();
  await page.getByTestId('asana-picker').waitFor();
  await shoot(page, 'project-asana');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTestId('needs-you-list').waitFor();
  await shoot(page, 'home-narrow');
  await page.goto(`/?conversation=${conversation.id}`);
  await page.getByTestId('alert-card').waitFor();
  await shoot(page, 'home-narrow-conversation');
});

// The pages of milestone M15: Review, the hook settings, and the host conversations.
test('capture the review, hook, and history pages', async ({ page, request }) => {
  test.setTimeout(120_000);
  mkdirSync(OUT, { recursive: true });
  await clearAlerts(request);
  const climbing = await projectId(request, 'climbing-log');
  const meal = await projectId(request, 'sample-notes/chore-planner');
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

// The pages of milestone M16: agent suggestions, trials, Apply, adopted agents, usage, and the trial settings.
test('capture the Phase 6 pages', async ({ page, request }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  await clearAlerts(request);
  await roomyTrialSettings(request);
  const climbing = await projectId(request, 'climbing-log');
  const { usable } = await seedPageReviews(request, 'shots');
  await seedPageReviews(request, 'older');
  const adopted = await adviseOne(request, 'page-reviewer');
  const trial = await runTrial(request, adopted.id, usable.slice(0, 3));
  await applyThroughApi(request, adopted.id, { destination: 'project_agent', projectId: climbing });
  await seedUsage(
    request,
    [0, 1, 2, 3, 4, 5].map((i) => ({
      relPath: 'climbing-log',
      agentType: 'page-reviewer',
      model: SONNET,
      description: `Review page ${i + 1}`,
      prompt: `Review page ${i + 1}.`,
      outcome: i < 2 ? ('used' as const) : ('rerun' as const),
      outcomeReason: i < 2 ? 'The lead used the result as returned.' : 'The lead ran the same helper again.',
      costUsd: 0.04,
      durationMs: 28_000,
      commit: null,
    })),
  );
  await request.post('/__e2e/adoption-check');
  const other = await adviseOne(request, 'Explore', { kind: 'model_change', targetAgentType: 'Explore', model: HAIKU, description: 'Runs the Explore helper on Haiku.', prompt: 'Search and read the files that the lead names, then report the paths.' });
  await request.post(`/api/suggestions/${other.id}/dismiss`, { data: { reason: 'Explore already runs on Haiku in most projects.' } });
  await adviseOne(request, 'test-runner');
  const task = await startTask(request, climbing, 'Tidy the route list');
  await request.post(`/api/tasks/${task.id}/done`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/review');
  await page.getByTestId('suggestion').first().waitFor();
  await page.getByTestId('adoption').first().waitFor();
  await shoot(page, 'review-agents');
  const strip = page.getByTestId('suggestion').filter({ hasText: 'test-runner' });
  await strip.locator('.strip-main').click();
  await strip.getByTestId('suggestion-evidence').waitFor();
  await strip.scrollIntoViewIfNeeded();
  await shoot(page, 'review-suggestion');

  const reviewer = page.getByTestId('suggestion').filter({ hasText: 'page-reviewer' });
  await reviewer.locator('.strip-main').click();
  await reviewer.getByTestId('suggestion-apply').click();
  await reviewer.getByLabel('Project', { exact: true }).selectOption(String(climbing));
  await reviewer.getByTestId('adopt-preview-button').click();
  await reviewer.getByTestId('adopt-preview').waitFor();
  await shoot(page, 'adopt-preview');

  const fresh = await adviseOne(request, 'form-checker');
  await page.goto(`/review/trials/new?suggestion=${fresh.id}`);
  await page.getByTestId('case').first().waitFor();
  await shoot(page, 'trial-new');

  await page.goto('/review/trials/new');
  await page.getByTestId('case').first().waitFor();
  await page.getByTestId('definition-form').getByLabel('Name').fill('Keys Checker');
  await page.getByTestId('definition-form').getByLabel('Tools').fill('Read, read files');
  await page.getByTestId('save-draft').click();
  await shoot(page, 'trial-new-written');

  await page.goto(`/review/trials/new?suggestion=${fresh.id}`);
  await page.getByTestId('case').first().waitFor();
  const cases = page.getByTestId('case');
  while ((await cases.count()) > 2) await cases.last().getByRole('button', { name: /^Remove case/ }).click();
  await cases.nth(1).getByRole('textbox').fill('Review only the header of the session log page at 390px.');
  await page.getByTestId('save-draft').click();
  await page.getByTestId('show-estimate').click();
  await page.getByTestId('trial-estimate').waitFor();
  await shoot(page, 'trial-estimate');

  await request.post('/__e2e/trial-fakes', { data: { hold: true } });
  await page.getByTestId('confirm-trial').click();
  await page.getByTestId('trial-progress').waitFor();
  await shoot(page, 'trial-running');
  await page.getByTestId('stop-trial').click();
  await page.getByTestId('trial-results').waitFor();
  await request.post('/__e2e/trial-fakes', { data: { hold: false } });

  await page.goto(`/review/trials/${trial.id}`);
  await page.getByTestId('results-table').waitFor();
  await shoot(page, 'trial-results');

  await page.goto('/review/usage');
  await page.getByTestId('usage-group').first().waitFor();
  await shoot(page, 'usage');

  await page.goto('/settings#trial-settings');
  await page.getByTestId('trial-settings').waitFor();
  await page.getByTestId('trial-settings').getByLabel('Most cases per trial').fill('9');
  await page.getByTestId('save-trial-settings').click();
  await page.getByTestId('trial-settings-message').waitFor();
  await page.getByTestId('trial-settings').scrollIntoViewIfNeeded();
  await shoot(page, 'settings-trials');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/review/trials/${trial.id}`);
  await page.getByTestId('results-table').waitFor();
  await shoot(page, 'trial-results-narrow');
  await page.goto('/review/usage');
  await page.getByTestId('usage-group').first().waitFor();
  await shoot(page, 'usage-narrow');
  await page.goto('/review');
  await page.getByTestId('suggestion').first().waitFor();
  await shoot(page, 'review-agents-narrow');

  // The "Used" filter starts under the wrapped rail. Focus scrolls it clear (WCAG 2.2 criterion 2.4.11).
  await page.goto('/review/usage');
  await page.getByTestId('usage-helper').first().waitFor();
  const usedFilter = page.getByRole('group', { name: 'Show calls by what happened next' }).getByRole('button', { name: 'Used', exact: true });
  await usedFilter.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 117));
  await usedFilter.focus();
  await shootView(page, 'usage-focus-narrow');

  // Fields with an error show the danger border.
  await page.goto('/review/trials/new');
  await page.getByTestId('case').first().waitFor();
  await page.getByTestId('definition-form').getByLabel('Name').fill('Keys Checker');
  await page.getByTestId('definition-form').getByLabel('Tools').fill('Read, read files');
  await page.getByTestId('save-draft').click();
  await shoot(page, 'trial-new-written-narrow');
  await page.goto('/settings#trial-settings');
  await page.getByTestId('trial-settings').waitFor();
  await page.getByTestId('trial-settings').getByLabel('Most cases per trial').fill('9');
  await page.getByTestId('save-trial-settings').click();
  await page.getByTestId('trial-settings-message').waitFor();
  // Focus brings the red field into view below the rail.
  await page.getByTestId('trial-settings').getByLabel('Most cases per trial').focus();
  await shootView(page, 'settings-trials-narrow');
  await roomyTrialSettings(request);
});
