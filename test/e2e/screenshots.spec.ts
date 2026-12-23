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
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${OUT}/${name}-${scheme}.png`, fullPage: true });
  }
}

test('capture every page', async ({ page, request, baseURL }) => {
  test.setTimeout(90_000);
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

  await page.goto('/settings');
  await page.getByTestId('signin-status').waitFor();
  await shoot(page, 'settings');

  await page.goto('/review');
  await shoot(page, 'review');
  await page.goto('/catalog');
  await shoot(page, 'catalog');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTestId('needs-you-list').waitFor();
  await shoot(page, 'home-narrow');
});
