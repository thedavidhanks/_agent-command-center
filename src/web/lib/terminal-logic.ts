// Pure logic for the browser terminal panel (milestone M21). The Vitest suite
// checks it in test/web-terminal.test.ts.
import type { GhVolumeStatus } from '../../shared/accounts.js';
import {
  TERMINAL_WS_PATH,
  terminalQuery,
  type TerminalInfo,
  type TerminalRequest,
  type TerminalServerMessage,
  type TerminalSignin,
} from '../../shared/terminal.js';

/** Where the panel's connection stands. */
export type TerminalPhase =
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'ended'; code: number | null; signedIn: boolean; note: string | null }
  | { kind: 'error'; message: string };

/** True when the session is over, so the panel may be replaced. */
export function phaseIsOver(p: TerminalPhase): boolean {
  return p.kind === 'ended' || p.kind === 'error';
}

/** The word on the state tag. The tag names the state, so colour never carries it alone. */
export function phaseLabel(p: TerminalPhase): string {
  switch (p.kind) {
    case 'connecting':
      return 'Connecting';
    case 'connected':
      return 'Connected';
    case 'ended':
      return p.code === null ? 'Ended' : `Ended with exit code ${p.code}`;
    case 'error':
      return 'Error';
  }
}

export function phaseTone(p: TerminalPhase): 'neutral' | 'ok' | 'warn' | 'danger' {
  switch (p.kind) {
    case 'connecting':
      return 'neutral';
    case 'connected':
      return 'ok';
    case 'ended':
      return p.code === 0 ? 'ok' : 'warn';
    case 'error':
      return 'danger';
  }
}

/** One or more full sentences for the status line under the terminal. */
export function phaseSentence(p: TerminalPhase, info: TerminalInfo | null): string {
  switch (p.kind) {
    case 'connecting':
      return info ? `ACC is connecting to ${info.container}.` : 'ACC is preparing the terminal.';
    case 'connected':
      return info
        ? `The terminal runs ${info.command} in ${info.container}. ACC closes it after ${info.idleMinutes} minutes without activity.`
        : 'The terminal is connected.';
    case 'ended': {
      const head =
        p.code === null
          ? 'The command ended, and Docker did not report an exit code.'
          : p.code === 0
            ? p.signedIn
              ? 'The sign-in finished with exit code 0.'
              : 'The command finished with exit code 0.'
            : `The command ended with exit code ${p.code}, so ACC recorded no sign-in.`;
      return p.note ? `${head} ${p.note}` : head;
    }
    case 'error':
      return p.message;
  }
}

/** The next phase after a message from the server. An info message leaves the phase alone. */
export function nextPhase(p: TerminalPhase, m: TerminalServerMessage): TerminalPhase {
  switch (m.type) {
    case 'state':
      return phaseIsOver(p) ? p : { kind: m.state };
    case 'exit':
      return { kind: 'ended', code: m.code, signedIn: m.signedIn, note: m.note };
    case 'error':
      // An error after the exit, such as a closing socket, does not hide the exit code.
      return p.kind === 'ended' ? p : { kind: 'error', message: m.message };
    default:
      return p;
  }
}

/** The phase after the socket closed. A close without an exit or an error is an error. */
export function phaseAfterClose(p: TerminalPhase): TerminalPhase {
  return phaseIsOver(p) ? p : { kind: 'error', message: 'The connection to ACC closed before the command finished.' };
}

/** The WebSocket URL for a request. The server reads only the purpose, the id, and the size. */
export function terminalUrl(loc: { protocol: string; host: string }, req: TerminalRequest, cols: number, rows: number): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${loc.host}${TERMINAL_WS_PATH}?${terminalQuery(req)}&cols=${cols}&rows=${rows}`;
}

/** The panel's title before the server sends its info. */
export function requestTitle(req: TerminalRequest): string {
  switch (req.purpose) {
    case 'google':
      return 'Sign in to Google Cloud';
    case 'github-volume':
      return req.id ? `Sign in to GitHub for the ${req.id} account` : 'Sign in to GitHub';
    default:
      return 'Opening a terminal';
  }
}

/** The label of the button on a sign-in alert. */
export function alertButtonLabel(signin: TerminalSignin): string {
  return signin === 'shell' ? 'Open a shell to fix it' : 'Open a terminal to sign in';
}

/** True when ACC would open a sign-in terminal for this split volume. It refuses the same states as a fill. */
export function canSignInVolume(status: Pick<GhVolumeStatus, 'state'>): boolean {
  return status.state === 'ready' || status.state === 'empty' || status.state === 'missing';
}

// ESC sequences: CSI, OSC (ended by BEL or ESC \), and two-byte escapes.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/** The last https link in the text, without trailing punctuation. Other schemes never count. */
export function lastHttpsLink(text: string): string | null {
  const matches = stripAnsi(text).match(/https:\/\/[^\s"'<>`\u0000-\u001f]+/g);
  if (!matches) return null;
  const raw = matches[matches.length - 1]!.replace(/[.,;:!?)\]}]+$/, '');
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Keeps the end of the output, so the link search reads a bounded amount of text. */
export function keepTail(buffer: string, chunk: string, max = 16_384): string {
  const next = buffer + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

/** How long the panel waits before it closes itself after a successful sign-in (milestone M26).
 * Dave set this to 20 seconds on 2026-12-23 at 20:10 UTC, so "Keep it open" has enough time to
 * reach and use from the keyboard; WCAG 2.2.1 (Timing Adjustable) still holds because that
 * button turns the timeout off outright, not just extends it. */
export const AUTOCLOSE_SECONDS = 20;

/** True only for a clean exit, so an error, a non-zero exit, or a disconnect never auto-closes the panel. */
export function autoClosesOn(p: TerminalPhase): boolean {
  return p.kind === 'ended' && p.code === 0;
}

/** The visible, ticking line under the terminal while the countdown runs. It is not itself a live region, so it does not announce every second. */
export function countdownLabel(secondsLeft: number): string {
  return `Closing in ${secondsLeft} second${secondsLeft === 1 ? '' : 's'}`;
}

/** The sentence a polite live region announces once, when the countdown starts. */
export function countdownAnnouncement(seconds: number): string {
  return `This terminal will close itself in ${seconds} seconds. Select Keep it open to stay open, or Close now to close it right away.`;
}
