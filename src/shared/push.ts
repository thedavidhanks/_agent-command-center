// Types for the phone push settings that the server and the browser share
// (Phase 7, milestone M25, GitHub issue #1). Dave chose ntfy on 2026-12-23,
// because he already reads ntfy on his phone. The topic and the token are
// secrets. This file never carries either.

/** The result of the most recent save, test, or send. */
export interface PushLastTest {
  ok: boolean;
  at: string;
  message: string;
}

/** The push settings without the topic or the token. A route may answer only this. */
export interface PushStatus {
  configured: boolean;
  enabled: boolean;
  serverUrl: string;
  /** True once a topic is saved. */
  topicConfigured: boolean;
  /** At most the topic's last 3 characters, or null when no topic is saved. */
  topicLast3: string | null;
  tokenConfigured: boolean;
  /** Minutes to wait before a push, when the alert is still open and not postponed. 0 means at once. */
  delayMinutes: number;
  /** When true, a push never names the project. */
  noProjectNames: boolean;
  savedAt: string | null;
  lastTest: PushLastTest | null;
}

/** The body of PUT /api/settings/push. A missing topic or token keeps the saved one. */
export interface PushSettingsInput {
  serverUrl?: string;
  topic?: string;
  /** null clears a saved token. undefined keeps it. */
  token?: string | null;
  enabled?: boolean;
  delayMinutes?: number;
  noProjectNames?: boolean;
}

export interface PushTestResult {
  ok: boolean;
  message: string;
}

export const DEFAULT_PUSH_SERVER_URL = 'https://ntfy.sh';
/** Dave decided on 2026-12-23 that ACC pushes only after this delay, not at once. The "Push after" field can change it, including to 0 for at once. */
export const DEFAULT_PUSH_DELAY_MINUTES = 2;
