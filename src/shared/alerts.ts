// Alert types and the order of the "needs you" list (spec sections 5 item 10,
// 6.8, and 6.9). The server and the browser share this file. The ordering
// functions are pure, so tests can check them without a database.

/** The alert kinds. The alerts table in migration 001 allows exactly these. */
export type AlertKind =
  | 'signin'
  | 'signin_reminder'
  | 'question'
  | 'permission'
  | 'runtime_failed'
  | 'conversation_error'
  | 'container_choice'
  | 'task_done';

export const ALERT_KINDS: readonly AlertKind[] = [
  'signin',
  'signin_reminder',
  'question',
  'permission',
  'runtime_failed',
  'conversation_error',
  'container_choice',
  'task_done',
];

export type AlertStatus = 'open' | 'resolved';

export interface Alert {
  id: number;
  kind: AlertKind;
  title: string;
  body: string | null;
  /** The command that fixes a sign-in (spec section 6.8, item 3). */
  fixCommand: string | null;
  projectId: number | null;
  conversationId: number | null;
  taskId: number | null;
  promptId: number | null;
  /** The runtime the alert is about, such as a container name. */
  runtimeId: string | null;
  /** For a permission prompt: whether a helper is still working. */
  helpersActive: boolean;
  dedupeKey: string | null;
  status: AlertStatus;
  postponed: boolean;
  postponedAt: string | null;
  /** When the alert first opened. "Longest waiting" counts from here. */
  createdAt: string;
  /** Later than createdAt after a reminder repeat moved the alert back to the top. */
  raisedAt: string;
  openedAt: string | null;
  resolvedAt: string | null;
  meta: AlertMeta;
}

/** Extra details by kind. Every field is optional. */
export interface AlertMeta {
  /** Runtimes that share one sign-in alert (spec section 6.8, item 4). */
  runtimes?: string[];
  /** The auth check behind a sign-in alert. */
  check?: AuthCheckName;
  /** For a reminder: "night" or "day" (spec section 6.8, items 7 and 8). */
  reminder?: 'night' | 'day';
  /** For a reminder: the boundary that the sign-in must outlast. */
  mustLastUntil?: string;
  /** For a reminder: when the current sign-in ends, if known. */
  signinEndsAt?: string | null;
  /** For a prompt: where it started (spec section 6.7, item 9). */
  source?: 'acc' | 'outside';
  /** For an outside prompt whose hook timed out (spec section 6.7, item 11). */
  answerInVscode?: boolean;
  /** Conversations that a shared sign-in alert covers. */
  conversations?: number[];
  /** The agent ended its reply with this question. Dave answers with a message, so no prompt waits (spec section 6.9, item 5). */
  closingQuestion?: boolean;
  /** The error text behind a failure alert. */
  error?: string;
  [key: string]: unknown;
}

/** The checks that the auth monitor runs (spec sections 6.8 item 2 and 6.10 item 6). */
export type AuthCheckName = 'gcloud' | 'gh' | 'sf' | 'bitbucket';

export interface AlertCounts {
  /** Open alerts that are not postponed. The header and tab title show this. */
  needYou: number;
  /** Postponed alerts (spec section 6.9, item 10). */
  later: number;
  /** Open findings from the Review page. Phase 5 fills this in. Always 0 for now. */
  openFindings: number;
}

export interface AlertList {
  needYou: Alert[];
  later: Alert[];
  /** Finished replies that Dave may read when he likes. They need no action, so no count holds them (spec section 6.9, item 7a). */
  review: Alert[];
  counts: AlertCounts;
}

/** The fields that the order depends on. */
export type OrderableAlert = Pick<Alert, 'id' | 'kind' | 'helpersActive' | 'createdAt' | 'raisedAt'>;

/**
 * The rank of an alert in the "needs you" list (spec section 6.9, item 5).
 * A lower rank comes first.
 *   1. A needed sign-in or a sign-in reminder.
 *   2. A question from AskUserQuestion.
 *   3. A permission prompt whose conversation has no helper still working.
 *   4. Any other permission prompt.
 *   5. A failed runtime or a conversation stopped by an error.
 *   6. A container choice.
 *   7. A finished reply. It has its own list, outside "needs you".
 */
export function alertRank(alert: Pick<Alert, 'kind' | 'helpersActive'>): number {
  switch (alert.kind) {
    case 'signin':
    case 'signin_reminder':
      return 1;
    case 'question':
      return 2;
    case 'permission':
      return alert.helpersActive ? 4 : 3;
    case 'runtime_failed':
    case 'conversation_error':
      return 5;
    case 'container_choice':
      return 6;
    case 'task_done':
      return 7;
  }
}

/** True when a reminder repeat moved the alert back to the top (spec section 6.8, item 10). */
export function wasBumped(alert: Pick<Alert, 'createdAt' | 'raisedAt'>): boolean {
  return alert.raisedAt > alert.createdAt;
}

/**
 * Compares two alerts for the "needs you" list.
 *   1. A lower rank comes first (spec section 6.9, item 5).
 *   2. Within a rank, an alert that a reminder repeat bumped comes first,
 *      with the latest bump on top (spec section 6.8, item 10).
 *   3. Then the alert that has waited longest comes first (spec 6.9, item 6).
 *   4. The ID breaks a tie, so the order is stable.
 * Times are ISO 8601 strings in UTC, so string order equals time order.
 */
export function compareAlerts(a: OrderableAlert, b: OrderableAlert): number {
  const rank = alertRank(a) - alertRank(b);
  if (rank !== 0) return rank;
  const aBumped = wasBumped(a);
  const bBumped = wasBumped(b);
  if (aBumped !== bBumped) return aBumped ? -1 : 1;
  if (aBumped && bBumped && a.raisedAt !== b.raisedAt) return a.raisedAt < b.raisedAt ? 1 : -1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id - b.id;
}

/** Returns a sorted copy. */
export function sortAlerts<T extends OrderableAlert>(alerts: readonly T[]): T[] {
  return [...alerts].sort(compareAlerts);
}

/** False for a finished reply, which Dave only reads. */
export const needsAction = (alert: Pick<Alert, 'kind'>): boolean => alert.kind !== 'task_done';

/**
 * Splits open alerts into the "needs you" list and the Later group, each in
 * order (spec section 6.9, items 5 to 10). Resolved alerts are left out.
 */
export function groupAlerts<T extends OrderableAlert & Pick<Alert, 'postponed' | 'status'>>(
  alerts: readonly T[],
): { needYou: T[]; later: T[]; review: T[] } {
  const all = alerts.filter((a) => a.status === 'open');
  const open = all.filter(needsAction);
  return {
    review: sortAlerts(all.filter((a) => !needsAction(a))),
    needYou: sortAlerts(open.filter((a) => !a.postponed)),
    later: sortAlerts(open.filter((a) => a.postponed)),
  };
}

/** The header text, for example "3 need you, 2 later" (spec section 6.9, item 10). */
export function countsLabel(counts: Pick<AlertCounts, 'needYou' | 'later'>): string {
  const head = `${counts.needYou} ${counts.needYou === 1 ? 'needs' : 'need'} you`;
  return counts.later > 0 ? `${head}, ${counts.later} later` : head;
}

/** The tab title (spec section 6.9, items 2 and 10). Postponed alerts are left out. */
export function tabTitle(needYou: number, base = 'Agent Command Center'): string {
  return needYou > 0 ? `(${needYou}) ${base}` : base;
}
