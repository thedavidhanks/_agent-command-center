// Builds the short push text for one or more "needs you" alerts (Phase 7,
// milestone M25, GitHub issue #1, item 4). A push holds only the alert kind
// and, unless "no project names" is on, the project name. It never holds
// file contents, code, prompts, tool input, tokens, paths, or a URL that
// points at ACC.
import type { AlertKind } from '../../shared/alerts.js';
import { sanitizeProjectName, type PushMessage, type PushPriority } from './sender.js';

export interface PushItem {
  kind: AlertKind;
  /** The project's display name, never its path. Null for an alert with no project. */
  projectName: string | null;
}

const KIND_LABEL: Record<AlertKind, string> = {
  signin: 'Sign-in needed',
  signin_reminder: 'Sign-in reminder',
  question: 'Question',
  permission: 'Permission needed',
  runtime_failed: 'Runtime failed',
  conversation_error: 'Conversation stopped with an error',
  container_choice: 'Container choice needed',
  task_done: 'Result ready to review',
};

const KIND_PRIORITY: Record<AlertKind, PushPriority> = {
  signin: 'high',
  signin_reminder: 'high',
  question: 'high',
  permission: 'default',
  runtime_failed: 'high',
  conversation_error: 'high',
  container_choice: 'default',
  task_done: 'low',
};

const KIND_TAG: Record<AlertKind, string> = {
  signin: 'lock',
  signin_reminder: 'lock',
  question: 'question',
  permission: 'warning',
  runtime_failed: 'rotating_light',
  conversation_error: 'rotating_light',
  container_choice: 'package',
  task_done: 'white_check_mark',
};

const PRIORITY_RANK: Record<PushPriority, number> = { min: 0, low: 1, default: 2, high: 3, urgent: 4 };

export function kindLabel(kind: AlertKind): string {
  return KIND_LABEL[kind];
}

function describeItem(item: PushItem, noProjectNames: boolean): string {
  const label = kindLabel(item.kind);
  if (noProjectNames || !item.projectName) return label;
  return `${label} in ${sanitizeProjectName(item.projectName)}`;
}

/** Builds one push message for a batch of one or more alerts that are still open and not postponed. */
export function buildPushMessage(items: PushItem[], noProjectNames: boolean): PushMessage {
  const priority = items.reduce<PushPriority>((best, i) => (PRIORITY_RANK[KIND_PRIORITY[i.kind]] > PRIORITY_RANK[best] ? KIND_PRIORITY[i.kind] : best), 'min');
  const tags = [...new Set(items.map((i) => KIND_TAG[i.kind]))].slice(0, 4);

  if (items.length === 1) {
    const item = items[0]!;
    return {
      title: `ACC alert: ${kindLabel(item.kind)}`,
      body: describeItem(item, noProjectNames),
      priority,
      tags,
    };
  }

  const title = `ACC alert: ${items.length} alerts need you`;
  const body = items.map((i) => describeItem(i, noProjectNames)).join('; ');
  return { title, body, priority, tags };
}
