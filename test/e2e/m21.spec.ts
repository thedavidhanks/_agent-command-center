// Browser tests for the sign-in terminal (milestone M21, spec sections 6.8
// items 3 and 9, and 6.10 item 1a). The launcher gives the terminal a fake
// TTY, a fake runtime list, and a fake Docker CLI (see server.mjs, rule 11),
// so no test runs docker or a real sign-in. Every name is invented.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, expectAccessible, seedAlert } from './helpers.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';
const RUNTIME = 'acc-dev-meal-planner';
const DEFAULT_RUNTIMES = [
  { name: RUNTIME, containerId: 'e2e0'.repeat(16), user: 'vscode', cwd: '/workspaces/meal-planner', volumes: { gcloud: 'gcloud-config', gh: 'gh-config-personal' } },
];

interface FakeCall {
  kind: string;
  container?: string;
  user?: string;
  argv?: string[];
  name?: string;
  mounts?: string[];
}

async function fakeCalls(request: APIRequestContext): Promise<FakeCall[]> {
  return ((await (await request.get('/__e2e/calls')).json()) as { calls: FakeCall[] }).calls;
}

async function setRuntimes(request: APIRequestContext, runtimes: unknown[]): Promise<void> {
  expect((await request.post('/__e2e/terminal-runtimes', { data: { runtimes } })).ok()).toBeTruthy();
}

async function googleAlert(request: APIRequestContext, runtimeId = RUNTIME): Promise<number> {
  return seedAlert(request, {
    kind: 'signin',
    title: 'Sign in to Google Cloud',
    body: `The Google sign-in check failed in ${runtimeId}. Run the fix command in a terminal for ${runtimeId}.`,
    fixCommand: 'gcloud auth login --update-adc',
    runtimeId,
    dedupeKey: `signin:gcloud:runtime:${runtimeId}`,
    meta: { check: 'gcloud', runtimes: [runtimeId] },
  });
}

async function bothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(400);
    await expectAccessible(page, `${label} in ${scheme} mode`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

async function shoot(page: Page, target: ReturnType<Page['getByTestId']>, name: string): Promise<void> {
  if (process.env.CI) return;
  mkdirSync(SCREENS, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForTimeout(300);
    await target.screenshot({ path: `${SCREENS}/${name}-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
}

/** Waits for the open terminal to be idle, with no session left on the server. */
async function noOpenTerminals(request: APIRequestContext): Promise<void> {
  await expect
    .poll(async () => ((await (await request.post('/__e2e/terminal-runtimes', { data: {} })).json()) as { open: number }).open)
    .toBe(0);
}

test.beforeEach(async ({ request }) => {
  await clearAlerts(request);
  await setRuntimes(request, DEFAULT_RUNTIMES);
});

test('a sign-in alert opens a terminal, the sign-in finishes, and ACC records the time', async ({ page, request }) => {
  const before = ((await (await request.get('/api/settings/signin')).json()) as { lastSignInAt: string | null }).lastSignInAt;
  await googleAlert(request);
  await page.goto('/');
  const strip = page.getByTestId('alert-strip').first();
  const open = strip.getByRole('button', { name: 'Open a terminal to sign in' });
  await expect(open).toBeVisible();
  // The Copy button stays as a fallback.
  await expect(strip.getByText('Or run it yourself')).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Copy' })).toBeVisible();
  await shoot(page, strip, 'm21-alert-terminal-button');

  await open.click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByRole('heading', { name: 'Sign in to Google Cloud' })).toBeVisible();
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await expect(panel.getByTestId('terminal-facts')).toContainText(RUNTIME);
  await expect(panel.getByTestId('terminal-facts')).toContainText('project runtime');
  await expect(panel.getByTestId('terminal-facts')).toContainText('vscode');
  await expect(panel.getByTestId('terminal-facts')).toContainText('gcloud auth login --update-adc --no-launch-browser');
  await expect(panel.getByTestId('terminal-account')).toHaveText(
    'The sign-in changes the Google login in the gcloud-config volume. Every runtime that mounts that volume shares it.',
  );
  // The link that the command printed becomes a real link.
  const link = panel.getByTestId('terminal-link').getByRole('link', { name: 'Open the link that the command printed' });
  await expect(link).toHaveAttribute('href', /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  // Focus starts in the terminal.
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
  await bothSchemes(page, 'The terminal panel');
  await shoot(page, panel, 'm21-terminal-panel');

  // The browser sent no container name or command, only the purpose and the alert id.
  const calls = (await fakeCalls(request)).filter((c) => c.kind === 'terminal');
  expect(calls[calls.length - 1]).toEqual({
    kind: 'terminal',
    container: DEFAULT_RUNTIMES[0]!.containerId,
    user: 'vscode',
    argv: ['sh', '-c', expect.stringContaining('exec "$@"'), 'gcloud', 'auth', 'login', '--update-adc', '--no-launch-browser'],
  });

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-status')).toContainText('The sign-in finished with exit code 0. ACC recorded the Google sign-in time as now.');
  await expect
    .poll(async () => ((await (await request.get('/api/settings/signin')).json()) as { lastSignInAt: string | null }).lastSignInAt)
    .not.toBe(before);
  await shoot(page, panel, 'm21-terminal-ended');

  // Close returns focus to the button that opened the terminal.
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await expect(panel).toHaveCount(0);
  await expect(open).toBeFocused();
  await noOpenTerminals(request);
});

// Milestone M26: a successful sign-in (exit code 0) counts down and closes
// itself. The first test uses Playwright's clock to jump past the 5-second
// countdown instead of waiting for it in real time. Pausing the clock before
// the exit broke both focus handling and axe's own internal timers, so the
// other tests here use short real waits instead, well inside the 5-second
// window or just past it.
test('a successful sign-in closes itself after the countdown, and focus lands where Close puts it', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  const open = page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' });
  await open.click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.clock.install();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-countdown')).toHaveText('Closing in 5 seconds');
  await expect(page.getByTestId('terminal-autoclose-announcer')).toHaveText(
    'This terminal will close itself in 5 seconds. Select Keep it open to stay open.',
  );
  // Jumps the clock past the countdown instead of waiting out the real 5 seconds.
  await page.clock.fastForward(6000);
  await expect(panel).toHaveCount(0);
  // The countdown closes exactly as the Close button does, so focus returns to the opener.
  await expect(open).toBeFocused();
  await noOpenTerminals(request);
});

test('Keep it open cancels the countdown, and the terminal stays open until Dave closes it', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  // Focus stays in the terminal up to the exit, as it does after Dave opens one.
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  const keepOpen = panel.getByTestId('terminal-keep-open');
  // Focus was inside the terminal when the countdown started, so it moves to Keep it open.
  await expect(keepOpen).toBeFocused();
  await keepOpen.click();
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  // Clicking Keep it open cancels the real timer, so a wait past the countdown's
  // length proves it, rather than racing a mocked clock against it.
  await page.waitForTimeout(6000);
  await expect(panel).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});

test('a failed sign-in never starts the auto-close countdown', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.keyboard.type('nope');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 1');
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  // No countdown ever starts, so there is nothing for a wait to race against.
  await page.waitForTimeout(1000);
  await expect(panel).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
});

test('axe passes while the auto-close countdown shows, in light and dark mode', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-countdown')).toHaveText('Closing in 5 seconds');
  // Runs well inside the 5-second countdown, so axe reads the panel before it closes itself.
  await bothSchemes(page, 'The terminal panel during the auto-close countdown');
  await shoot(page, panel, 'm26-terminal-autoclose');
  await panel.getByTestId('terminal-keep-open').click();
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});

test('Escape leaves the terminal, and the keyboard can reach the rest of the page', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  const input = page.locator('.xterm-helper-textarea');
  await expect(input).toBeFocused();
  // Tab goes to the shell, so focus stays in the terminal.
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  const close = panel.getByRole('button', { name: 'Close the terminal' });
  await expect(close).toBeFocused();
  // Shift+Tab leaves the panel for the page.
  await page.keyboard.press('Shift+Tab');
  const outside = await page.evaluate(() => !document.querySelector('[data-testid="terminal-panel"]')!.contains(document.activeElement));
  expect(outside).toBe(true);
  // The panel tells Dave how to leave the terminal.
  await expect(panel.getByTestId('terminal-screen')).toHaveAccessibleDescription(/Press Escape to leave it/);
  // Closing from the keyboard ends the session.
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toHaveCount(0);
  await noOpenTerminals(request);
});

test('a failed sign-in shows its exit code and records nothing', async ({ page, request }) => {
  await googleAlert(request);
  const before = ((await (await request.get('/api/settings/signin')).json()) as { lastSignInAt: string | null }).lastSignInAt;
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.keyboard.type('nope');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 1');
  await expect(panel.getByTestId('terminal-status')).toHaveText('The command ended with exit code 1, so ACC recorded no sign-in.');
  const after = ((await (await request.get('/api/settings/signin')).json()) as { lastSignInAt: string | null }).lastSignInAt;
  expect(after).toBe(before);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
});

test('an alert whose runtime stopped shows the error state', async ({ page, request }) => {
  await seedAlert(request, {
    kind: 'signin',
    title: 'Sign in to GitHub',
    fixCommand: 'gh auth login',
    runtimeId: 'vsc-stopped-box',
    dedupeKey: 'signin:gh:runtime:vsc-stopped-box',
    meta: { check: 'gh', runtimes: ['vsc-stopped-box'] },
  });
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Error');
  await expect(panel.getByRole('heading', { name: 'The terminal did not open' })).toBeVisible();
  await expect(panel.getByTestId('terminal-screen')).toBeHidden();
  await expect(panel.getByTestId('terminal-status')).toHaveText(
    'The runtime vsc-stopped-box is not running, or ACC does not know it. Start it, then open the terminal again.',
  );
  await bothSchemes(page, 'The terminal error state');
  await shoot(page, panel, 'm21-terminal-error');
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
});

test('a second terminal waits until Dave closes the first one', async ({ page, request }) => {
  await page.goto('/settings');
  await page.getByTestId('signin-terminal').click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.getByTestId('signin-terminal').click();
  await expect(panel.getByTestId('terminal-busy')).toHaveText(
    'This terminal is still running. Close it before you open another one, because closing ends its command.',
  );
  await expect(page.getByTestId('terminal-panel')).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});

test('Settings signs in to Google in a throwaway container when no runtime runs', async ({ page, request }) => {
  await setRuntimes(request, []);
  await page.goto('/settings');
  await page.getByTestId('signin-terminal').click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await expect(panel.getByTestId('terminal-facts')).toContainText(/acc-dev-term-gcloud-[a-f0-9]{8}/);
  await expect(panel.getByTestId('terminal-facts')).toContainText('throwaway, removed on close');
  await expect(panel.getByTestId('terminal-account')).toHaveText(
    'The container mounts only the gcloud-config volume. The sign-in changes the Google login that every runtime with that volume shares.',
  );
  const started = (await fakeCalls(request)).filter((c) => c.kind === 'terminal-container');
  expect(started[started.length - 1]!.mounts).toEqual(['type=volume,source=gcloud-config,target=/home/vscode/.config/gcloud']);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await expect(page.getByTestId('signin-terminal')).toBeFocused();
  await expect.poll(async () => (await fakeCalls(request)).filter((c) => c.kind === 'terminal-rm').map((c) => c.name)).toContain(started[started.length - 1]!.name);
});

test('a split GitHub volume signs in in a throwaway container that mounts only that volume', async ({ page, request }) => {
  await request.post('/__e2e/gh-volumes', { data: { volumes: { 'gh-config-personal': null, 'gh-config-work': ['octo-office', 'octo-home'] }, imageReady: true } });
  // The volume service keeps its last report, which another spec may have left. Check again first.
  expect((await request.post('/api/settings/github/volumes/check')).ok()).toBeTruthy();
  await page.goto('/settings');
  const personal = page.getByTestId('gh-volume-personal');
  const work = page.getByTestId('gh-volume-work');
  await expect(personal.getByTestId('gh-terminal-personal')).toBeEnabled();
  // A volume that already holds two logins refuses a sign-in, as it refuses a fill.
  await expect(work.getByTestId('gh-terminal-work')).toBeDisabled();
  await shoot(page, personal, 'm21-gh-volume-terminal-button');

  await personal.getByTestId('gh-terminal-personal').click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await expect(panel.getByRole('heading', { name: 'Sign in to GitHub for the personal account' })).toBeVisible();
  await expect(panel.getByTestId('terminal-facts')).toContainText(/acc-dev-term-gh-personal-[a-f0-9]{8}/);
  await expect(panel.getByTestId('terminal-account')).toHaveText(
    "The container mounts only the gh-config-personal volume, which belongs to the personal account. Sign in as octo-home. The other account's volume is not mounted. Docker creates gh-config-personal, because it does not exist yet.",
  );
  const started = (await fakeCalls(request)).filter((c) => c.kind === 'terminal-container');
  expect(started[started.length - 1]!.mounts).toEqual(['type=volume,source=gh-config-personal,target=/home/vscode/.config/gh']);

  // gh writes the login, then the terminal ends and the row shows the new state.
  await request.post('/__e2e/gh-volumes', { data: { volumes: { 'gh-config-personal': ['octo-home'] } } });
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-status')).toContainText("The volume gh-config-personal holds only octo-home, which is the personal account's login.");
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await expect(personal.getByText('signed in')).toBeVisible();
  await noOpenTerminals(request);
});

test('the terminal panel fits a 390px screen', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-strip').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `the page scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
  const box = await panel.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(390);
  await expect(panel.getByRole('button', { name: 'Close the terminal' })).toBeInViewport();
  await expect(panel.getByTestId('terminal-screen')).toBeInViewport();
  await bothSchemes(page, 'The terminal panel at 390px');
  if (!process.env.CI) {
    mkdirSync(SCREENS, { recursive: true });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${SCREENS}/m21-terminal-390-${scheme}.png` });
    }
  }
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});
