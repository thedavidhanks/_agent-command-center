// The browser terminal for sign-in (milestone M21, spec sections 6.8 items 3,
// 5, and 9, 6.10 item 1a, and 11 item 6). The server and the browser share
// these types.
//
// The browser never names a container or a command. It names a purpose and
// an ACC id, and the server maps that pair to a container and a command.
import type { Alert } from './alerts.js';

/**
 * What the browser asks for.
 *   1. signin-alert: the id is an open sign-in alert or reminder. The server
 *      reads the runtime and the sign-in from the alert.
 *   2. google: no id. The Settings page asks for a Google sign-in.
 *   3. github-volume: the id is a GitHub account's ID. The server opens a
 *      throwaway container that mounts only that account's login volume.
 */
export const TERMINAL_PURPOSES = ['signin-alert', 'google', 'github-volume'] as const;
export type TerminalPurpose = (typeof TERMINAL_PURPOSES)[number];

export interface TerminalRequest {
  purpose: TerminalPurpose;
  id?: string;
}

/** The sign-in that a terminal runs. A shell has no sign-in command. */
export type TerminalSignin = 'gcloud' | 'gh' | 'sf' | 'shell';

/** What the panel shows about a terminal before and while it runs. */
export interface TerminalInfo {
  sessionId: string;
  purpose: TerminalPurpose;
  signin: TerminalSignin;
  /** A short title, such as "Sign in to Google Cloud". */
  title: string;
  /** The container's name. */
  container: string;
  /** runtime: a project's running container. throwaway: a container that ACC removes when the terminal closes. */
  containerKind: 'runtime' | 'throwaway';
  /** The user inside the container. Always vscode. */
  user: string;
  /** A full sentence that names the account or login volume that the sign-in changes. */
  account: string;
  /** The command that the terminal starts, for display. */
  command: string;
  /** How long the terminal may sit without input or output before ACC closes it. */
  idleMinutes: number;
}

/** Messages from the server. Terminal output travels as binary frames instead. */
export type TerminalServerMessage =
  | { type: 'info'; info: TerminalInfo }
  | { type: 'state'; state: 'connecting' | 'connected' }
  | { type: 'exit'; code: number | null; signedIn: boolean; note: string | null }
  | { type: 'error'; message: string };

/** Messages from the browser. */
export type TerminalClientMessage = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };

/** The WebSocket path of the terminal. */
export const TERMINAL_WS_PATH = '/api/terminal/ws';

/** The largest input message that the server accepts, in characters. A paste larger than this is refused. */
export const MAX_TERMINAL_INPUT = 64 * 1024;

/** The sign-in that an alert's terminal would run, or null when the alert offers no terminal. */
export function alertTerminalSignin(alert: Pick<Alert, 'kind' | 'meta'>): TerminalSignin | null {
  if (alert.kind === 'signin_reminder') return 'gcloud';
  if (alert.kind !== 'signin') return null;
  switch (alert.meta.check) {
    case 'gcloud':
      return 'gcloud';
    case 'gh':
      return 'gh';
    case 'sf':
      return 'sf';
    case 'bitbucket':
      return 'shell';
    default:
      return null;
  }
}

/** Builds the WebSocket query string for a request. */
export function terminalQuery(req: TerminalRequest): string {
  const q = new URLSearchParams({ purpose: req.purpose });
  if (req.id !== undefined) q.set('id', req.id);
  return q.toString();
}
