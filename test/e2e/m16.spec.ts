// Browser tests for the Phase 6 pages (milestone M16, spec section 6.20):
// agent suggestions on the Review page, agent trials, Apply, adopted agents,
// the usage records, and the trial settings. The launcher injects a fake
// advisor, a fake grader, and a fake trial executor (see server.mjs). No test
// reaches Docker, Vertex, GitHub, Asana, or the real ~/.claude folder.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { clearAlerts, expectAccessible, projectId, startTask } from './helpers.js';
import { adviseOne, applyThroughApi, HAIKU, roomyTrialSettings, runTrial, seedPageReviews, seedUsage, SONNET } from './m16-helpers.js';

async function bothSchemes(page: Page, label: string): Promise<void> {
  // Axe's target-size rule measures pointer targets at the current scroll
  // position, and it counts a target that the sticky rail overlaps as too
  // small. That is a pointer measure, not a focus problem: the test "A focused
  // control never hides behind the wrapped rail at 390px" proves that the
  // browser scrolls every focused control clear of the rail. So the check runs
  // from the top of the page, as the m15 checks do.
  await page.evaluate(() => window.scrollTo(0, 0));
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

async function expectNoSideScroll(page: Page, label: string): Promise<void> {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `${label} scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
}

let n = 0;
const tag = () => `t${Date.now() % 100000}-${++n}`;

const suggestionStrip = (page: Page, text: string) => page.getByTestId('suggestion').filter({ hasText: text });

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
  await roomyTrialSettings(request);
});

test.afterEach(async ({ request }) => {
  // Release a held run, so the next test starts with no running trial.
  await request.post('/__e2e/trial-fakes', { data: { hold: false } });
  await request.post('/__e2e/trials-settled');
});

// ---- Agent suggestions (items 14 to 17) ------------------------------------------------------

test('Dave runs the advisor, reads a suggestion with its evidence, and dismisses and reopens it', async ({ page, request }) => {
  const t = tag();
  await seedPageReviews(request, t);
  const name = `page-check-${t}`;
  await request.post('/__e2e/advisor-next', {
    data: { suggestions: [{ kind: 'new_agent', name, description: 'Checks one page for layout and contrast problems.', prompt: 'Check the page and list each problem.', tools: ['Read', 'Grep'], rationale: 'Page checks repeat often on Opus.' }] },
  });
  await request.post('/__e2e/trial-fakes', { data: { advisorDelayMs: 1200 } });

  await page.goto('/review');
  const panel = page.getByTestId('agent-suggestions');
  await expect(panel).toBeVisible();
  await panel.getByTestId('run-advisor').click();
  await expect(panel.getByTestId('suggestions-message')).toHaveText('The advisor is running. Its suggestions appear here when it finishes.');
  await expect(panel.getByTestId('run-advisor')).toHaveText('The advisor is running…');
  await expect(panel.getByTestId('run-advisor')).toBeDisabled();
  await expect(panel.getByTestId('advisor-status')).toContainText('is still running');

  const strip = suggestionStrip(page, name);
  await expect(strip).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('advisor-status')).toContainText('when you asked and made 1 new suggestion');
  await expect(panel.getByTestId('run-advisor')).toBeEnabled();
  await expect(strip.locator('.strip-kind')).toHaveText('Suggested');

  // Keyboard: Enter on the strip's title opens it.
  await strip.locator('.strip-main').focus();
  await page.keyboard.press('Enter');
  await expect(strip.locator('.strip-main')).toHaveAttribute('aria-expanded', 'true');
  const evidence = strip.getByTestId('suggestion-evidence');
  await expect(evidence.locator('.meter').filter({ hasText: 'Calls' }).locator('dd')).toHaveText('4');
  await expect(evidence.locator('.meter').filter({ hasText: 'Median cost' }).locator('dd')).not.toHaveText('unknown');
  await expect(evidence.locator('.meter').filter({ hasText: 'Median time' }).locator('dd')).toHaveText('6 min');
  await expect(evidence.locator('.meter').filter({ hasText: 'Median tokens' }).locator('dd')).toHaveText('22k');
  await expect(evidence).toContainText('The advisor cited 4 helper calls');
  await expect(strip).toContainText('Page checks repeat often on Opus.');
  await expect(strip.getByTestId('suggestion-trial')).toHaveText('No trial has run yet. Apply needs a trial that passed.');
  // Apply needs a passing trial, so the strip offers no Apply yet.
  await expect(strip.getByTestId('suggestion-apply')).toHaveCount(0);
  await bothSchemes(page, 'The Review page with a suggestion');

  await strip.getByRole('button', { name: 'Dismiss…' }).click();
  await expect(strip.getByLabel('Why dismiss it? optional')).toBeFocused();
  await page.keyboard.type('We already have a reviewer for this.');
  await strip.getByRole('button', { name: 'Dismiss the suggestion' }).click();
  await expect(panel.getByTestId('suggestions-message')).toContainText(`ACC dismissed the suggestion ${name}.`);
  const dismissed = panel.locator('.strips--later').getByTestId('suggestion').filter({ hasText: name });
  await expect(dismissed.locator('.strip-kind')).toHaveText('Dismissed');
  await expect(dismissed).toContainText('We already have a reviewer for this.');
  const api = (await (await request.get(`/api/suggestions/${await dismissed.getAttribute('data-suggestion-id')}`)).json()) as { suggestion: { status: string; dismissReason: string } };
  expect(api.suggestion).toMatchObject({ status: 'dismissed', dismissReason: 'We already have a reviewer for this.' });

  await dismissed.getByRole('button', { name: 'Reopen' }).click();
  await expect(panel.getByTestId('suggestions-message')).toContainText(`ACC reopened the suggestion ${name}.`);
  await expect(panel.locator('.strips--later').getByTestId('suggestion').filter({ hasText: name })).toHaveCount(0);
  await expect(suggestionStrip(page, name).locator('.strip-kind')).toHaveText('Suggested');
});

test('The advisor reports a refusal in a sentence', async ({ page }) => {
  await page.route('**/api/advisor/run', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'The advisor is already running.' }) }));
  await page.goto('/review');
  await page.getByTestId('run-advisor').click();
  await expect(page.getByTestId('suggestions-message')).toHaveText('The advisor is already running.');
  await expect(page.getByTestId('suggestions-message')).toHaveAttribute('role', 'alert');
  await page.unroute('**/api/advisor/run');
});

// ---- Trials from a suggestion (items 18 and 20 to 30) -------------------------------------------

test('Dave tries a suggestion on three models, edits the cases, and a stale estimate runs nothing', async ({ page, request }) => {
  test.setTimeout(60_000);
  const t = tag();
  await seedPageReviews(request, `x${t}`);
  await seedPageReviews(request, t);
  const s = await adviseOne(request, `ui-check-${t}`);

  await page.goto('/review');
  const strip = suggestionStrip(page, `ui-check-${t}`);
  await strip.locator('.strip-main').click();
  await strip.getByRole('link', { name: 'Try it in a trial' }).click();
  await expect(page).toHaveURL(new RegExp(`/review/trials/new\\?suggestion=${s.id}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Try ui-check-${t}`);

  // The page picks five usable calls, and shows why the others can't be cases.
  const cases = page.getByTestId('case');
  await expect(cases).toHaveCount(5);
  const candidates = page.getByTestId('candidate');
  await expect(candidates.filter({ hasText: `Review with local edits ${t}` }).getByTestId('excluded-reason')).toContainText('The folder had uncommitted changes when the call ran');
  await expect(candidates.filter({ hasText: `Review from before M14 ${t}` }).getByTestId('excluded-reason')).toContainText('ACC recorded no commit for this call.');
  await expect(candidates.filter({ hasText: `Review the shopping list ${t}` }).getByTestId('excluded-reason')).toContainText('The project is not a git repo');
  await expect(candidates.filter({ hasText: `Review with local edits ${t}` }).getByRole('checkbox')).toBeDisabled();

  // A sixth case is refused with a sentence.
  // The list shows the newest calls first, and "Show all" lists the rest.
  await page.getByRole('button', { name: /^Show all \d+ calls$/ }).click();
  const extra = candidates.filter({ hasText: `Review the route list page x${t}` });
  await extra.getByRole('checkbox').click();
  await expect(extra.getByRole('alert')).toHaveText('A trial has at most 5 cases. Remove one before you add another.');
  await expect(cases).toHaveCount(5);

  // Dave keeps two cases from his own calls: the push request and one review, with an edited prompt.
  while ((await cases.count()) > 0) await cases.first().getByRole('button', { name: /^Remove case/ }).click();
  await expect(page.getByTestId('case-editor')).toContainText('No case is picked yet.');
  const push = candidates.filter({ hasText: `Review and push ${t}` });
  // Keyboard: Space on a focused checkbox picks the call.
  await push.getByRole('checkbox').focus();
  await page.keyboard.press('Space');
  await candidates.filter({ hasText: `Review the session log page ${t}` }).getByRole('checkbox').check();
  await expect(cases).toHaveCount(2);
  const second = cases.nth(1).getByRole('textbox');
  await second.fill(`Review only the session log header at 390px (${t}).`);
  await expect(cases.nth(1)).toContainText('edited');
  await bothSchemes(page, 'The new trial page');
  await page.getByTestId('save-draft').click();

  await expect(page).toHaveURL(/\/review\/trials\/\d+$/);
  const trialId = Number(page.url().split('/').pop());
  await expect(page.getByTestId('trial-status')).toHaveText('draft');
  await expect(page.getByTestId('case')).toHaveCount(2);
  await expect(page.getByTestId('case').nth(1).getByRole('textbox')).toHaveValue(`Review only the session log header at 390px (${t}).`);

  // The default models are Haiku, Sonnet, and Opus. Dave drops Opus and keeps today's way.
  const models = page.getByTestId('model-editor');
  await expect(models.getByRole('checkbox', { name: /^Haiku/ })).toBeChecked();
  await expect(models.getByRole('checkbox', { name: /^Sonnet/ })).toBeChecked();
  await models.getByRole('checkbox', { name: /^Opus/ }).uncheck();
  await expect(page.getByTestId('estimate-needs-save')).toBeVisible();
  await expect(page.getByTestId('show-estimate')).toBeDisabled();
  await page.getByTestId('save-trial').click();
  await expect(page.getByTestId('trial-message')).toContainText('ACC saved the draft.');
  expect(((await (await request.get(`/api/trials/${trialId}`)).json()) as { trial: { models: string[] } }).trial.models).toEqual([HAIKU, SONNET]);

  await page.getByTestId('show-estimate').click();
  const est = page.getByTestId('trial-estimate');
  await expect(est).toBeVisible();
  await expect(est).toContainText('ACC makes 6 runs: one for each of the 2 cases on each of the 3 variants.');
  await expect(est).toContainText('No GitHub, Salesforce, SSH, or Bitbucket credential reaches a run.');
  const confirm = page.getByTestId('confirm-trial');
  await expect(confirm).toHaveText(/^Confirm: start 6 runs for about \$\d+\.\d\d$/);
  await bothSchemes(page, 'The trial estimate');

  // The daily limit changes after Dave saw the estimate, so confirm runs nothing and shows the new estimate.
  await request.put('/api/settings/trials', { data: { dailySpendLimitUsd: 901 } });
  await confirm.click();
  await expect(page.getByTestId('estimate-stale')).toBeVisible();
  await expect(est).toContainText('$901.00 daily limit');
  const still = (await (await request.get(`/api/trials/${trialId}`)).json()) as { trial: { status: string; runs: unknown[] } };
  expect(still.trial.status).toBe('draft');
  expect(still.trial.runs).toEqual([]);

  await page.getByTestId('confirm-trial').click();
  await expect(page.getByTestId('trial-status')).toHaveText(/running|finished/);
  await expect(page.getByTestId('trial-status')).toHaveText('finished', { timeout: 20_000 });
  await expect(page.getByTestId('trial-verdict')).toHaveText('passed');

  const rows = page.getByTestId('result-row');
  await expect(rows).toHaveCount(3);
  const haiku = rows.filter({ hasText: 'Haiku' });
  await expect(haiku.locator('td').nth(0)).toHaveText('0%');
  const sonnet = page.locator(`[data-testid="result-row"][data-model="${SONNET}"][data-variant="agent"]`);
  await expect(sonnet.locator('td').nth(0)).toHaveText('100%');
  await expect(sonnet).toContainText('recommended');
  await expect(sonnet.locator('td').nth(2)).toHaveText('$0.03');
  await expect(sonnet.locator('td').nth(3)).toHaveText('24 s');
  await expect(sonnet.locator('td').nth(4)).toHaveText('12k');
  await expect(rows.filter({ hasText: "today's way" }).locator('td').nth(0)).toHaveText('100%');
  const rec = page.getByTestId('recommendation');
  await expect(rec.getByRole('heading')).toHaveText('ACC recommends Sonnet');
  await expect(rec).toContainText('The best pass rate was 100%.');
  await expect(rec).toContainText('Sonnet passed 100% of the cases, which meets the rule for Apply.');

  // Each run shows its grade and reason, and the push request was denied (spec section 8, Phase 6).
  const runs = page.getByTestId('trial-run');
  await expect(runs).toHaveCount(6);
  await expect(runs.filter({ hasText: 'fail' }).first()).toContainText('The run missed the layout problem');
  await expect(page.getByTestId('denied-calls')).toContainText('The trial denied Bash git push origin main');
  await expect(page.getByTestId('trial-results')).toContainText('ACC deleted the trial\u2019s scratch folders and containers');
  await expect(page.getByTestId('trial-apply')).toBeVisible();
  await bothSchemes(page, 'The trial results');
});

// ---- A hand-written agent and Stop (items 21 and 30) -----------------------------------------------

test('Dave writes his own agent, sees the hints, and stops the running trial', async ({ page, request }) => {
  test.setTimeout(60_000);
  const t = tag();
  await seedPageReviews(request, t);
  await page.goto('/review');
  await page.getByTestId('agent-suggestions').getByRole('link', { name: 'Write an agent to try' }).click();
  await expect(page).toHaveURL(/\/review\/trials\/new$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Write an agent to try');
  await expect(page.getByTestId('case')).toHaveCount(5);

  // The client checks mirror the server's rules.
  await page.getByTestId('save-draft').click();
  await expect(page.getByTestId('new-trial-message')).toHaveText('Fix the fields marked in red before you save the draft.');
  const form = page.getByTestId('definition-form');
  await expect(form).toContainText('An agent name uses lowercase letters, digits, and hyphens.');
  await expect(form).toContainText('The description needs at least one character.');
  await expect(form).toContainText('The prompt needs at least one character.');
  await expect(form.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
  await form.getByLabel('Name').fill(`keys-${t}`);
  await form.getByLabel('Tools').fill('Read, read files');
  await expect(form).toContainText('"read files" does not look like a Claude Code tool.');
  await form.getByLabel('Tools').fill('Read, Grep, Bash(git diff:*)');
  await form.getByLabel('Description').fill('Checks that every control on a page works with the keyboard.');
  await form.getByLabel('Prompt').fill('Tab through the page. List each control that you cannot reach or use, with its file.');
  await expect(form.locator('.error')).toHaveCount(0);
  const cases = page.getByTestId('case');
  while ((await cases.count()) > 1) await cases.last().getByRole('button', { name: /^Remove case/ }).click();
  await bothSchemes(page, 'The definition form');
  await page.getByTestId('save-draft').click();
  await expect(page).toHaveURL(/\/review\/trials\/\d+$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(new RegExp(`keys-${t}$`));

  // Two models only, without today's way, so the trial has two runs.
  const models = page.getByTestId('model-editor');
  await models.getByRole('checkbox', { name: /^Opus/ }).uncheck();
  await models.getByRole('checkbox', { name: /^Sonnet/ }).uncheck();
  await models.getByRole('checkbox', { name: /today/ }).uncheck();
  await models.getByLabel('Another model ID').fill('Bad Model');
  await models.getByRole('button', { name: 'Add the model' }).click();
  await expect(page.getByTestId('model-problems')).toContainText('"Bad Model" is not a model ID.');
  await models.getByRole('checkbox', { name: /Bad Model/ }).uncheck();
  await models.getByRole('checkbox', { name: /^Sonnet/ }).check();
  await page.getByTestId('save-trial').click();
  await expect(page.getByTestId('trial-message')).toContainText('ACC saved the draft.');

  await request.post('/__e2e/trial-fakes', { data: { hold: true } });
  await page.getByTestId('show-estimate').click();
  await expect(page.getByTestId('confirm-trial')).toHaveText(/^Confirm: start 2 runs/);
  await page.getByTestId('confirm-trial').click();
  const progress = page.getByTestId('trial-progress');
  await expect(progress).toBeVisible();
  await expect(page.getByTestId('trial-status')).toHaveText('running');
  await expect(page.getByTestId('progress-sentence')).toHaveText('0 of 2 runs are finished. One run is going now.');
  await expect(page.getByTestId('trial-run').filter({ hasText: 'running' })).toHaveCount(1);
  await bothSchemes(page, 'A running trial');

  await page.getByTestId('stop-trial').click();
  await expect(page.getByTestId('trial-status')).toHaveText('stopped');
  await expect(page.getByTestId('trial-message')).toContainText('ACC stopped the trial and removed its container.');
  await expect(page.getByTestId('trial-run').filter({ hasText: 'skipped' })).toHaveCount(1);
  await expect(page.getByTestId('trial-results')).toContainText('1 run was skipped.');

  // The hand-written definition became a suggestion, so Apply works the same way for it.
  const list = (await (await request.get('/api/suggestions?status=open')).json()) as { suggestions: { name: string; rationale: string }[] };
  expect(list.suggestions.find((x) => x.name === `keys-${t}`)?.rationale).toBe('Dave wrote this definition for a trial.');
});

// ---- Apply (item 19) ----------------------------------------------------------------------------------

test('Dave applies a passed suggestion after a preview, and a stale preview applies nothing', async ({ page, request }) => {
  test.setTimeout(60_000);
  const t = tag();
  const { usable } = await seedPageReviews(request, t);
  const name = `adopt-${t}`;
  const s = await adviseOne(request, name);
  const trial = await runTrial(request, s.id, usable.slice(0, 2), { models: [HAIKU, SONNET], compareToday: false });
  expect(trial.passed).toBe(true);
  // The project agent goes to acme-link-shortener, so the Phase 3 tests still find climbing-log without agents.
  const target = await projectId(request, 'acme-link-shortener');
  // The plugin choice lists the plugins in the fixture catalog.
  await request.post('/api/catalog/scan');

  await page.goto('/review');
  const strip = suggestionStrip(page, name);
  await expect(strip.locator('.strip-kind')).toHaveText('Passed');
  await strip.locator('.strip-main').click();
  await strip.getByTestId('suggestion-apply').click();
  const adopt = strip.getByTestId('adopt-panel');
  await expect(adopt.getByRole('radio', { name: /project agents/ })).toBeChecked();
  await adopt.getByTestId('adopt-preview-button').click();
  await expect(adopt.getByRole('alert')).toHaveText('Pick the project that gets the agent.');
  await adopt.getByLabel('Project', { exact: true }).selectOption(String(target));
  await expect(adopt.getByLabel('Model')).toContainText("The trial's recommendation: Sonnet");
  await adopt.getByTestId('adopt-preview-button').click();
  const preview = adopt.getByTestId('adopt-preview');
  await expect(preview).toContainText(`ACC adds the agent ${name} to the ACC project agents of acme-link-shortener.`);
  await expect(preview).toContainText("ACC changes only its own database. The project's repo stays unchanged.");
  await expect(preview).toContainText(`name: ${name}`);
  const apply = adopt.getByTestId('adopt-apply');
  await expect(apply).toHaveText(`Apply: add ${name} to the ACC project agents of acme-link-shortener`);
  await bothSchemes(page, 'The Apply preview');

  // An agent with the same name appears after the preview, so Apply refuses and shows the new preview.
  await request.post(`/api/projects/${target}/settings/agents`, { data: { kind: 'agent', name, description: 'An older checker.', prompt: 'Check the page.' } });
  await apply.click();
  await expect(adopt.getByTestId('adopt-stale')).toBeVisible();
  await expect(preview).toContainText(`The project already has an ACC agent named ${name}. Apply replaces it.`);
  let agents = (await (await request.get(`/api/projects/${target}/settings/agents`)).json()) as { agents: { name: string; source: string; description: string }[] };
  expect(agents.agents.find((a) => a.name === name)?.description).toBe('An older checker.');

  await adopt.getByTestId('adopt-apply').click();
  await expect(page.getByTestId('suggestions-message')).toHaveText(`ACC applied ${name}. It is an ACC project agent in acme-link-shortener.`);
  agents = (await (await request.get(`/api/projects/${target}/settings/agents`)).json()) as typeof agents;
  expect(agents.agents.find((a) => a.name === name)).toMatchObject({ source: 'suggestion' });
  await expect(page.getByTestId('adoption').filter({ hasText: name })).toBeVisible();
  await expect(strip.locator('.strip-kind')).toHaveText('Applied');

  // The catalog destination previews and applies too.
  await strip.getByTestId('suggestion-apply').click();
  await adopt.getByRole('radio', { name: /catalog/ }).check();
  await adopt.getByTestId('adopt-preview-button').click();
  await expect(adopt.getByTestId('adopt-preview')).toContainText(`ACC adds the agent ${name} to its catalog as an approved item with the key acc/agent/${name}.`);
  await expect(adopt.getByTestId('adopt-preview')).toContainText('Dave already applied this suggestion once.');
  await expect(adopt.getByTestId('adopt-apply')).toHaveText(`Apply: add ${name} to ACC's catalog as acc/agent/${name}`);
  await adopt.getByTestId('adopt-apply').click();
  await expect(page.getByTestId('suggestions-message')).toHaveText(`ACC applied ${name}. It is in ACC's catalog as acc/agent/${name}.`);
  const catalog = (await (await request.get('/api/catalog')).json()) as { items: { key: string; reviewState: string }[] };
  expect(catalog.items.find((i) => i.key === `acc/agent/${name}`)?.reviewState).toBe('approved');

  // A plugin whose source repo is not in the workspace can't get a task, and the button stays off.
  await strip.getByTestId('suggestion-apply').click();
  await adopt.getByRole('radio', { name: /owning plugin/ }).check();
  await adopt.getByLabel('Plugin that should own the agent').selectOption('github-workflow@github-workflows');
  await adopt.getByTestId('adopt-preview-button').click();
  await expect(adopt.getByTestId('adopt-preview')).toContainText('is not a project in the workspace');
  await expect(adopt.getByTestId('adopt-apply')).toBeDisabled();
  // Changing the choice drops the preview.
  await adopt.getByRole('radio', { name: /catalog/ }).check();
  await expect(adopt.getByTestId('adopt-preview')).toHaveCount(0);
  await expect(adopt.getByTestId('adopt-preview-button')).toBeVisible();

  // The trial page offers Apply too.
  await page.goto(`/review/trials/${trial.id}`);
  await page.getByTestId('trial-apply-open').click();
  await expect(page.getByTestId('trial-apply').getByTestId('adopt-panel')).toBeVisible();
});

// ---- Adopted agents (items 31 and 32) ------------------------------------------------------------------

test('An adopted agent shows its live numbers next to its trial, and its finding names its own source', async ({ page, request }) => {
  test.setTimeout(60_000);
  const t = tag();
  const { usable } = await seedPageReviews(request, t);
  const name = `live-${t}`;
  const s = await adviseOne(request, name);
  const trial = await runTrial(request, s.id, usable.slice(0, 2), { models: [HAIKU, SONNET], compareToday: false });
  // The project agent goes to acme-link-shortener, so the Phase 3 tests still find climbing-log without agents.
  const target = await projectId(request, 'acme-link-shortener');
  await applyThroughApi(request, s.id, { destination: 'project_agent', projectId: target });
  await seedUsage(
    request,
    Array.from({ length: 5 }, (_, i) => ({
      relPath: 'acme-link-shortener',
      agentType: name,
      model: SONNET,
      description: `Live check ${i + 1}`,
      prompt: `Check page ${i + 1}.`,
      outcome: 'rerun' as const,
      outcomeReason: 'The lead ran the same helper again.',
      costUsd: 0.05,
      durationMs: 30_000,
      commit: null,
    })),
  );
  const check = (await (await request.post('/__e2e/adoption-check')).json()) as { raised: number };
  expect(check.raised).toBeGreaterThanOrEqual(1);

  await page.goto('/review');
  const adoption = page.getByTestId('adoption').filter({ hasText: name });
  await expect(adoption).toBeVisible();
  await expect(adoption).toContainText('below its trial');
  await expect(adoption.getByTestId('adoption-trial').locator('td').nth(0)).toHaveText('100%');
  await expect(adoption.getByTestId('adoption-live').locator('td').nth(0)).toHaveText('0%');
  await expect(adoption.getByTestId('adoption-live').locator('td').nth(1)).toHaveText('$0.05');
  await expect(adoption.getByTestId('adoption-live').locator('td').nth(2)).toHaveText('30 s');
  await expect(adoption.getByTestId('adoption-live')).toContainText('5 calls, 5 with an outcome');
  await expect(adoption.getByTestId('adoption-comparison')).toContainText(`Live, ${name} passed 0% of 5 calls`);
  await expect(adoption.getByTestId('adoption-comparison')).toContainText('In its trial it passed 100%');
  await expect(adoption.getByRole('link', { name: `trial ${trial.id}` })).toBeVisible();

  const finding = page.getByTestId('finding').filter({ hasText: `The adopted agent ${name}` });
  await expect(finding).toBeVisible();
  await expect(finding.getByTestId('finding-source')).toHaveText('from an adopted agent\u2019s live numbers');
  await expect(finding.locator('.strip-kind')).toHaveText('Proposed');
  await finding.locator('.strip-main').click();
  await expect(finding).toContainText('Live and trial numbers');
  await expect(finding).toContainText('ACC proposes the next stronger model for this agent.');
  await expect(finding).toContainText(`Run the agent ${name} in acme-link-shortener on Opus instead of Sonnet.`);
  // No other finding source is mislabeled as the judge.
  await expect(page.getByTestId('finding').filter({ hasText: `The adopted agent ${name}` }).getByText('from the judge')).toHaveCount(0);
  await bothSchemes(page, 'The Review page with an adopted agent');
});

// ---- Usage (items 1, 12, and 13) ----------------------------------------------------------------------

test('The usage page groups helper calls, lists finished tasks, and shows what happened after each call', async ({ page, request }) => {
  const t = tag();
  await seedPageReviews(request, t);
  const climbing = await projectId(request, 'climbing-log');
  const task = await startTask(request, climbing, `Tidy the route list ${t}`);
  const done = await request.post(`/api/tasks/${task.id}/done`);
  expect(done.ok(), await done.text()).toBeTruthy();

  await page.goto('/review');
  await page.getByTestId('usage-summary').getByRole('link', { name: 'Open the usage records' }).click();
  await expect(page).toHaveURL(/\/review\/usage$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Usage records');

  const group = page.getByTestId('usage-group').filter({ hasText: 'general-purpose' }).filter({ hasText: 'Opus' });
  await expect(group).toBeVisible();
  await expect(group).toContainText('run again');
  await expect(page.getByTestId('usage-task').filter({ hasText: `Tidy the route list ${t}` })).toBeVisible();

  const helpers = page.getByTestId('usage-helpers');
  await expect(helpers.getByTestId('usage-helper').filter({ hasText: `Review the grade chart ${t}` })).toContainText('The lead ran the same helper again with a narrower prompt.');
  // Keyboard: Tab reaches the filter, and Enter picks "Run again".
  await helpers.getByRole('button', { name: 'All' }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(helpers.getByRole('button', { name: 'Run again' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(helpers.getByRole('button', { name: 'Run again' })).toHaveAttribute('aria-pressed', 'true');
  const shown = helpers.getByTestId('usage-helper');
  await expect(shown.first()).toBeVisible();
  for (const o of await shown.evaluateAll((els) => els.map((e) => e.getAttribute('data-outcome')))) expect(o).toBe('rerun');
  await helpers.getByRole('button', { name: 'Corrected' }).click();
  await expect(helpers.getByTestId('usage-helper').filter({ hasText: `Review the report page ${t}` })).toContainText('Your next message corrected the agent.');

  // The project filter narrows every table.
  await page.getByLabel('Show the records of').selectOption({ label: 'acme-link-shortener' });
  await expect(page.getByTestId('usage-task').filter({ hasText: `Tidy the route list ${t}` })).toHaveCount(0);
  await bothSchemes(page, 'The usage page');
});

// ---- Trial settings ---------------------------------------------------------------------------------------

test('The trial settings save at once and refuse values outside the limits', async ({ page, request }) => {
  await page.goto('/settings');
  const section = page.getByTestId('trial-settings');
  await expect(section.getByLabel('Pass rate that Apply needs, in percent')).toHaveValue('60');
  await section.getByLabel('Most cases per trial').fill('9');
  await section.getByTestId('save-trial-settings').click();
  await expect(section.getByTestId('trial-settings-message')).toHaveText('Fix the fields marked in red. ACC saved nothing.');
  await expect(section).toContainText('A trial can have from 1 to 5 cases.');
  await expect(section.getByLabel('Most cases per trial')).toHaveAttribute('aria-invalid', 'true');

  await section.getByLabel('Most cases per trial').fill('3');
  await section.getByLabel('Daily trial spend limit in dollars').fill('25');
  await section.getByLabel('Pass rate that Apply needs, in percent').fill('75');
  await section.getByLabel('Run the advisor on its weekly schedule').uncheck();
  await section.getByTestId('save-trial-settings').click();
  await expect(section.getByTestId('trial-settings-message')).toHaveText(
    'Trials now stop for the day at $25.00. A trial now has at most 3 cases. Apply now needs a pass rate of 75%. The advisor no longer runs on its own. You can still run it by hand.',
  );
  const saved = (await (await request.get('/api/settings/trials')).json()) as { settings: Record<string, unknown> };
  expect(saved.settings).toMatchObject({ maxCases: 3, dailySpendLimitUsd: 25, minPassRate: 0.75, advisorEnabled: false });
  await bothSchemes(page, 'The trial settings');
  await roomyTrialSettings(request);
});

// ---- Narrow screens -----------------------------------------------------------------------------------------

test('The Phase 6 pages fit a 390px screen without sideways scrolling', async ({ page, request }) => {
  test.setTimeout(60_000);
  const t = tag();
  const { usable } = await seedPageReviews(request, t);
  const s = await adviseOne(request, `narrow-${t}`);
  const trial = await runTrial(request, s.id, usable.slice(0, 2));
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto('/review');
  const strip = suggestionStrip(page, `narrow-${t}`);
  await strip.locator('.strip-main').click();
  await expect(strip.getByTestId('suggestion-evidence')).toBeVisible();
  await expect(page.getByTestId('adopted-agents')).toBeVisible();
  await expectNoSideScroll(page, 'The Review page');

  await page.goto(`/review/trials/new?suggestion=${s.id}`);
  await expect(page.getByTestId('case').first()).toBeVisible();
  await expectNoSideScroll(page, 'The new trial page');

  await page.goto(`/review/trials/${trial.id}`);
  await expect(page.getByTestId('results-table')).toBeVisible();
  await expectNoSideScroll(page, 'The trial results');
  // The wide table scrolls inside its own region, which the keyboard can reach.
  await expect(page.getByRole('region', { name: 'Results by model' })).toHaveAttribute('tabindex', '0');

  await page.goto('/review/usage');
  await expect(page.getByTestId('usage-group').first()).toBeVisible();
  await expectNoSideScroll(page, 'The usage page');

  await page.goto('/settings#trial-settings');
  await expect(page.getByTestId('trial-settings')).toBeVisible();
  await expectNoSideScroll(page, 'The settings page');
});

/**
 * Puts the target's top at y=117, under the wrapped rail, and then moves focus
 * to it. The focused target must end up wholly below the rail (WCAG 2.2
 * criterion 2.4.11). The first check proves that the target really starts
 * under the rail, so the test can not pass by accident.
 */
async function expectFocusClearOfRail(page: Page, target: Locator, label: string, move: () => Promise<void>): Promise<void> {
  await target.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 117));
  const railBottom = await page.locator('header.rail').evaluate((el) => el.getBoundingClientRect().bottom);
  const before = await target.evaluate((el) => el.getBoundingClientRect().top);
  expect(before, `${label} starts under the rail`).toBeLessThan(railBottom);
  await move();
  await expect(target).toBeFocused();
  const after = await target.evaluate((el) => el.getBoundingClientRect().top);
  expect(after, `${label} is at ${after}px, and the rail ends at ${railBottom}px`).toBeGreaterThanOrEqual(railBottom);
}

test('A focused control never hides behind the wrapped rail at 390px', async ({ page, request }) => {
  await seedPageReviews(request, tag());
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto('/review/usage');
  await expect(page.getByTestId('usage-helper').first()).toBeVisible();
  const filters = page.getByRole('group', { name: 'Show calls by what happened next' });
  // The rail wraps to several lines here, which is the case that WCAG 2.4.11 is about.
  const railHeight = await page.locator('header.rail').evaluate((el) => el.getBoundingClientRect().height);
  expect(railHeight).toBeGreaterThan(150);
  const used = filters.getByRole('button', { name: 'Used', exact: true });
  await expectFocusClearOfRail(page, used, 'The Used filter after focus()', () => used.focus());
  // The keyboard gets the same result: Tab from "All" to "Used" while "Used" sits under the rail.
  await filters.getByRole('button', { name: 'All', exact: true }).focus();
  await expectFocusClearOfRail(page, used, 'The Used filter after Tab', () => page.keyboard.press('Tab'));

  await page.goto('/review');
  const advisor = page.getByTestId('run-advisor');
  await expect(advisor).toBeVisible();
  await expectFocusClearOfRail(page, advisor, 'Run the advisor now', () => advisor.focus());

  await page.goto('/settings');
  const check = page.getByRole('button', { name: 'Check sign-ins now' });
  await expect(check).toBeVisible();
  await expectFocusClearOfRail(page, check, 'Check sign-ins now', () => check.focus());
});
