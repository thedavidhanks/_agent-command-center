// The alert service: the "needs you" list (spec sections 5 item 10, 6.8, and
// 6.9). Other modules raise and resolve alerts here, either directly or
// through the event bus (see wiring.ts).
//
// Rules this service enforces:
//   1. An open alert with a dedupe key is unique. Raising the same key again
//      updates the open alert instead of adding one (spec section 6.8, item 4).
//   2. A postponed alert stays postponed until Dave opens it (spec 6.9, item 11).
//      Raising its key again does not end the postponement, unless the caller
//      asks for a bump. Only a reminder repeat bumps (spec 6.8, item 10).
//   3. Resolving returns the next alert in the list, so the browser can open it
//      (spec section 6.9, item 7).
import type { EventBus } from '../../shared/events.js';
import {
  groupAlerts,
  type Alert,
  type AlertCounts,
  type AlertKind,
  type AlertList,
  type AlertMeta,
} from '../../shared/alerts.js';
import type { Db } from '../db/index.js';
import { systemClock, type Clock } from './clock.js';

export interface RaiseInput {
  kind: AlertKind;
  title: string;
  body?: string | null;
  fixCommand?: string | null;
  projectId?: number | null;
  conversationId?: number | null;
  taskId?: number | null;
  promptId?: number | null;
  runtimeId?: string | null;
  helpersActive?: boolean;
  /** One open alert per key. See the rules at the top of this file. */
  dedupeKey?: string | null;
  meta?: AlertMeta;
  /**
   * When an open alert has the same key: true moves it back to the top of the
   * list and out of the Later group. Only reminder repeats use this.
   */
  bump?: boolean;
}

export interface AlertPatch {
  title?: string;
  body?: string | null;
  fixCommand?: string | null;
  runtimeId?: string | null;
  helpersActive?: boolean;
  meta?: AlertMeta;
}

export interface ResolveResult {
  alert: Alert;
  /** The first alert in the "needs you" list after this one resolved. */
  nextAlertId: number | null;
}

interface AlertRow {
  id: number;
  kind: AlertKind;
  project_id: number | null;
  conversation_id: number | null;
  task_id: number | null;
  prompt_id: number | null;
  title: string;
  body: string | null;
  fix_command: string | null;
  dedupe_key: string | null;
  status: 'open' | 'resolved';
  postponed: number;
  postponed_at: string | null;
  created_at: string;
  raised_at: string;
  resolved_at: string | null;
  runtime_id: string | null;
  helpers_active: number;
  meta_json: string;
  opened_at: string | null;
}

function parseMeta(json: string): AlertMeta {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as AlertMeta) : {};
  } catch {
    return {};
  }
}

function toAlert(row: AlertRow): Alert {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    fixCommand: row.fix_command,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    promptId: row.prompt_id,
    runtimeId: row.runtime_id,
    helpersActive: row.helpers_active === 1,
    dedupeKey: row.dedupe_key,
    status: row.status,
    postponed: row.postponed === 1,
    postponedAt: row.postponed_at,
    createdAt: row.created_at,
    raisedAt: row.raised_at,
    openedAt: row.opened_at,
    resolvedAt: row.resolved_at,
    meta: parseMeta(row.meta_json),
  };
}

/** Lists in meta that grow when the same key is raised again. A shared sign-in collects its conversations. */
const UNION_FIELDS = ['conversations'] as const;

/** Merges new meta into old. The union fields collect values; other fields take the new value. */
export function mergeMeta(old: AlertMeta, next: AlertMeta | undefined): AlertMeta {
  if (!next) return old;
  const out: AlertMeta = { ...old, ...next };
  for (const field of UNION_FIELDS) {
    const a = Array.isArray(old[field]) ? (old[field] as unknown[]) : [];
    const b = Array.isArray(next[field]) ? (next[field] as unknown[]) : [];
    if (a.length || b.length) (out as Record<string, unknown>)[field] = [...new Set([...a, ...b])];
  }
  return out;
}

export interface AlertServiceDeps {
  db: Db;
  bus: EventBus;
  clock?: Clock;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class AlertService {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly clock: Clock;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(deps: AlertServiceDeps) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => {});
  }

  private nowIso(): string {
    return this.clock.now().toISOString();
  }

  /**
   * Keeps a reference only when its row exists. Another module may publish an
   * event before it writes its row, or a test may use made-up IDs. The foreign
   * keys from migration 001 would then reject the insert, and the alert would
   * be lost. The dedupe key still carries the ID for later lookups.
   */
  private ref(table: 'projects' | 'conversations' | 'tasks' | 'prompts', id: number | null | undefined): number | null {
    if (id === null || id === undefined) return null;
    const row = this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
    if (!row) {
      this.log('alert reference not found, stored without it', { table, id });
      return null;
    }
    return id;
  }

  get(id: number): Alert | null {
    const row = this.db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow | undefined;
    return row ? toAlert(row) : null;
  }

  /** The open alert with this dedupe key, if any. */
  findOpen(dedupeKey: string): Alert | null {
    const row = this.db
      .prepare("SELECT * FROM alerts WHERE dedupe_key = ? AND status = 'open'")
      .get(dedupeKey) as AlertRow | undefined;
    return row ? toAlert(row) : null;
  }

  /** Open alerts that match a filter. */
  openWhere(filter: { kind?: AlertKind; conversationId?: number; dedupePrefix?: string }): Alert[] {
    const where: string[] = ["status = 'open'"];
    const args: unknown[] = [];
    if (filter.kind) {
      where.push('kind = ?');
      args.push(filter.kind);
    }
    if (filter.conversationId !== undefined) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.dedupePrefix) {
      where.push("dedupe_key LIKE ? ESCAPE '\\'");
      args.push(filter.dedupePrefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%');
    }
    const rows = this.db.prepare(`SELECT * FROM alerts WHERE ${where.join(' AND ')}`).all(...args) as AlertRow[];
    return rows.map(toAlert);
  }

  /**
   * Raises an alert. When an open alert has the same dedupe key, this updates
   * that alert and returns it. See the rules at the top of this file.
   */
  raise(input: RaiseInput): Alert {
    const now = this.nowIso();
    const existing = input.dedupeKey ? this.findOpen(input.dedupeKey) : null;
    if (existing) {
      const meta = mergeMeta(existing.meta, input.meta);
      this.db
        .prepare(
          `UPDATE alerts SET title = @title, body = @body, fix_command = @fixCommand, runtime_id = @runtimeId,
             helpers_active = @helpersActive, meta_json = @meta,
             raised_at = CASE WHEN @bump = 1 THEN @now ELSE raised_at END,
             postponed = CASE WHEN @bump = 1 THEN 0 ELSE postponed END,
             postponed_at = CASE WHEN @bump = 1 THEN NULL ELSE postponed_at END
           WHERE id = @id`,
        )
        .run({
          id: existing.id,
          title: input.title,
          body: input.body === undefined ? existing.body : input.body,
          fixCommand: input.fixCommand === undefined ? existing.fixCommand : input.fixCommand,
          runtimeId: input.runtimeId === undefined ? existing.runtimeId : input.runtimeId,
          helpersActive: (input.helpersActive ?? existing.helpersActive) ? 1 : 0,
          meta: JSON.stringify(meta),
          bump: input.bump ? 1 : 0,
          // A bump must sort after createdAt even within the same millisecond.
          now: input.bump && now <= existing.createdAt ? new Date(Date.parse(existing.createdAt) + 1).toISOString() : now,
        });
      const alert = this.get(existing.id)!;
      this.bus.publish('alert.updated', { alert });
      this.publishCounts();
      return alert;
    }

    const info = this.db
      .prepare(
        `INSERT INTO alerts (kind, project_id, conversation_id, task_id, prompt_id, title, body, fix_command,
           dedupe_key, status, postponed, created_at, raised_at, runtime_id, helpers_active, meta_json)
         VALUES (@kind, @projectId, @conversationId, @taskId, @promptId, @title, @body, @fixCommand,
           @dedupeKey, 'open', 0, @now, @now, @runtimeId, @helpersActive, @meta)`,
      )
      .run({
        kind: input.kind,
        projectId: this.ref('projects', input.projectId),
        conversationId: this.ref('conversations', input.conversationId),
        taskId: this.ref('tasks', input.taskId),
        promptId: this.ref('prompts', input.promptId),
        title: input.title,
        body: input.body ?? null,
        fixCommand: input.fixCommand ?? null,
        dedupeKey: input.dedupeKey ?? null,
        now,
        runtimeId: input.runtimeId ?? null,
        helpersActive: input.helpersActive ? 1 : 0,
        meta: JSON.stringify(input.meta ?? {}),
      });
    const alert = this.get(Number(info.lastInsertRowid))!;
    this.bus.publish('alert.raised', { alert });
    this.publishCounts();
    return alert;
  }

  /** Changes an open alert's text or details. It does not move the alert. */
  update(id: number, patch: AlertPatch): Alert | null {
    const existing = this.get(id);
    if (!existing || existing.status !== 'open') return null;
    this.db
      .prepare(
        `UPDATE alerts SET title = @title, body = @body, fix_command = @fixCommand, runtime_id = @runtimeId,
           helpers_active = @helpersActive, meta_json = @meta WHERE id = @id`,
      )
      .run({
        id,
        title: patch.title ?? existing.title,
        body: patch.body === undefined ? existing.body : patch.body,
        fixCommand: patch.fixCommand === undefined ? existing.fixCommand : patch.fixCommand,
        runtimeId: patch.runtimeId === undefined ? existing.runtimeId : patch.runtimeId,
        helpersActive: (patch.helpersActive ?? existing.helpersActive) ? 1 : 0,
        meta: JSON.stringify(patch.meta ? mergeMeta(existing.meta, patch.meta) : existing.meta),
      });
    const alert = this.get(id)!;
    this.bus.publish('alert.updated', { alert });
    return alert;
  }

  /** Resolves an open alert. Returns null when the alert is unknown or already resolved. */
  resolve(id: number): ResolveResult | null {
    const now = this.nowIso();
    const info = this.db
      .prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'open'")
      .run(now, id);
    if (info.changes === 0) return null;
    const alert = this.get(id)!;
    const nextAlertId = this.next()?.id ?? null;
    this.bus.publish('alert.resolved', { alert, nextAlertId });
    this.publishCounts();
    return { alert, nextAlertId };
  }

  /** Resolves the open alert with this dedupe key, if there is one. */
  resolveByKey(dedupeKey: string): ResolveResult | null {
    const open = this.findOpen(dedupeKey);
    return open ? this.resolve(open.id) : null;
  }

  /** Moves an alert to the Later group (spec section 6.9, items 8 to 12). */
  postpone(id: number): Alert | null {
    const info = this.db
      .prepare("UPDATE alerts SET postponed = 1, postponed_at = ? WHERE id = ? AND status = 'open'")
      .run(this.nowIso(), id);
    if (info.changes === 0) return null;
    const alert = this.get(id)!;
    this.bus.publish('alert.updated', { alert });
    this.publishCounts();
    return alert;
  }

  /**
   * Records that Dave opened an alert. Opening a postponed alert ends the
   * postponement (spec section 6.9, item 11).
   */
  open(id: number): Alert | null {
    const before = this.get(id);
    if (!before) return null;
    if (before.status !== 'open') return before;
    this.db
      .prepare('UPDATE alerts SET opened_at = ?, postponed = 0, postponed_at = NULL WHERE id = ?')
      .run(this.nowIso(), id);
    const alert = this.get(id)!;
    this.bus.publish('alert.updated', { alert });
    if (before.postponed) this.publishCounts();
    return alert;
  }

  /**
   * Sets whether a conversation still has a working helper. Its open
   * permission alerts move between rank 3 and rank 4 (spec section 6.9, item 5).
   */
  setHelpersActive(conversationId: number, active: boolean): void {
    const changed = this.db
      .prepare(
        `SELECT id FROM alerts WHERE status = 'open' AND kind = 'permission' AND conversation_id = ? AND helpers_active != ?`,
      )
      .all(conversationId, active ? 1 : 0) as { id: number }[];
    for (const { id } of changed) {
      this.db.prepare('UPDATE alerts SET helpers_active = ? WHERE id = ?').run(active ? 1 : 0, id);
      this.bus.publish('alert.updated', { alert: this.get(id)! });
    }
  }

  private openAlerts(): Alert[] {
    return (this.db.prepare("SELECT * FROM alerts WHERE status = 'open'").all() as AlertRow[]).map(toAlert);
  }

  /** The "needs you" list and the Later group, each in order. */
  list(): AlertList {
    const { needYou, later, review } = groupAlerts(this.openAlerts());
    return { needYou, later, review, counts: { needYou: needYou.length, later: later.length, openFindings: this.openFindings() } };
  }

  /** The first alert in the "needs you" list. Postponed alerts never come next. */
  next(): Alert | null {
    return this.list().needYou[0] ?? null;
  }

  counts(): AlertCounts {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN postponed = 0 THEN 1 ELSE 0 END), 0) AS needYou,
                COALESCE(SUM(CASE WHEN postponed = 1 THEN 1 ELSE 0 END), 0) AS later
         FROM alerts WHERE status = 'open' AND kind <> 'task_done'`,
      )
      .get() as { needYou: number; later: number };
    return { needYou: row.needYou, later: row.later, openFindings: this.openFindings() };
  }

  /**
   * Open findings for the header's separate count (spec section 6.19, item
   * 25). Findings never enter the "needs you" list. Migration 009 adds the
   * table, so a database without it counts 0.
   */
  private openFindings(): number {
    try {
      const r = this.db.prepare("SELECT COUNT(*) AS n FROM findings WHERE status IN ('open', 'awaiting_check')").get() as { n: number };
      return r.n;
    } catch {
      return 0;
    }
  }

  private publishCounts(): void {
    this.bus.publish('alerts.counts', this.counts());
  }
}
