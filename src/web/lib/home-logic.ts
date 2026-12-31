// The order of Home's conversation list (spec section 6.16, item 1). The
// functions are pure, so the Vitest suite checks them without a browser.
import type { Alert, AlertList } from '../../shared/alerts.js';
import type { HistorySource, OutsideSummary } from '../../shared/history.js';
import type { ConversationSummary } from '../../shared/sessions.js';

/** A row of the list. An alert without a conversation, such as a sign-in, is a row of its own. */
export type HomeItem =
  | { key: string; type: 'conversation'; conversation: ConversationSummary; alerts: Alert[] }
  | { key: string; type: 'alert'; alert: Alert }
  /** A conversation from VS Code or the terminal that ACC did not start (spec section 6.16, item 1.7). */
  | { key: string; type: 'outside'; entry: OutsideSummary; alerts: Alert[] };

export interface HomeList {
  needsYou: HomeItem[];
  /** Conversations whose agent works now, in every project. */
  active: HomeItem[];
  /** Finished replies that Dave may read when he likes. */
  review: HomeItem[];
  later: HomeItem[];
  /** `finished` counts the conversations of finished tasks, which the group folds away. */
  groups: { projectId: number; name: string; items: HomeItem[]; finished: number }[];
}

/** What the right panel shows. */
export type HomeSelection =
  | { type: 'conversation'; id: number }
  | { type: 'alert'; id: number }
  /** An outside conversation, read-only until Dave continues it. */
  | { type: 'outside'; projectId: number; source: HistorySource; sessionId: string }
  /** A new conversation. Without a project, Dave still has to pick one. */
  | { type: 'new'; projectId: number | null; taskId: number | null; picked: boolean };

export const conversationKey = (id: number) => `c${id}`;
export const alertKey = (id: number) => `a${id}`;
export const outsideKey = (o: { projectId: number; source: HistorySource; sessionId: string }) => `o${o.projectId}:${o.source}:${o.sessionId}`;

/** The outside conversation that an alert belongs to: the one whose open prompts hold the alert's prompt. */
export function outsideOf(alert: Alert, outside: OutsideSummary[]): OutsideSummary | null {
  if (alert.promptId === null || alert.conversationId !== null) return null;
  return outside.find((o) => o.openPromptIds.includes(alert.promptId!)) ?? null;
}

/** The time that orders a row inside a project group. */
const rowTime = (item: HomeItem): string =>
  item.type === 'conversation' ? item.conversation.lastActivityAt : item.type === 'outside' ? item.entry.updatedAt : item.alert.createdAt;

/** One sign-in or container can block many conversations, so these alerts stand alone. */
const STANDALONE = new Set<Alert['kind']>(['signin', 'signin_reminder', 'runtime_failed', 'container_choice']);

const byRecent = (a: ConversationSummary, b: ConversationSummary) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.id - a.id;

/** The conversation that an alert belongs to, or null when it stands alone. */
export function conversationOf(alert: Alert, conversations: ConversationSummary[]): ConversationSummary | null {
  if (STANDALONE.has(alert.kind)) return null;
  if (alert.conversationId !== null) return conversations.find((c) => c.id === alert.conversationId) ?? null;
  if (alert.taskId === null) return null;
  return conversations.filter((c) => c.taskId === alert.taskId).sort(byRecent)[0] ?? null;
}

/**
 * Builds the list. Alerts keep the server's order (spec section 6.9, item 5).
 * A conversation shows once: under "Needs you", else under "Later", else under
 * "Active" while its agent works or "Ready to review" after its reply, else in its project's group.
 *
 * Outside conversations follow the same order (spec section 6.16, item 1.7).
 * An open outside prompt puts its conversation under "Needs you" or "Later". A
 * live one goes under "Active". The rest sit in their project's group, sorted
 * by time together with ACC's own conversations.
 */
export function buildHome(
  alerts: Pick<AlertList, 'needYou' | 'later'> & Partial<Pick<AlertList, 'review'>>,
  conversations: ConversationSummary[],
  finishedCounts: Record<string, number> = {},
  projectNames: ReadonlyMap<number, string> = new Map(),
  outside: OutsideSummary[] = [],
): HomeList {
  const rows = new Map<number, Extract<HomeItem, { type: 'conversation' }>>();
  const outsideRows = new Map<string, Extract<HomeItem, { type: 'outside' }>>();
  const place = (list: Alert[]): HomeItem[] => {
    const out: HomeItem[] = [];
    for (const alert of list) {
      const conversation = conversationOf(alert, conversations);
      if (!conversation) {
        const entry = STANDALONE.has(alert.kind) ? null : outsideOf(alert, outside);
        if (!entry) {
          out.push({ key: alertKey(alert.id), type: 'alert', alert });
          continue;
        }
        const key = outsideKey(entry);
        const seen = outsideRows.get(key);
        if (seen) seen.alerts.push(alert);
        else {
          const row = { key, type: 'outside' as const, entry, alerts: [alert] };
          outsideRows.set(key, row);
          out.push(row);
        }
        continue;
      }
      const seen = rows.get(conversation.id);
      if (seen) seen.alerts.push(alert);
      else {
        const row = { key: conversationKey(conversation.id), type: 'conversation' as const, conversation, alerts: [alert] };
        rows.set(conversation.id, row);
        out.push(row);
      }
    }
    return out;
  };
  const needsYou = place(alerts.needYou);
  const later = place(alerts.later);
  // A new reply is on its way, so the old result can wait.
  const review = place((alerts.review ?? []).filter((a) => conversationOf(a, conversations)?.state !== 'running'));

  const active: HomeItem[] = [];
  const groups = new Map<number, HomeList['groups'][number]>();
  for (const c of [...conversations].sort(byRecent)) {
    if (rows.has(c.id)) continue;
    if (c.state === 'running') {
      active.push({ key: conversationKey(c.id), type: 'conversation', conversation: c, alerts: [] });
      continue;
    }
    if (c.finished) continue;
    const group = groups.get(c.projectId) ?? { projectId: c.projectId, name: c.projectName, items: [], finished: 0 };
    group.items.push({ key: conversationKey(c.id), type: 'conversation', conversation: c, alerts: [] });
    groups.set(c.projectId, group);
  }
  const liveOutside: HomeItem[] = [];
  for (const entry of outside) {
    const key = outsideKey(entry);
    if (outsideRows.has(key)) continue;
    const item: HomeItem = { key, type: 'outside', entry, alerts: [] };
    if (entry.live) {
      liveOutside.push(item);
      continue;
    }
    const group = groups.get(entry.projectId) ?? { projectId: entry.projectId, name: entry.projectName, items: [], finished: 0 };
    group.items.push(item);
    groups.set(entry.projectId, group);
  }
  for (const group of groups.values()) group.items.sort((a, b) => rowTime(b).localeCompare(rowTime(a)));
  // A live record changes every few seconds, so its start time keeps the order stable.
  liveOutside.sort((a, b) =>
    a.type === 'outside' && b.type === 'outside' ? (b.entry.startedAt ?? '').localeCompare(a.entry.startedAt ?? '') || a.key.localeCompare(b.key) : 0,
  );
  for (const [key, finished] of Object.entries(finishedCounts)) {
    const projectId = Number(key);
    const group = groups.get(projectId) ?? { projectId, name: projectNames.get(projectId) ?? `Project ${projectId}`, items: [], finished: 0 };
    groups.set(projectId, { ...group, finished });
  }
  return {
    needsYou,
    // A stable order. The latest activity changes every few seconds while agents work.
    active: [...active.sort((a, b) => (a.type === 'conversation' && b.type === 'conversation' ? b.conversation.id - a.conversation.id : 0)), ...liveOutside],
    review,
    later,
    groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.projectId - b.projectId),
  };
}

/** The topic of a conversation: its task, else its own title. Two conversations of one task add their titles. */
export function topicOf(c: ConversationSummary, all: ConversationSummary[]): string {
  const title = c.title ?? `Conversation ${c.id}`;
  if (c.taskName === null) return title;
  const shared = all.some((x) => x.id !== c.id && x.taskId === c.taskId);
  return shared ? `${c.taskName}: ${title}` : c.taskName;
}

const positive = (v: string | null): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Reads the selection from the address, such as "?conversation=12" or "?new=1&project=3&task=none". */
export function parseSelection(search: string): HomeSelection | null {
  const q = new URLSearchParams(search);
  const conversation = positive(q.get('conversation'));
  if (conversation) return { type: 'conversation', id: conversation };
  const o = /^([0-9]+):(host|container):([A-Za-z0-9][A-Za-z0-9_-]{7,127})$/.exec(q.get('outside') ?? '');
  if (o && positive(o[1]!)) return { type: 'outside', projectId: Number(o[1]), source: o[2] as HistorySource, sessionId: o[3]! };
  const alert = positive(q.get('alert'));
  if (alert) return { type: 'alert', id: alert };
  if (!q.has('new')) return null;
  const projectId = positive(q.get('project'));
  const taskId = positive(q.get('task'));
  return { type: 'new', projectId, taskId, picked: projectId !== null && (taskId !== null || q.get('task') === 'none') };
}

export function selectionHref(s: HomeSelection | null): string {
  if (!s) return '/';
  if (s.type === 'conversation') return `/?conversation=${s.id}`;
  if (s.type === 'alert') return `/?alert=${s.id}`;
  if (s.type === 'outside') return `/?outside=${encodeURIComponent(`${s.projectId}:${s.source}:${s.sessionId}`)}`;
  return `/?new=1${s.projectId ? `&project=${s.projectId}` : ''}${s.picked ? `&task=${s.taskId ?? 'none'}` : ''}`;
}

export const itemHref = (item: HomeItem): string =>
  selectionHref(
    item.type === 'conversation'
      ? { type: 'conversation', id: item.conversation.id }
      : item.type === 'outside'
        ? { type: 'outside', projectId: item.entry.projectId, source: item.entry.source, sessionId: item.entry.sessionId }
        : { type: 'alert', id: item.alert.id },
  );

/** The words that name where an outside conversation runs. */
export function outsideWord(entry: Pick<OutsideSummary, 'entrypoint' | 'live'>): string {
  const where = entry.entrypoint === 'cli' ? 'the terminal' : 'VS Code';
  return `${entry.live ? 'Live in' : 'In'} ${where}`;
}

/** The alerts that Dave folded above the message box, and the conversation they belong to (spec section 6.16, item 1.11). */
export interface DockFold {
  key: string | null;
  ids: ReadonlySet<number>;
}

/** True while the fold still holds: Dave is in the same conversation, and every open alert was there when he folded. */
export const dockStaysFolded = (fold: DockFold | null, openKey: string | null, alertIds: readonly number[]): boolean =>
  fold !== null && fold.key === openKey && alertIds.every((id) => fold.ids.has(id));
