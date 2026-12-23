// The terminal panel's pure logic (milestone M21).
import { describe, expect, it } from 'vitest';
import {
  alertButtonLabel,
  AUTOCLOSE_SECONDS,
  autoClosesOn,
  canSignInVolume,
  countdownAnnouncement,
  countdownLabel,
  keepTail,
  lastHttpsLink,
  nextPhase,
  phaseAfterClose,
  phaseLabel,
  phaseSentence,
  phaseTone,
  requestTitle,
  stripAnsi,
  terminalUrl,
  type TerminalPhase,
} from '../src/web/lib/terminal-logic.js';
import type { TerminalInfo } from '../src/shared/terminal.js';

const INFO: TerminalInfo = {
  sessionId: 'abc',
  purpose: 'google',
  signin: 'gcloud',
  title: 'Sign in to Google Cloud',
  container: 'acc-dev-chore-planner',
  containerKind: 'runtime',
  user: 'vscode',
  account: 'The sign-in changes the Google login.',
  command: 'gcloud auth login --update-adc --no-launch-browser',
  idleMinutes: 10,
};

describe('terminal panel logic', () => {
  it('names every phase in words and tones', () => {
    const phases: TerminalPhase[] = [
      { kind: 'connecting' },
      { kind: 'connected' },
      { kind: 'ended', code: 0, signedIn: true, note: null },
      { kind: 'ended', code: 2, signedIn: false, note: null },
      { kind: 'ended', code: null, signedIn: false, note: null },
      { kind: 'error', message: 'Docker said no.' },
    ];
    expect(phases.map(phaseLabel)).toEqual(['Connecting', 'Connected', 'Ended with exit code 0', 'Ended with exit code 2', 'Ended', 'Error']);
    expect(phases.map(phaseTone)).toEqual(['neutral', 'ok', 'ok', 'warn', 'warn', 'danger']);
  });

  it('writes full sentences for the status line', () => {
    expect(phaseSentence({ kind: 'connecting' }, null)).toBe('ACC is preparing the terminal.');
    expect(phaseSentence({ kind: 'connected' }, INFO)).toBe(
      'The terminal runs gcloud auth login --update-adc --no-launch-browser in acc-dev-chore-planner. ACC closes it after 10 minutes without activity.',
    );
    expect(phaseSentence({ kind: 'ended', code: 0, signedIn: true, note: 'ACC recorded the time.' }, INFO)).toBe(
      'The sign-in finished with exit code 0. ACC recorded the time.',
    );
    expect(phaseSentence({ kind: 'ended', code: 1, signedIn: false, note: null }, INFO)).toBe('The command ended with exit code 1, so ACC recorded no sign-in.');
  });

  it('moves between phases on server messages and keeps an exit code after a late error', () => {
    let p: TerminalPhase = { kind: 'connecting' };
    p = nextPhase(p, { type: 'info', info: INFO });
    expect(p.kind).toBe('connecting');
    p = nextPhase(p, { type: 'state', state: 'connected' });
    expect(p.kind).toBe('connected');
    p = nextPhase(p, { type: 'exit', code: 0, signedIn: true, note: null });
    expect(p).toEqual({ kind: 'ended', code: 0, signedIn: true, note: null });
    expect(nextPhase(p, { type: 'error', message: 'late' })).toBe(p);
    expect(nextPhase(p, { type: 'state', state: 'connected' })).toBe(p);
    expect(phaseAfterClose(p)).toBe(p);
    expect(phaseAfterClose({ kind: 'connected' })).toEqual({ kind: 'error', message: 'The connection to ACC closed before the command finished.' });
  });

  it('builds the WebSocket URL from the purpose, the id, and the size only', () => {
    expect(terminalUrl({ protocol: 'http:', host: '127.0.0.1:4317' }, { purpose: 'signin-alert', id: '12' }, 80, 24)).toBe(
      'ws://127.0.0.1:4317/api/terminal/ws?purpose=signin-alert&id=12&cols=80&rows=24',
    );
    expect(terminalUrl({ protocol: 'https:', host: 'localhost:5173' }, { purpose: 'google' }, 100, 30)).toBe(
      'wss://localhost:5173/api/terminal/ws?purpose=google&cols=100&rows=30',
    );
  });

  it('finds the last https link in coloured output and ignores other schemes', () => {
    const out = '\u001b[1mGo to\u001b[0m https://accounts.example/o/auth?x=1&y=2.\r\nthen javascript:alert(1) and http://plain.example';
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
    expect(lastHttpsLink(out)).toBe('https://accounts.example/o/auth?x=1&y=2');
    expect(lastHttpsLink('Open https://github.com/login/device\r\nthen https://github.com/login/device/success)')).toBe('https://github.com/login/device/success');
    expect(lastHttpsLink('no link here http://x.example')).toBeNull();
    expect(keepTail('abc', 'def', 4)).toBe('cdef');
  });

  it('labels the buttons and allows a volume sign-in only where a fill is allowed', () => {
    expect(alertButtonLabel('gcloud')).toBe('Open a terminal to sign in');
    expect(alertButtonLabel('shell')).toBe('Open a shell to fix it');
    expect(requestTitle({ purpose: 'github-volume', id: 'work' })).toBe('Sign in to GitHub for the work account');
    expect(requestTitle({ purpose: 'signin-alert', id: '3' })).toBe('Opening a terminal');
    expect(['ready', 'empty', 'missing', 'wrong', 'mixed', 'unknown', 'error'].map((state) => canSignInVolume({ state: state as never }))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it('auto-closes only on a clean exit, and says so in whole sentences (milestone M26)', () => {
    expect(autoClosesOn({ kind: 'ended', code: 0, signedIn: true, note: null })).toBe(true);
    expect(autoClosesOn({ kind: 'ended', code: 1, signedIn: false, note: null })).toBe(false);
    expect(autoClosesOn({ kind: 'ended', code: null, signedIn: false, note: null })).toBe(false);
    expect(autoClosesOn({ kind: 'error', message: 'Docker said no.' })).toBe(false);
    expect(autoClosesOn({ kind: 'connected' })).toBe(false);

    // Both the visible countdown and the one-time announcement read off the
    // same AUTOCLOSE_SECONDS constant, so changing it needs no other edit.
    expect(countdownLabel(AUTOCLOSE_SECONDS)).toBe(`Closing in ${AUTOCLOSE_SECONDS} seconds`);
    expect(countdownLabel(1)).toBe('Closing in 1 second');
    expect(countdownAnnouncement(AUTOCLOSE_SECONDS)).toBe(
      `This terminal will close itself in ${AUTOCLOSE_SECONDS} seconds. Select Keep it open to stay open, or Close now to close it right away.`,
    );
  });
});
