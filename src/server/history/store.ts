// SQLite access for host conversations and the VS Code handoff (spec sections
// 6.15 and 6.18). Migration 008 creates the conversation_records table.
import type { Db } from '../db/index.js';

export type RecordSource = 'host' | 'container' | 'acc';

export interface ConversationRecord {
  conversationId: number;
  source: RecordSource;
  sessionId: string;
  sourcePath: string | null;
  runtimeRecordPath: string | null;
  copied: boolean;
  importedMessages: number;
  recordOffset: number;
  vscodeAt: string | null;
  vscodeLinkJson: string | null;
  backAt: string | null;
  handoffs: number;
}

interface Row {
  conversation_id: number;
  source: RecordSource;
  session_id: string;
  source_path: string | null;
  runtime_record_path: string | null;
  copied: number;
  imported_messages: number;
  record_offset: number;
  vscode_at: string | null;
  vscode_link_json: string | null;
  back_at: string | null;
  handoffs: number;
}

const now = () => new Date().toISOString();

function toRecord(r: Row): ConversationRecord {
  return {
    conversationId: r.conversation_id,
    source: r.source,
    sessionId: r.session_id,
    sourcePath: r.source_path,
    runtimeRecordPath: r.runtime_record_path,
    copied: r.copied === 1,
    importedMessages: r.imported_messages,
    recordOffset: r.record_offset,
    vscodeAt: r.vscode_at,
    vscodeLinkJson: r.vscode_link_json,
    backAt: r.back_at,
    handoffs: r.handoffs,
  };
}

export class HistoryStore {
  constructor(private readonly db: Db) {}

  get(conversationId: number): ConversationRecord | null {
    const r = this.db.prepare('SELECT * FROM conversation_records WHERE conversation_id = ?').get(conversationId) as Row | undefined;
    return r ? toRecord(r) : null;
  }

  upsert(input: {
    conversationId: number;
    source: RecordSource;
    sessionId: string;
    sourcePath?: string | null;
    runtimeRecordPath?: string | null;
    copied?: boolean;
  }): ConversationRecord {
    const t = now();
    this.db
      .prepare(
        `INSERT INTO conversation_records (conversation_id, source, session_id, source_path, runtime_record_path, copied, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           session_id = excluded.session_id,
           runtime_record_path = COALESCE(excluded.runtime_record_path, conversation_records.runtime_record_path),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.conversationId,
        input.source,
        input.sessionId,
        input.sourcePath ?? null,
        input.runtimeRecordPath ?? null,
        input.copied ? 1 : 0,
        t,
        t,
      );
    return this.get(input.conversationId)!;
  }

  /** Records what ACC read: the runtime record's path, the new offset, and the messages added. */
  markRead(conversationId: number, patch: { runtimeRecordPath?: string; recordOffset: number; addedMessages: number }): void {
    this.db
      .prepare(
        `UPDATE conversation_records SET runtime_record_path = COALESCE(?, runtime_record_path), record_offset = ?,
           imported_messages = imported_messages + ?, updated_at = ? WHERE conversation_id = ?`,
      )
      .run(patch.runtimeRecordPath ?? null, patch.recordOffset, patch.addedMessages, now(), conversationId);
  }

  markHandedOff(conversationId: number, patch: { runtimeRecordPath: string | null; recordOffset: number; vscodeLinkJson: string }): void {
    this.db
      .prepare(
        `UPDATE conversation_records SET runtime_record_path = COALESCE(?, runtime_record_path), record_offset = ?, vscode_link_json = ?,
           vscode_at = ?, handoffs = handoffs + 1, updated_at = ? WHERE conversation_id = ?`,
      )
      .run(patch.runtimeRecordPath, patch.recordOffset, patch.vscodeLinkJson, now(), now(), conversationId);
  }

  markBack(conversationId: number): void {
    this.db.prepare('UPDATE conversation_records SET back_at = ?, updated_at = ? WHERE conversation_id = ?').run(now(), now(), conversationId);
  }

  /** ACC conversations by SDK session ID, with their origin. */
  conversationsBySession(): Map<string, { id: number; origin: string }> {
    const rows = this.db
      .prepare('SELECT id, origin, sdk_session_id FROM conversations WHERE sdk_session_id IS NOT NULL')
      .all() as { id: number; origin: string; sdk_session_id: string }[];
    return new Map(rows.map((r) => [r.sdk_session_id, { id: r.id, origin: r.origin }]));
  }

  conversationForSession(sessionId: string): { id: number; origin: string; projectId: number } | null {
    const r = this.db
      .prepare('SELECT id, origin, project_id FROM conversations WHERE sdk_session_id = ?')
      .get(sessionId) as { id: number; origin: string; project_id: number } | undefined;
    return r ? { id: r.id, origin: r.origin, projectId: r.project_id } : null;
  }

  /**
   * Open outside prompts for a session (spec section 6.15, item 4). The
   * outside-session hook (milestone M10) fills prompts.outside_session_id.
   */
  openOutsidePrompts(sessionId: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM prompts WHERE source = 'outside' AND status = 'open' AND outside_session_id = ?")
      .get(sessionId) as { n: number };
    return r.n;
  }

  /**
   * The IDs of a session's outside prompts whose alerts may still be open, so
   * Home can attach those alerts (spec section 6.16, item 1.7). A prompt whose
   * hook gave up becomes `answer_in_vscode`, and its alert stays open.
   */
  openOutsidePromptIds(sessionId: string): number[] {
    const rows = this.db
      .prepare("SELECT id FROM prompts WHERE source = 'outside' AND status IN ('open', 'answer_in_vscode') AND outside_session_id = ? ORDER BY id")
      .all(sessionId) as { id: number }[];
    return rows.map((r) => r.id);
  }


  /** The SDK UUIDs already stored for a conversation, so an import never stores a message twice. */
  storedUuids(conversationId: number): Set<string> {
    const rows = this.db
      .prepare('SELECT sdk_uuid FROM messages WHERE conversation_id = ? AND sdk_uuid IS NOT NULL')
      .all(conversationId) as { sdk_uuid: string }[];
    return new Set(rows.map((r) => r.sdk_uuid));
  }

  /** Creates the ACC conversation that continues an outside record. */
  createImported(input: {
    projectId: number;
    sessionId: string;
    cwd: string;
    runtimeContainer: string;
    title: string | null;
    firstPrompt: string | null;
  }): number {
    const t = now();
    const r = this.db
      .prepare(
        `INSERT INTO conversations (project_id, task_id, origin, sdk_session_id, runtime_container, cwd, state, title, first_prompt, created_at, updated_at)
         VALUES (?, NULL, 'imported', ?, ?, ?, 'idle', ?, ?, ?, ?)`,
      )
      .run(input.projectId, input.sessionId, input.runtimeContainer, input.cwd, input.title, input.firstPrompt, t, t);
    return Number(r.lastInsertRowid);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
