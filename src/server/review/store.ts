// SQLite access for the review module (spec sections 6.18 and 6.19).
import type { Db } from '../db/index.js';
import type {
  Finding,
  FindingCause,
  FindingSource,
  FindingStatus,
  MessageLink,
  ProposedChange,
  SignKind,
  WarningSign,
} from '../../shared/review.js';
import type { SignDraft } from './signs.js';

interface SignRow {
  id: number;
  conversation_id: number;
  project_id: number;
  task_id: number | null;
  kind: SignKind;
  message_id: number | null;
  dedupe_key: string;
  detail: string;
  details_json: string;
  created_at: string;
}

interface FindingRow {
  id: number;
  project_id: number;
  conversation_id: number | null;
  task_id: number | null;
  source: FindingSource;
  message_id: number | null;
  reason: string | null;
  summary: string;
  evidence_json: string;
  cause: FindingCause | null;
  sign_kind: SignKind | null;
  proposal_json: string | null;
  status: FindingStatus;
  dismiss_reason: string | null;
  answered_by: number | null;
  judge_run_id: number | null;
  dedupe_key: string | null;
  later_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface ReviewConversationRow {
  conversation_id: number;
  project_id: number;
  last_idle_at: string | null;
  signs_checked_at: string | null;
  judge_status: 'none' | 'due' | 'running' | 'done' | 'failed';
  judge_due_at: string | null;
  judged_at: string | null;
  judge_error: string | null;
  updated_at: string;
}

export interface NewFinding {
  projectId: number;
  conversationId: number | null;
  taskId: number | null;
  source: FindingSource;
  messageId?: number | null;
  reason?: string | null;
  summary: string;
  evidence: number[];
  cause?: FindingCause | null;
  signKind?: SignKind | null;
  proposal: ProposedChange | null;
  judgeRunId?: number | null;
  dedupeKey?: string | null;
}

/** Statuses that count as open for the header count and the Review page. */
export const OPEN_STATUSES: FindingStatus[] = ['open', 'awaiting_check'];

export class ReviewStore {
  constructor(private readonly db: Db) {}

  // -------------------------------------------------------------------------
  // Links

  link(messageId: number | null): MessageLink | null {
    if (messageId === null) return null;
    const r = this.db
      .prepare('SELECT m.id, m.seq, m.conversation_id, c.task_id, c.project_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?')
      .get(messageId) as { id: number; seq: number; conversation_id: number; task_id: number | null; project_id: number } | undefined;
    if (!r) return null;
    const base = r.task_id !== null ? `/tasks/${r.task_id}` : `/projects/${r.project_id}`;
    return {
      conversationId: r.conversation_id,
      messageId: r.id,
      seq: r.seq,
      taskId: r.task_id,
      projectId: r.project_id,
      href: `${base}?conversation=${r.conversation_id}&message=${r.id}`,
    };
  }

  // -------------------------------------------------------------------------
  // Warning signs

  /** Adds new signs and refreshes known ones. Returns every sign of the conversation. */
  upsertSigns(c: { id: number; projectId: number; taskId: number | null }, drafts: SignDraft[], now: string): WarningSign[] {
    const stmt = this.db.prepare(
      `INSERT INTO warning_signs (conversation_id, project_id, task_id, kind, message_id, dedupe_key, detail, details_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (conversation_id, dedupe_key) DO UPDATE SET
         message_id = excluded.message_id, detail = excluded.detail, details_json = excluded.details_json,
         task_id = excluded.task_id, updated_at = excluded.updated_at`,
    );
    const tx = this.db.transaction(() => {
      for (const d of drafts) {
        stmt.run(c.id, c.projectId, c.taskId, d.kind, d.messageId, d.dedupeKey, d.detail, JSON.stringify(d.details ?? {}), now, now);
      }
    });
    tx();
    return this.signsFor(c.id);
  }

  signsFor(conversationId: number): WarningSign[] {
    const rows = this.db.prepare('SELECT * FROM warning_signs WHERE conversation_id = ? ORDER BY message_id, id').all(conversationId) as SignRow[];
    return rows.map((r) => this.toSign(r));
  }

  signCount(conversationId: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM warning_signs WHERE conversation_id = ?').get(conversationId) as { n: number }).n;
  }

  private toSign(r: SignRow): WarningSign {
    return {
      id: r.id,
      conversationId: r.conversation_id,
      projectId: r.project_id,
      taskId: r.task_id,
      kind: r.kind,
      messageId: r.message_id,
      detail: r.detail,
      details: safeObject(r.details_json),
      createdAt: r.created_at,
      link: this.link(r.message_id),
    };
  }

  // -------------------------------------------------------------------------
  // Review state per conversation

  reviewRow(conversationId: number): ReviewConversationRow | null {
    return (this.db.prepare('SELECT * FROM review_conversations WHERE conversation_id = ?').get(conversationId) as ReviewConversationRow | undefined) ?? null;
  }

  ensureReviewRow(conversationId: number, projectId: number, now: string): ReviewConversationRow {
    this.db
      .prepare('INSERT INTO review_conversations (conversation_id, project_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (conversation_id) DO NOTHING')
      .run(conversationId, projectId, now);
    return this.reviewRow(conversationId)!;
  }

  updateReview(conversationId: number, patch: Partial<Omit<ReviewConversationRow, 'conversation_id' | 'project_id'>>, now: string): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || k === 'updated_at') continue;
      sets.push(`${k} = ?`);
      args.push(v);
    }
    sets.push('updated_at = ?');
    args.push(now, conversationId);
    this.db.prepare(`UPDATE review_conversations SET ${sets.join(', ')} WHERE conversation_id = ?`).run(...args);
  }

  // -------------------------------------------------------------------------
  // Findings

  createFinding(f: NewFinding, now: string): Finding {
    const r = this.db
      .prepare(
        `INSERT INTO findings (project_id, conversation_id, task_id, source, message_id, reason, summary, evidence_json, cause, sign_kind,
           proposal_json, status, judge_run_id, dedupe_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(
        f.projectId,
        f.conversationId,
        f.taskId,
        f.source,
        f.messageId ?? null,
        f.reason ?? null,
        f.summary,
        JSON.stringify(f.evidence),
        f.cause ?? null,
        f.signKind ?? null,
        f.proposal ? JSON.stringify(f.proposal) : null,
        f.judgeRunId ?? null,
        f.dedupeKey ?? null,
        now,
        now,
      );
    return this.finding(Number(r.lastInsertRowid))!;
  }

  findingRow(id: number): FindingRow | null {
    return (this.db.prepare('SELECT * FROM findings WHERE id = ?').get(id) as FindingRow | undefined) ?? null;
  }

  finding(id: number): Finding | null {
    const r = this.findingRow(id);
    return r ? this.toFinding(r) : null;
  }

  hasDedupe(key: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM findings WHERE dedupe_key = ?').get(key));
  }

  setFindingStatus(id: number, status: FindingStatus, now: string, extra: { dismissReason?: string | null; answeredBy?: number | null } = {}): void {
    const closed = status === 'applied' || status === 'dismissed' || status === 'answered' ? now : null;
    this.db
      .prepare(
        `UPDATE findings SET status = ?, dismiss_reason = COALESCE(?, dismiss_reason), answered_by = COALESCE(?, answered_by),
           closed_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, extra.dismissReason ?? null, extra.answeredBy ?? null, closed, now, id);
  }

  setLater(id: number, now: string): void {
    this.db.prepare('UPDATE findings SET later_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  }

  listFindings(filter: { statuses?: FindingStatus[]; projectId?: number; conversationId?: number; source?: FindingSource; limit?: number } = {}): Finding[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      args.push(...filter.statuses);
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    if (filter.conversationId !== undefined) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.source) {
      where.push('source = ?');
      args.push(filter.source);
    }
    args.push(filter.limit ?? 500);
    const rows = this.db
      .prepare(`SELECT * FROM findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args) as FindingRow[];
    return rows.map((r) => this.toFinding(r));
  }

  openCount(): number {
    return (
      this.db.prepare(`SELECT COUNT(*) AS n FROM findings WHERE status IN (${OPEN_STATUSES.map(() => '?').join(', ')})`).get(...OPEN_STATUSES) as {
        n: number;
      }
    ).n;
  }

  /** Dave's flags on a conversation, optionally only those after a time. */
  flagsFor(conversationId: number, after?: string | null): FindingRow[] {
    return this.db
      .prepare(`SELECT * FROM findings WHERE conversation_id = ? AND source = 'dave' ${after ? 'AND created_at > ?' : ''} ORDER BY id`)
      .all(...(after ? [conversationId, after] : [conversationId])) as FindingRow[];
  }

  dismissedFor(projectId: number, limit = 30): FindingRow[] {
    return this.db
      .prepare("SELECT * FROM findings WHERE project_id = ? AND status = 'dismissed' ORDER BY closed_at DESC, id DESC LIMIT ?")
      .all(projectId, limit) as FindingRow[];
  }

  toFinding(r: FindingRow): Finding {
    const meta = this.db
      .prepare(
        `SELECT p.name AS project_name, c.title AS conversation_title, rc.judge_due_at, rc.judge_status
         FROM projects p LEFT JOIN conversations c ON c.id = ? LEFT JOIN review_conversations rc ON rc.conversation_id = c.id
         WHERE p.id = ?`,
      )
      .get(r.conversation_id, r.project_id) as
      | { project_name: string; conversation_title: string | null; judge_due_at: string | null; judge_status: string | null }
      | undefined;
    const evidence = (safeArray(r.evidence_json) as unknown[])
      .map(Number)
      .map((id) => this.link(id))
      .filter((l): l is MessageLink => l !== null);
    return {
      id: r.id,
      projectId: r.project_id,
      projectName: meta?.project_name ?? null,
      conversationId: r.conversation_id,
      conversationTitle: meta?.conversation_title ?? null,
      taskId: r.task_id,
      source: r.source,
      messageId: r.message_id,
      reason: r.reason,
      summary: r.summary,
      evidence,
      cause: r.cause,
      signKind: r.sign_kind,
      proposal: r.proposal_json ? (safeObject(r.proposal_json) as unknown as ProposedChange) : null,
      status: r.status,
      dismissReason: r.dismiss_reason,
      answeredBy: r.answered_by,
      laterAt: r.later_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      closedAt: r.closed_at,
      judgeDueAt: r.source === 'dave' && meta?.judge_status === 'due' ? meta.judge_due_at : null,
    };
  }
}

export function safeObject(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function safeArray(json: string): unknown[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
