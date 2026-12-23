// Browser tests for the Review page, the outside-session hook settings, and the
// host conversation pages (milestone M15, spec sections 6.7, 6.15, 6.19, and
// 6.20). The launcher gives the server fixture Claude folders, a fake judge,
// and a runtime that runs on this machine (see server.mjs). No test reaches
// Docker, Vertex, GitHub, Asana, or the real ~/.claude folder.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { appendFileSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clearAlerts, expectAccessible, projectId } from './helpers.js';

interface Paths {
  root: string;
  volume: string;
  hostClaude: string;
  runtimeClaude: string;
  records: string;
}

const HOST_CLIMBING = '/home/dave/workspace/climbing-log';
const LIVE_SESSION = '7a1c0e52-0000-4000-8000-00000000a002';
const OLD_SESSION = '7a1c0e52-0000-4000-8000-00000000a001';

async function paths(request: APIRequestContext): Promise<Paths> {
  return (await (await request.get('/__e2e/paths')).json()) as Paths;
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Buttons ease their colours for 160 ms. Axe must read the settled colours.
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Fails when the page scrolls sideways at the current viewport. */
async function expectNoSideScroll(page: Page, label: string): Promise<void> {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `${label} scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
}

async function hookSecret(request: APIRequestContext): Promise<string> {
  const r = await request.get('/api/hook/install/host/files/permission-hook.json');
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { secret: string }).secret;
}

async function newConversation(request: APIRequestContext, pid: number, taskId?: number): Promise<{ id: number; sdkSessionId: string; cwd: string }> {
  const r = await request.post('/__e2e/conversation', { data: { projectId: pid, taskId } });
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { conversation: { id: number; sdkSessionId: string; cwd: string } }).conversation;
}

interface JudgeFinding {
  whatWentWrong: string;
  messageIndexes?: number[];
  cause?: string;
  signKind?: string | null;
  proposal?: Record<string, unknown> | null;
}

/** Runs the fake judge on a new conversation and returns the conversation's ID. */
async function judgeFindings(request: APIRequestContext, pid: number, findings: JudgeFinding[]): Promise<number> {
  const c = await newConversation(request, pid);
  expect((await request.post('/__e2e/judge-next', { data: { findings } })).ok()).toBeTruthy();
  const r = await request.post(`/api/review/conversations/${c.id}/judge`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return c.id;
}

const findingStrip = (page: Page, summary: string) => page.getByTestId('finding').filter({ hasText: summary });

let run = 0;
const tag = () => `${Date.now() % 100000}-${++run}`;

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
});

// ---- Hook settings (spec section 6.7, items 12 to 15) --------------------------------------

test('Dave previews and installs the container hook, and a stale preview writes nothing', async ({ page, request }) => {
  const p = await paths(request);
  await page.goto('/settings');
  const section = page.getByTestId('hook-section');
  await expect(section.getByText('dev instance, port 4398')).toBeVisible();
  const container = section.getByTestId('hook-container');
  await expect(container).toContainText('not installed');

  await container.getByTestId('hook-preview-install').click();
  const preview = container.getByTestId('hook-preview');
  await expect(preview).toBeVisible();
  // The e2e server is a dev instance, so the preview warns about its port.
  await expect(preview.getByTestId('dev-instance-warning').first()).toContainText('4318');
  // The diff never shows the secret.
  const secret = await hookSecret(request);
  await expect(preview).not.toContainText(secret);
  await expect(preview).toContainText('(hidden: the secret of this ACC instance)');
  const apply = container.getByTestId('hook-apply');
  await expect(apply).toHaveText(/^Apply: write /);
  await bothSchemes(page, 'The hook install preview');

  // Dave's settings change after the preview, so the apply refuses and shows the new preview.
  const settingsFile = path.join(p.volume, 'settings.json');
  const before = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(settingsFile, JSON.stringify({ ...before, theme: 'light' }, null, 2) + '\n');
  await apply.click();
  await expect(container.getByTestId('hook-stale')).toBeVisible();
  expect(readFileSync(settingsFile, 'utf8')).not.toContain('permission-hook');

  await container.getByTestId('hook-apply').click();
  await expect(container.getByText(/ACC installed the hook/)).toBeVisible();
  await expect(container.locator('.subsection-head .tag')).toHaveText('installed');
  const after = readFileSync(settingsFile, 'utf8');
  expect(after).toContain('permission-hook');
  // Dave's own Stop hook and his changed theme survive the merge.
  expect(after).toContain('echo done');
  expect(after).toContain('"theme": "light"');

  // The removal previews too, and it restores the settings without the hook.
  await container.getByRole('button', { name: 'Preview the removal' }).click();
  await expect(container.getByTestId('hook-preview')).toBeVisible();
  await container.getByTestId('hook-apply').click();
  await expect(container.getByText(/ACC removed the hook/)).toBeVisible();
  expect(readFileSync(settingsFile, 'utf8')).not.toContain('permission-hook');
});

test('The host install shows both platforms, and Check reports the test request', async ({ page, request }) => {
  await page.goto('/settings');
  const host = page.getByTestId('hook-host');
  await expect(host.getByRole('button', { name: 'Windows' })).toHaveAttribute('aria-pressed', 'true');
  await expect(host).toContainText('C:\\Users\\example');
  await expect(host.getByRole('link', { name: 'Download permission-hook.cjs' })).toHaveAttribute('href', /permission-hook\.cjs$/);
  await expect(host.getByRole('link', { name: 'Download permission-hook.json' })).toHaveAttribute('href', /permission-hook\.json$/);
  await expect(host.getByTestId('hook-fragment')).toContainText('PermissionRequest');
  await host.getByRole('button', { name: 'macOS' }).click();
  await expect(host.getByRole('button', { name: 'macOS' })).toHaveAttribute('aria-pressed', 'true');
  await expect(host.getByLabel('Paths on macOS')).toContainText('.claude');

  // The fixture host settings have no hook, so Check shows the change to make.
  await host.getByTestId('host-check').click();
  await expect(host.getByTestId('host-settings-check')).toContainText('has no ACC hook entry yet');
  await expect(host.getByTestId('host-seen')).toContainText('No test request has arrived yet.');

  // A test request from the host arrives, and Check reports it.
  const secret = await hookSecret(request);
  const ping = await request.post('/api/hook/v1/ping', {
    headers: { 'x-acc-hook-secret': secret },
    data: { location: 'host', hookVersion: 1, hostname: 'example-laptop', platform: 'darwin', node: 'v22.24.0' },
  });
  expect(ping.ok(), await ping.text()).toBeTruthy();
  await host.getByTestId('host-check').click();
  await expect(host.getByTestId('host-seen')).toContainText('from example-laptop on Node 22.24.0');
  await expect(host.locator('.subsection-head .tag')).toHaveText('test request seen');
  // axe's target-size check below reads whatever position the page is
  // scrolled to, and the clicks above leave that position wherever Playwright's
  // own auto-scroll last put it. That leftover spot has nothing to do with
  // this section, so pin the scroll to the host section itself before axe
  // runs. scrollIntoView respects html's scroll-padding-top (base.css), which
  // clears the sticky rail, so this settles on the same rail-safe position
  // every run, regardless of how tall some unrelated section elsewhere on the
  // page happens to be.
  await host.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await bothSchemes(page, 'The host install steps');

  // The section works from the keyboard.
  await host.getByRole('button', { name: 'Windows' }).focus();
  await page.keyboard.press('Enter');
  await expect(host.getByRole('button', { name: 'Windows' })).toHaveAttribute('aria-pressed', 'true');
});

test('Dave sets the judge daily limit on the Settings page', async ({ page, request }) => {
  await page.goto('/settings#judge-limit');
  const section = page.getByTestId('judge-limit');
  await expect(section.getByTestId('judge-today')).toContainText('Today the judge ran');
  await section.getByLabel('Most runs per day').fill('50');
  await section.getByLabel('Minutes to wait after idle').press('Enter');
  await expect(section.getByText('The judge now runs at most 50 times a day.')).toBeVisible();
  const saved = (await (await request.get('/api/settings/review')).json()) as { settings: { judgeDailyLimit: number } };
  expect(saved.settings.judgeDailyLimit).toBe(50);
  await section.getByLabel('Most runs per day').fill('lots');
  await section.getByRole('button', { name: 'Save the judge settings' }).click();
  await expect(section.getByRole('alert')).toContainText('whole numbers');
  // A sticky header over a field near the top would confuse the target-size check.
  await page.evaluate(() => window.scrollTo(0, 0));
  await bothSchemes(page, 'The judge limit section');
  // The limit stays high enough for the later tests, and then it goes back to the default.
  expect((await request.put('/api/settings/review', { data: { judgeDailyLimit: 20 } })).ok()).toBeTruthy();
});

// ---- Outside prompts (spec section 6.7, items 7 to 11) -------------------------------------

test('An outside prompt says where it came from, and its rule applies to the session only', async ({ page, request }) => {
  const secret = await hookSecret(request);
  const open = async (command: string) => {
    const r = await request.post('/api/hook/v1/prompts', {
      headers: { 'x-acc-hook-secret': secret },
      data: {
        hookVersion: 1,
        location: 'host',
        hostname: 'example-laptop',
        sessionId: `outside-${tag()}`,
        cwd: HOST_CLIMBING,
        toolName: 'Bash',
        toolInput: { command },
        permissionSuggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm run build:*' }], behavior: 'allow', destination: 'session' }],
      },
    });
    expect(r.status(), await r.text()).toBe(201);
    return ((await r.json()) as { promptId: number }).promptId;
  };
  const promptId = await open('npm run build');

  await page.goto('/');
  const strip = page.getByTestId('alert-strip').first();
  await expect(strip.getByText('started in VS Code')).toBeVisible();
  // The first alert opens by itself.
  await expect(strip.locator('.strip-main')).toHaveAttribute('aria-expanded', 'true');
  await expect(strip.getByTestId('outside-note')).toContainText('started in VS Code');
  await expect(strip.getByTestId('outside-note')).toContainText(HOST_CLIMBING);
  await strip.getByRole('button', { name: /Allow always in this session…/ }).click();
  await expect(strip.getByText('Rule for this VS Code session only')).toBeVisible();
  await expect(strip.getByTestId('session-only')).toContainText('ACC stores no project rule');
  await bothSchemes(page, 'An outside prompt');

  // The hook gives up waiting, so the alert says to answer in VS Code.
  const released = await request.post(`/api/hook/v1/prompts/${promptId}/release`, { headers: { 'x-acc-hook-secret': secret }, data: { reason: 'time_limit' } });
  expect(released.ok()).toBeTruthy();
  await expect(page.getByTestId('alert-strip').first().getByText('answer in VS Code')).toBeVisible();
  await expect(page.getByTestId('answer-in-vscode')).toBeVisible();
});

// ---- Host conversations (spec section 6.15) -------------------------------------------------

test('Dave continues a host conversation, and a live one asks first', async ({ page, request }) => {
  const climbing = await projectId(request, 'climbing-log');
  const p = await paths(request);
  // The newsletter record changes now, so ACC treats it as live.
  const folder = HOST_CLIMBING.replace(/[^A-Za-z0-9]/g, '-');
  const now = new Date();
  utimesSync(path.join(p.records, folder, `${LIVE_SESSION}.jsonl`), now, now);

  await page.goto(`/conversations?project=${climbing}`);
  const list = page.getByTestId('history-list');
  const live = list.getByTestId('history-entry').filter({ hasText: 'Draft the gym newsletter' });
  await expect(live.getByText('live', { exact: true })).toBeVisible();
  await live.locator('.strip-main').click();
  await live.getByTestId('continue-go').click();
  await expect(live.getByTestId('continue-live')).toBeVisible();
  await bothSchemes(page, 'The live continue warning');
  await live.getByRole('textbox', { name: /First message/ }).fill('Make it shorter.');
  await live.getByTestId('continue-anyway').click();
  await expect(page).toHaveURL(new RegExp(`/projects/${climbing}\\?conversation=\\d+`));
  const chat = page.getByTestId('loose-chat');
  await expect(chat).toContainText('Draft a short newsletter about the new slab wall.');
  // The first message goes out as soon as the conversation continues.
  await expect(chat).toContainText('Fake agent received: Make it shorter.');

  // An old record continues at once, and the keyboard opens it.
  await page.goto(`/conversations?project=${climbing}`);
  const old = page.getByTestId('history-entry').filter({ hasText: 'Sort routes by setter' });
  await old.locator('.strip-main').focus();
  await page.keyboard.press('Enter');
  await expect(old.getByTestId('continue-go')).toHaveText('Continue in ACC: copy the record into the runtime');
  await old.getByTestId('continue-go').click();
  await expect(page).toHaveURL(new RegExp(`/projects/${climbing}\\?conversation=\\d+`));
  await expect(page.getByTestId('loose-chat')).toContainText('Sort the route list by setter name.');
  expect(readFileSync(path.join(p.runtimeClaude, 'projects', `-workspaces-project-${climbing}`, `${OLD_SESSION}.jsonl`), 'utf8')).toContain('setter');

  // The project page lists the same records, now marked as continued.
  await page.goto(`/projects/${climbing}`);
  const panel = page.getByTestId('host-conversations');
  await expect(panel.getByTestId('history-entry').filter({ hasText: 'Sort routes by setter' }).getByText('continued in ACC')).toBeVisible();
  await bothSchemes(page, 'The project page with host conversations');
});

test('Dave hands a conversation to VS Code and brings it back', async ({ page, request }) => {
  const climbing = await projectId(request, 'climbing-log');
  const c = await newConversation(request, climbing);
  await page.goto(`/projects/${climbing}?conversation=${c.id}`);
  const chat = page.getByTestId('loose-chat');
  await chat.getByTestId('continue-in-vscode').click();
  const confirm = chat.getByTestId('handoff-confirm');
  await expect(confirm.getByTestId('handoff-go')).toHaveText('Move to VS Code: end ACC’s Claude process');
  await bothSchemes(page, 'The handoff confirmation');
  await confirm.getByTestId('handoff-go').click();

  const panel = chat.getByTestId('in-vscode');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('unverified link')).toBeVisible();
  await expect(panel.getByTestId('vscode-link')).toHaveAttribute('href', /^vscode:\/\//);
  await expect(panel.getByTestId('resume-command')).toContainText(`claude --resume ${c.sdkSessionId}`);
  await expect(chat.getByRole('textbox', { name: /message/i })).toHaveCount(0);
  await bothSchemes(page, 'The in-VS-Code panel');

  // The conversation is listed as in VS Code.
  await page.goto('/conversations');
  await expect(page.getByTestId('in-vscode-list')).toContainText('Add grade filters to the route list');
  await page.goto(`/projects/${climbing}?conversation=${c.id}`);

  // VS Code wrote a turn just now, so bringing it back asks first.
  const rec = await request.post('/__e2e/runtime-record', {
    data: { sessionId: c.sdkSessionId, cwd: c.cwd, turns: [{ user: 'Rename byGrade to filterByGrade.', assistant: 'I renamed it in both files.' }] },
  });
  expect(rec.ok()).toBeTruthy();
  await page.getByTestId('bring-back').click();
  await expect(page.getByTestId('bring-back-live')).toBeVisible();
  await page.getByRole('button', { name: 'Bring it back anyway: I closed it in VS Code' }).click();
  await expect(page.getByTestId('in-vscode')).toHaveCount(0);
  await expect(page.getByTestId('loose-chat')).toContainText('Rename byGrade to filterByGrade.');
});

test('A handoff refuses while a prompt is open and offers to stop the reply', async ({ page, request }) => {
  const climbing = await projectId(request, 'climbing-log');
  const c = await newConversation(request, climbing);
  await page.goto(`/projects/${climbing}?conversation=${c.id}`);
  const chat = page.getByTestId('loose-chat');
  await chat.getByTestId('continue-in-vscode').click();
  await expect(chat.getByTestId('handoff-confirm')).toBeVisible();
  // The agent asks a question after Dave opened the confirmation.
  const seeded = await request.post('/__e2e/prompt', { data: { projectId: climbing, conversationId: c.id, kind: 'permission', toolName: 'Bash', input: { command: 'npm test' } } });
  expect(seeded.ok()).toBeTruthy();
  await chat.getByTestId('handoff-go').click();
  await expect(chat.getByTestId('handoff-error')).toContainText('waiting for an answer');
  await chat.getByRole('button', { name: 'Stop the reply and move the conversation' }).click();
  await expect(chat.getByTestId('in-vscode')).toBeVisible();
});

// ---- Went wrong (spec section 6.19, item 6) ---------------------------------------------------

test('Dave flags a message as gone wrong, and the flag waits on the Review page', async ({ page, request }) => {
  const portal = await projectId(request, 'employee-portal');
  const c = await newConversation(request, portal);
  await page.goto(`/projects/${portal}?conversation=${c.id}`);
  const entry = page.locator('.chat-entry--dave').first();
  await entry.hover();
  await entry.getByTestId('went-wrong').click();
  const reason = `It ignored the sort order ${tag()}`;
  await page.getByLabel('What went wrong? The judge reads your reason.').fill(reason);
  await bothSchemes(page, 'The Went wrong form');
  await page.getByRole('button', { name: 'Flag the message' }).click();
  await expect(page.getByText('ACC flagged this message.')).toBeVisible();

  await page.goto('/review');
  const flagged = page.getByTestId('finding').filter({ hasText: reason });
  await expect(flagged.locator('.strip-kind')).toHaveText('Flagged');
  // Findings never reach the needs-you list.
  const alerts = (await (await request.get('/api/alerts')).json()) as { needYou: { title: string }[] };
  expect(alerts.needYou.map((a) => a.title).join('\n')).not.toContain(reason);
});

// ---- The Review page (spec sections 6.19 and 6.20) ------------------------------------------

test('Dave applies a project rule from a finding, and a stale preview changes nothing', async ({ page, request }) => {
  const portal = await projectId(request, 'employee-portal');
  const t = tag();
  const summary = `The agent ran every test instead of one file ${t}`;
  const rule = `Run only the tests for the changed files ${t}.`;
  await judgeFindings(request, portal, [{ whatWentWrong: summary, messageIndexes: [0, 2], cause: 'missing_instruction', signKind: 'corrected', proposal: { kind: 'project_rule', summary: 'Adds a test rule.', text: rule } }]);

  await page.goto('/review');
  await expect(page.getByTestId('review-count')).not.toHaveText('0');
  const group = page.getByTestId('finding-group').filter({ hasText: 'employee-portal' });
  const strip = findingStrip(page, summary);
  await expect(group).toContainText(summary);
  await expect(strip.locator('.strip-kind')).toHaveText('Proposed');
  await strip.locator('.strip-main').click();
  await expect(strip.locator('.evidence-list a').first()).toHaveAttribute('href', new RegExp(`/projects/${portal}\\?conversation=\\d+&message=\\d+`));
  await strip.getByRole('button', { name: 'Apply…' }).click();
  await expect(strip.getByTestId('finding-preview')).toContainText(rule);
  await bothSchemes(page, 'The Review page with a preview');

  // A rule arrives from Project settings after the preview, so the plan is stale.
  expect((await request.post(`/api/projects/${portal}/settings/rules`, { data: { text: `Use tabs ${t}.` } })).status()).toBe(201);
  await strip.getByTestId('apply-finding').click();
  await expect(strip.getByTestId('stale-plan')).toBeVisible();
  await expect(strip.getByTestId('finding-preview')).toContainText(`Use tabs ${t}.`);
  const rules = (await (await request.get(`/api/projects/${portal}/settings/rules`)).json()) as { rules: { text: string }[] };
  expect(rules.rules.map((r) => r.text)).not.toContain(rule);

  await strip.getByTestId('apply-finding').click();
  await expect(page.getByTestId('review-message')).toContainText(`ACC applied the change for: ${summary}`);
  await expect(findingStrip(page, summary)).toHaveCount(0);
  const after = (await (await request.get(`/api/projects/${portal}/settings/rules`)).json()) as { rules: { text: string }[] };
  expect(after.rules.map((r) => r.text)).toContain(rule);

  // The applied change has too few later conversations to judge.
  const applied = page.getByTestId('applied-change').filter({ hasText: 'employee-portal' }).first();
  await expect(applied).toContainText('too few conversations to tell');
});

test('A global CLAUDE.md change shows the exact text, and Check confirms it', async ({ page, request }) => {
  const meal = await projectId(request, 'claude-convos/meal-planner');
  const p = await paths(request);
  const t = tag();
  const summary = `The summary ran long ${t}`;
  const line = `8. Keep a summary under five sentences (${t}).`;
  await judgeFindings(request, meal, [{ whatWentWrong: summary, cause: 'ignored_rule', proposal: { kind: 'global_claude_md', summary: 'Adds a line about summaries.', text: line } }]);

  await page.goto('/review');
  const strip = findingStrip(page, summary);
  await expect(strip.getByText('you edit it by hand')).toBeVisible();
  await strip.locator('.strip-main').click();
  await strip.getByRole('button', { name: 'Apply…' }).click();
  await expect(strip.getByTestId('manual-change')).toContainText('C:\\Users\\example');
  await expect(strip.getByTestId('manual-text')).toContainText(line);
  await expect(strip.getByRole('button', { name: /Copy/ }).first()).toBeVisible();
  await strip.getByTestId('apply-finding').click();
  await expect(strip.locator('.strip-kind')).toHaveText('Check');

  // The check fails until Dave makes the change, then it passes.
  await strip.getByTestId('check-manual').click();
  await expect(strip.getByRole('alert')).toBeVisible();
  appendFileSync(path.join(p.hostClaude, 'CLAUDE.md'), `${line}\n`);
  await strip.getByTestId('check-manual').click();
  await expect(findingStrip(page, summary)).toHaveCount(0);
});

test('Dave dismisses one finding with a reason and moves another to later', async ({ page, request }) => {
  const meal = await projectId(request, 'claude-convos/meal-planner');
  const t = tag();
  const dismissMe = `The agent misread the recipe file ${t}`;
  const laterMe = `The agent asked twice about the store ${t}`;
  await judgeFindings(request, meal, [
    { whatWentWrong: dismissMe, cause: 'unclear_request', proposal: null },
    { whatWentWrong: laterMe, cause: 'missing_instruction', proposal: { kind: 'project_rule', summary: 'Names the store.', text: `Shop at the corner store ${t}.` } },
  ]);

  await page.goto('/review');
  const d = findingStrip(page, dismissMe);
  await expect(d.locator('.strip-kind')).toHaveText('No change');
  // The keyboard opens a finding.
  await d.locator('.strip-main').focus();
  await page.keyboard.press('Enter');
  await d.getByRole('button', { name: 'Dismiss…' }).click();
  await expect(d.getByLabel(/Why dismiss it/)).toBeFocused();
  await page.keyboard.type('It read the file correctly the second time.');
  await d.getByRole('button', { name: 'Dismiss the finding' }).click();
  await expect(page.getByTestId('review-message')).toContainText('ACC dismissed the finding.');
  await expect(findingStrip(page, dismissMe)).toHaveCount(0);

  const l = findingStrip(page, laterMe);
  await l.locator('.strip-main').click();
  await l.getByRole('button', { name: 'Later' }).click();
  await expect(page.locator('.strips--later').getByTestId('finding').filter({ hasText: laterMe })).toBeVisible();
});

test('Five one-time approvals produce an "Always allow" proposal', async ({ page, request }) => {
  const travel = await projectId(request, 'claude-convos/travel-assistant');
  for (let i = 0; i < 5; i++) {
    const r = await request.post('/__e2e/prompt', { data: { projectId: travel, kind: 'permission', toolName: 'Bash', input: { command: `npm run itinerary -- day${i}` } } });
    const { promptId } = (await r.json()) as { promptId: number };
    expect((await request.post(`/api/prompts/${promptId}/answer`, { data: { decision: 'allow_once' } })).ok()).toBeTruthy();
  }
  await page.goto('/review');
  const panel = page.getByTestId('always-allow');
  const strip = panel.getByTestId('finding').filter({ hasText: 'Bash(npm run itinerary:*)' });
  await expect(strip.locator('.strip-kind')).toHaveText('Allow');
  // The proposal stays out of the project groups.
  await expect(page.getByTestId('open-findings').getByText('Bash(npm run itinerary:*)')).toHaveCount(0);
  await strip.locator('.strip-main').click();
  await strip.getByRole('button', { name: 'Apply…' }).click();
  await expect(strip.getByTestId('apply-finding')).toHaveText('Apply: add the ACC allow rule Bash(npm run itinerary:*)');
  await strip.getByTestId('apply-finding').click();
  await expect(panel.getByText('Bash(npm run itinerary:*)')).toHaveCount(0);
  const rules = (await (await request.get(`/api/projects/${travel}/settings/permission-rules`)).json()) as { permissionRules: { rule: string }[] };
  expect(rules.permissionRules.map((r) => r.rule)).toContain('Bash(npm run itinerary:*)');
});

test('The Review page shows the main number, the judge, and passes axe and a narrow screen', async ({ page }) => {
  await page.goto('/review');
  await expect(page.getByTestId('per-task')).toBeVisible();
  await expect(page.getByTestId('interactions')).toContainText('By week');
  await expect(page.getByTestId('judge-status')).toContainText(/runs today/i);
  await expect(page.getByTestId('judge-cost')).toHaveText(/^\$/);
  await expect(page.getByTestId('judge-status').getByRole('link', { name: /limit/i })).toHaveAttribute('href', '/settings#judge-limit');
  // The rail counts the open findings.
  await expect(page.getByRole('link', { name: /Review/ }).first()).toBeVisible();
  await bothSchemes(page, 'The Review page');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const url of ['/review', '/conversations', '/settings']) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    await expectNoSideScroll(page, url);
  }
  await page.goto('/conversations');
  await bothSchemes(page, 'The Conversations page');
});

// ---- ACC project agents (spec section 6.19, item 15) ------------------------------------------

test('Dave adds and deletes an ACC project agent', async ({ page, request }) => {
  const meal = await projectId(request, 'claude-convos/meal-planner');
  await page.goto(`/projects/${meal}/settings`);
  const section = page.getByTestId('agents-section');
  await section.getByRole('button', { name: 'Add an agent or skill' }).click();
  const form = section.getByTestId('agent-form');
  await form.getByLabel('Name').fill('list-checker');
  await form.getByLabel('Description').fill('Checks a shopping list against the pantry.');
  await form.getByLabel('Prompt').fill('Compare the list with the pantry file and name what is missing.');
  await form.getByLabel(/Tools/).fill('Read, Grep');
  await bothSchemes(page, 'The project agent form');
  await form.getByRole('button', { name: 'Add the agent' }).click();
  await expect(section.getByText('ACC added the project agent list-checker.')).toBeVisible();
  const row = section.getByTestId('project-agent').filter({ hasText: 'list-checker' });
  await expect(row).toContainText('Tools: Read, Grep.');

  // The same name replaces the agent.
  await section.getByRole('button', { name: 'Add an agent or skill' }).click();
  await form.getByLabel('Name').fill('list-checker');
  await expect(form.getByText('Saving replaces it.')).toBeVisible();
  await form.getByRole('button', { name: 'Cancel' }).click();

  await row.getByRole('button', { name: 'Delete the agent list-checker' }).click();
  await expect(section.getByText('ACC deleted the project agent list-checker.')).toBeVisible();
  await expect(section.getByTestId('project-agent').filter({ hasText: 'list-checker' })).toHaveCount(0);
});
