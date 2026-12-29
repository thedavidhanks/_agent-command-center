// Browser tests for the sign-in terminal (milestone M21, spec sections 6.8
// items 3 and 9, and 6.10 item 1a). The launcher gives the terminal a fake
// TTY, a fake runtime list, and a fake Docker CLI (see server.mjs, rule 11),
// so no test runs docker or a real sign-in. Every name is invented.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { clearAlerts, expectAccessible, homeAccount, loginVolume, officeAccount, seedAlert } from './helpers.js';
import { AUTOCLOSE_SECONDS, countdownAnnouncement, countdownLabel } from '../../src/web/lib/terminal-logic.js';

const SCREENS = process.env.ACC_SCREENS_DIR ?? '/tmp/acc-screens';
const RUNTIME = 'acc-dev-chore-planner';
const DEFAULT_RUNTIMES = [
  { name: RUNTIME, containerId: 'e2e0'.repeat(16), user: 'vscode', cwd: '/workspaces/chore-planner', volumes: { gcloud: 'gcloud-config', gh: 'gh-config-personal' } },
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
  const strip = page.getByTestId('alert-card').first();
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
// itself. Every test below installs Playwright's clock before the exit and
// advances it past the countdown instead of a real wait, so the suite never
// actually sits through Dave's countdown length.
const COUNTDOWN_LABEL = countdownLabel(AUTOCLOSE_SECONDS);
const COUNTDOWN_ANNOUNCEMENT = countdownAnnouncement(AUTOCLOSE_SECONDS);

/** Opens the Google terminal and types 'ok', which the fake TTY exits with code 0. */
async function openAndFinishSignIn(page: Page, request: APIRequestContext, opts: { clock?: boolean } = {}): Promise<Locator> {
  await googleAlert(request);
  await page.goto('/');
  // Opening the row first also works in a narrow window, which shows the list alone.
  await page.getByTestId('home-row').first().getByRole('link').click();
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  // Installed before the exit, so the countdown's setTimeout chain is already fake by the time it starts.
  if (opts.clock) await page.clock.install();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  return panel;
}

/**
 * Jumps the fake clock past the whole countdown. The countdown reschedules its
 * own one-second setTimeout from a React effect each time it fires, and that
 * effect only runs once the browser's real event loop gets a turn. A single
 * large clock.runFor() call never yields for that, so it only ever fires the
 * one timer that already existed when it was called. Calling it once per
 * second, each a separate await, gives the effect that turn between ticks.
 */
async function advancePastCountdown(page: Page): Promise<void> {
  for (let tick = 0; tick <= AUTOCLOSE_SECONDS; tick++) {
    await page.clock.runFor(1000);
  }
}

test('a successful sign-in closes itself after the countdown, and focus lands where Close puts it', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  const open = page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' });
  await open.click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.clock.install();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-countdown')).toHaveText(COUNTDOWN_LABEL);
  await expect(page.getByTestId('terminal-autoclose-announcer')).toHaveText(COUNTDOWN_ANNOUNCEMENT);
  // Jumps the clock past the countdown instead of waiting out the real seconds.
  await advancePastCountdown(page);
  await expect(panel).toHaveCount(0);
  // The countdown closes exactly as the Close button does, so focus returns to the opener.
  await expect(open).toBeFocused();
  await noOpenTerminals(request);
});

test('Keep it open, clicked with the mouse, cancels the countdown and moves focus to Close', async ({ page, request }) => {
  const panel = await openAndFinishSignIn(page, request, { clock: true });
  const keepOpen = panel.getByTestId('terminal-keep-open');
  // Focus was inside the terminal when the countdown started, so it moves to Keep it open.
  await expect(keepOpen).toBeFocused();
  await keepOpen.click();
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  // Keep it open removes the row that held focus, so focus must land somewhere
  // real: the Close button, the same place Escape already sends it.
  const close = panel.getByRole('button', { name: 'Close the terminal' });
  await expect(close).toBeFocused();
  // Keep it open cancelled the timer, so jumping the clock past the countdown's
  // length should fire nothing: this would catch a timer that survived the cancel.
  await advancePastCountdown(page);
  await expect(panel).toHaveCount(1);
  await close.click();
  await noOpenTerminals(request);
});

test('Keep it open, activated from the keyboard, cancels the countdown and moves focus to Close', async ({ page, request }) => {
  const panel = await openAndFinishSignIn(page, request, { clock: true });
  const keepOpen = panel.getByTestId('terminal-keep-open');
  await expect(keepOpen).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  const close = panel.getByRole('button', { name: 'Close the terminal' });
  await expect(close).toBeFocused();
  // Confirms the cancel survives from the keyboard too, the same as the mouse case above.
  await advancePastCountdown(page);
  await expect(panel).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(panel).toHaveCount(0);
  await noOpenTerminals(request);
});

test('a failed sign-in never starts the auto-close countdown', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.clock.install();
  await page.keyboard.type('nope');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 1');
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  // No countdown ever starts, so jumping the clock past its length fires nothing.
  await advancePastCountdown(page);
  await expect(panel).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
});

test('axe passes while the auto-close countdown shows, in light and dark mode', async ({ page, request }) => {
  const panel = await openAndFinishSignIn(page, request);
  await expect(panel.getByTestId('terminal-countdown')).toHaveText(COUNTDOWN_LABEL);
  // Runs well inside the countdown, so axe reads the panel before it closes itself.
  await bothSchemes(page, 'The terminal panel during the auto-close countdown');
  await shoot(page, panel, 'm26-terminal-autoclose');
  await panel.getByTestId('terminal-keep-open').click();
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});

test('the auto-close countdown fits a 390px screen, with Keep it open and Close now at least 24x24', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openAndFinishSignIn(page, request);
  await expect(panel.getByTestId('terminal-countdown')).toHaveText(COUNTDOWN_LABEL);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, `the page scrolls sideways by ${wide}px`).toBeLessThanOrEqual(1);
  const keepOpen = panel.getByTestId('terminal-keep-open');
  await expect(keepOpen).toBeInViewport();
  const keepOpenBox = await keepOpen.boundingBox();
  expect(keepOpenBox!.width, 'Keep it open is narrower than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  expect(keepOpenBox!.height, 'Keep it open is shorter than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  const closeNow = panel.getByTestId('terminal-close-now');
  await expect(closeNow).toBeInViewport();
  const closeNowBox = await closeNow.boundingBox();
  expect(closeNowBox!.width, 'Close now is narrower than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  expect(closeNowBox!.height, 'Close now is shorter than the 24px WCAG 2.2 target size').toBeGreaterThanOrEqual(24);
  await bothSchemes(page, 'The auto-close countdown at 390px');
  await keepOpen.click();
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await noOpenTerminals(request);
});

test('Escape leaves the terminal, and the keyboard can reach the rest of the page', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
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
  // Escape only moved focus. The command's own session is still open.
  await expect(panel).toHaveCount(1);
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

// Milestone M29: Dave can dismiss the sign-in terminal early, during the
// auto-close countdown, with a "Close now" button or with Escape.
test('Close now ends the countdown at once, and focus lands where Close puts it', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  const open = page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' });
  await open.click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.clock.install();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await expect(panel.getByTestId('terminal-countdown')).toHaveText(COUNTDOWN_LABEL);
  await panel.getByTestId('terminal-close-now').click();
  // Close now ends the session exactly as the Close button does.
  await expect(panel).toHaveCount(0);
  await expect(open).toBeFocused();
  // Jumping the clock past the countdown's length should fire nothing: the
  // panel, and its timer, are already gone.
  await advancePastCountdown(page);
  await noOpenTerminals(request);
});

test('Escape during the countdown closes the panel at once, even with focus on Keep it open', async ({ page, request }) => {
  const panel = await openAndFinishSignIn(page, request, { clock: true });
  const open = page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' });
  const keepOpen = panel.getByTestId('terminal-keep-open');
  // Focus was inside the terminal when the countdown started, so it moved to Keep it open.
  await expect(keepOpen).toBeFocused();
  await page.keyboard.press('Escape');
  // Escape closes at once, through the same onClose the Close button uses,
  // instead of only moving focus the way it does while a command still runs.
  await expect(panel).toHaveCount(0);
  await expect(open).toBeFocused();
  await advancePastCountdown(page);
  await noOpenTerminals(request);
});

test('Escape after a failed sign-in does not close the panel', async ({ page, request }) => {
  await googleAlert(request);
  await page.goto('/');
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
  const panel = page.getByTestId('terminal-panel');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await page.keyboard.type('nope');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 1');
  // A failed sign-in never starts the countdown, so Escape keeps today's
  // behaviour: it moves focus to Close, and never closes the panel outright.
  await expect(panel.getByTestId('terminal-autoclose')).toHaveCount(0);
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Escape');
  const close = panel.getByRole('button', { name: 'Close the terminal' });
  await expect(close).toBeFocused();
  await expect(panel).toHaveCount(1);
  await close.click();
});

test('a failed sign-in shows its exit code and records nothing', async ({ page, request }) => {
  await googleAlert(request);
  const before = ((await (await request.get('/api/settings/signin')).json()) as { lastSignInAt: string | null }).lastSignInAt;
  await page.goto('/');
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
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
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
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

test('a GitHub account signs in in a throwaway container that mounts only its own volume', async ({ page, request }) => {
  const home = await homeAccount(request);
  const office = await officeAccount(request);
  const volume = await loginVolume(request, home.id);
  await request.post('/__e2e/gh-volumes', { data: { volumes: { [volume]: null, [await loginVolume(request, office.id)]: ['octo-office', 'octo-home'] }, imageReady: true } });
  await page.goto('/settings#accounts');
  const card = (name: string) => page.getByTestId('accounts-github').getByRole('listitem', { name, exact: true });
  const panel = page.getByTestId('terminal-panel');

  await card(home.displayName).getByRole('button', { name: /^Sign in/ }).click();
  await expect(panel.getByTestId('terminal-state')).toHaveText('Connected');
  await expect(panel.getByRole('heading', { name: 'Sign in to GitHub as octo-home' })).toBeVisible();
  await expect(panel.getByTestId('terminal-facts')).toContainText(/acc-dev-term-gh-/);
  await expect(panel.getByTestId('terminal-account')).toContainText(`The container mounts only the ${volume} volume`);
  await expect(panel.getByTestId('terminal-account')).toContainText("No other account's volume is mounted.");
  const started = (await fakeCalls(request)).filter((c) => c.kind === 'terminal-container');
  expect(started[started.length - 1]!.mounts).toEqual([`type=volume,source=${volume},target=/home/vscode/.config/gh`]);

  // gh writes the login, then the terminal ends and the card shows the new state.
  await request.post('/__e2e/gh-volumes', { data: { volumes: { [volume]: ['octo-home'] } } });
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('ok');
  await page.keyboard.press('Enter');
  await expect(panel.getByTestId('terminal-state')).toHaveText('Ended with exit code 0');
  await panel.getByRole('button', { name: 'Close the terminal' }).click();
  await expect(card(home.displayName).locator('.tag')).toHaveText('check passed');

  // A volume that already holds two logins refuses a sign-in, as it refuses a fill.
  const before = (await fakeCalls(request)).filter((c) => c.kind === 'terminal-container').length;
  await card(office.displayName).getByRole('button', { name: /^Sign in/ }).click();
  await expect(panel).toContainText('octo-home');
  expect((await fakeCalls(request)).filter((c) => c.kind === 'terminal-container')).toHaveLength(before);
  await noOpenTerminals(request);
});

test('the terminal panel fits a 390px screen', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await googleAlert(request);
  await page.goto('/');
  // A narrow window shows the list first.
  await page.getByTestId('home-row').first().getByRole('link').click();
  await page.getByTestId('alert-card').first().getByRole('button', { name: 'Open a terminal to sign in' }).click();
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
