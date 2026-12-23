// The warning-sign script (spec section 6.19, items 4 and 5). It reads only
// the database: stored messages, prompts, conversations, and tasks. It runs
// when a conversation goes idle, and running it again finds the same signs.
import type { Db } from '../db/index.js';
import type { SignKind } from '../../shared/review.js';
import type { CorrectionClassifier } from './classifier.js';
import {
  daveMessages,
  isInterruptMarker,
  loadMessages,
  previousAgentText,
  REJECTED_TEXT,
  textOf,
  toolResults,
  toolUses,
  type StoredMessage,
} from './messages.js';

export interface SignDraft {
  kind: SignKind;
  messageId: number | null;
  dedupeKey: string;
  detail: string;
  details?: Record<string, unknown>;
}

export interface ConversationFacts {
  id: number;
  projectId: number;
  taskId: number | null;
  origin: string;
  state: string;
  costUsd: number;
  durationMs: number;
  createdAt: string;
  lastActivityAt: string | null;
}

export interface DetectDeps {
  db: Db;
  classifier: CorrectionClassifier;
  /** Records a classifier call's tokens in usage_records. */
  recordClassifierUsage?: (u: { conversationId: number; projectId: number; model: string; inputTokens: number; outputTokens: number; durationMs: number }) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Thresholds from spec section 6.19, item 4. */
export const SIGN_RULES = {
  repeatedFailures: 3,
  outlierFactor: 3,
  outlierWindow: 20,
  outlierMinimum: 5,
  restartMinutes: 30,
};

export function conversationFacts(db: Db, id: number): ConversationFacts | null {
  const r = db
    .prepare('SELECT id, project_id, task_id, origin, state, cost_usd, duration_ms, created_at, last_activity_at FROM conversations WHERE id = ?')
    .get(id) as
    | {
        id: number;
        project_id: number;
        task_id: number | null;
        origin: string;
        state: string;
        cost_usd: number;
        duration_ms: number;
        created_at: string;
        last_activity_at: string | null;
      }
    | undefined;
  if (!r) return null;
  return {
    id: r.id,
    projectId: r.project_id,
    taskId: r.task_id,
    origin: r.origin,
    state: r.state,
    costUsd: r.cost_usd,
    durationMs: r.duration_ms,
    createdAt: r.created_at,
    lastActivityAt: r.last_activity_at,
  };
}

/**
 * Whether ACC measures a conversation (spec section 6.19, items 1 to 3).
 *
 * 1. Every conversation that ACC started counts, including a handed-off one.
 * 2. An imported host conversation counts once ACC has run it, which shows as
 *    a message from Dave's chat box or from ACC.
 * 3. An outside session never counts.
 */
export function isMeasured(db: Db, c: ConversationFacts): boolean {
  if (c.origin === 'acc') return true;
  if (c.origin === 'outside') return false;
  const r = db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND origin IN ('dave', 'acc') LIMIT 1").get(c.id);
  return Boolean(r);
}

export async function detectSigns(deps: DetectDeps, c: ConversationFacts): Promise<SignDraft[]> {
  const messages = loadMessages(deps.db, c.id);
  const prompts = loadPrompts(deps.db, c.id);
  const uses = toolUses(messages);
  return [
    ...interrupted(messages),
    ...(await corrected(deps, c, messages)),
    ...denied(messages, prompts, uses),
    ...needlessQuestions(messages, prompts, uses),
    ...repeatedFailures(messages, prompts, uses),
    ...outlier(deps.db, c, messages),
    ...restarted(deps.db, c, messages),
    ...compacted(deps.db, c, messages),
  ];
}

// ---------------------------------------------------------------------------
// 1. Interrupted

/**
 * Dave stopped a reply. ACC writes a stop note when Dave presses Stop, and
 * Claude Code writes "[Request interrupted by user]" in VS Code. A stop note
 * and Claude Code's message with no message of Dave's between them are one stop.
 */
function interrupted(messages: StoredMessage[]): SignDraft[] {
  const out: SignDraft[] = [];
  const dave = new Set(daveMessages(messages).map((m) => m.id));
  let sinceLast = true;
  for (const m of messages) {
    if (dave.has(m.id)) {
      sinceLast = true;
      continue;
    }
    if (!isInterruptMarker(m)) continue;
    if (!sinceLast) continue;
    sinceLast = false;
    out.push({ kind: 'interrupted', messageId: m.id, dedupeKey: `interrupted:${m.id}`, detail: 'Dave stopped a reply in the middle.' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Corrected

/**
 * Dave's next message corrects the agent. Each message of Dave's that follows
 * an agent reply gets one classifier call. The result is cached in
 * message_classifications, so a message is classified once. A failed call
 * caches nothing, and the next check tries again.
 */
async function corrected(deps: DetectDeps, c: ConversationFacts, messages: StoredMessage[]): Promise<SignDraft[]> {
  const out: SignDraft[] = [];
  const cached = deps.db.prepare('SELECT is_correction, reason FROM message_classifications WHERE message_id = ?');
  const insert = deps.db.prepare(
    `INSERT INTO message_classifications (message_id, conversation_id, is_correction, reason, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING`,
  );
  for (const m of daveMessages(messages)) {
    const agentText = previousAgentText(messages, m.seq);
    const hadAgent = messages.some((x) => x.seq < m.seq && x.type === 'assistant');
    if (!hadAgent) continue;
    let row = cached.get(m.id) as { is_correction: number; reason: string | null } | undefined;
    if (!row) {
      const started = Date.now();
      try {
        const r = await deps.classifier.classify({ agentText, daveText: textOf(m) });
        insert.run(m.id, c.id, r.isCorrection ? 1 : 0, r.reason, r.model, new Date().toISOString());
        deps.recordClassifierUsage?.({
          conversationId: c.id,
          projectId: c.projectId,
          model: r.model,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          durationMs: Date.now() - started,
        });
        row = { is_correction: r.isCorrection ? 1 : 0, reason: r.reason };
      } catch (err) {
        deps.log?.('review: the correction classifier failed', { messageId: m.id, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    if (row.is_correction === 1) {
      out.push({
        kind: 'corrected',
        messageId: m.id,
        dedupeKey: `corrected:${m.id}`,
        detail: "Dave's message corrected the agent.",
        details: row.reason ? { reason: row.reason } : {},
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Prompts

interface PromptFacts {
  id: number;
  kind: 'permission' | 'question';
  status: string;
  toolName: string | null;
  toolUseId: string | null;
  input: Record<string, unknown>;
  answer: Record<string, unknown> | null;
  createdAt: string;
  answeredAt: string | null;
}

function loadPrompts(db: Db, conversationId: number): PromptFacts[] {
  const rows = db
    .prepare('SELECT id, kind, status, tool_name, tool_use_id, input_json, answer_json, created_at, answered_at FROM prompts WHERE conversation_id = ? ORDER BY id')
    .all(conversationId) as {
    id: number;
    kind: 'permission' | 'question';
    status: string;
    tool_name: string | null;
    tool_use_id: string | null;
    input_json: string;
    answer_json: string | null;
    created_at: string;
    answered_at: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    toolName: r.tool_name,
    toolUseId: r.tool_use_id,
    input: safeObject(r.input_json),
    answer: r.answer_json ? safeObject(r.answer_json) : null,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
  }));
}

/** The message that shows a prompt: the tool call, else the tool's result, else the last message before the answer. */
function promptMessage(p: PromptFacts, messages: StoredMessage[], uses: Map<string, { messageId: number }>): number | null {
  if (p.toolUseId) {
    const use = uses.get(p.toolUseId);
    if (use) return use.messageId;
    for (const r of toolResults(messages)) if (r.toolUseId === p.toolUseId) return r.messageId;
  }
  const at = p.answeredAt ?? p.createdAt;
  let last: number | null = null;
  for (const m of messages) if (m.createdAt <= at) last = m.id;
  return last ?? messages[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// 3. Denied

/**
 * Dave denied a permission prompt. ACC's prompts table records the deny. In
 * the VS Code part of a handed-off conversation, Claude Code writes a
 * rejected-tool result instead, which counts when no ACC prompt covers it.
 */
function denied(messages: StoredMessage[], prompts: PromptFacts[], uses: Map<string, { name: string; messageId: number }>): SignDraft[] {
  const out: SignDraft[] = [];
  const covered = new Set(prompts.map((p) => p.toolUseId).filter((x): x is string => Boolean(x)));
  for (const p of prompts) {
    if (p.kind !== 'permission' || p.status !== 'denied') continue;
    const reason = typeof p.answer?.message === 'string' ? p.answer.message : null;
    out.push({
      kind: 'denied',
      messageId: promptMessage(p, messages, uses),
      dedupeKey: `denied:prompt:${p.id}`,
      detail: `Dave denied a permission prompt for ${p.toolName ?? 'a tool'}.`,
      details: { promptId: p.id, toolName: p.toolName, ...(reason ? { reason } : {}) },
    });
  }
  for (const r of toolResults(messages)) {
    if (covered.has(r.toolUseId) || !r.text.includes(REJECTED_TEXT)) continue;
    out.push({
      kind: 'denied',
      messageId: r.messageId,
      dedupeKey: `denied:message:${r.messageId}:${r.toolUseId}`,
      detail: `Dave rejected a use of ${uses.get(r.toolUseId)?.name ?? 'a tool'}.`,
      details: { toolUseId: r.toolUseId },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Needless question

/**
 * Dave picked the option that the agent marked as recommended. An option
 * counts as marked when its label or its description contains the word
 * "recommended", as in Claude Code's "(Recommended)" suffix.
 */
function needlessQuestions(messages: StoredMessage[], prompts: PromptFacts[], uses: Map<string, { messageId: number }>): SignDraft[] {
  const out: SignDraft[] = [];
  for (const p of prompts) {
    if (p.kind !== 'question' || p.status !== 'answered' || !p.answer) continue;
    const answers = (p.answer.answers ?? {}) as Record<string, unknown>;
    const questions = Array.isArray(p.input.questions) ? (p.input.questions as { question?: unknown; options?: unknown }[]) : [];
    const picked: string[] = [];
    for (const q of questions) {
      if (typeof q.question !== 'string') continue;
      const a = answers[q.question];
      const labels = (Array.isArray(a) ? a : typeof a === 'string' ? [a] : []).map(String);
      const options = Array.isArray(q.options) ? (q.options as { label?: unknown; description?: unknown }[]) : [];
      const recommended = options
        .filter((o) => /recommended/i.test(String(o.label ?? '')) || /recommended/i.test(String(o.description ?? '')))
        .map((o) => String(o.label ?? ''));
      if (labels.some((l) => recommended.includes(l))) picked.push(q.question);
    }
    if (!picked.length) continue;
    out.push({
      kind: 'needless_question',
      messageId: promptMessage(p, messages, uses),
      dedupeKey: `needless_question:prompt:${p.id}`,
      detail: 'Dave picked the option that the agent marked as recommended.',
      details: { promptId: p.id, questions: picked },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Repeated failure

/**
 * The same tool failed three times in a row. ACC counts each agent (the lead
 * and each helper) on its own, and each tool on its own. A success of the
 * tool resets its count, and calls of other tools in between don't. A
 * rejected or cancelled tool use is a deny, not a failure. One unbroken run
 * of failures gives one sign, at its third failure.
 */
function repeatedFailures(messages: StoredMessage[], prompts: PromptFacts[], uses: Map<string, { name: string }>): SignDraft[] {
  const out: SignDraft[] = [];
  const prompted = new Set(prompts.filter((p) => p.status !== 'allowed' && p.status !== 'answered').map((p) => p.toolUseId));
  const counts = new Map<string, number>();
  for (const r of toolResults(messages)) {
    const tool = uses.get(r.toolUseId)?.name ?? 'unknown';
    const key = `${r.stream ?? 'lead'}\u0000${tool}`;
    if (!r.isError) {
      counts.set(key, 0);
      continue;
    }
    if (prompted.has(r.toolUseId) || r.text.includes(REJECTED_TEXT)) continue;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n === SIGN_RULES.repeatedFailures) {
      out.push({
        kind: 'repeated_failure',
        messageId: r.messageId,
        dedupeKey: `repeated_failure:${r.messageId}:${r.toolUseId}`,
        detail: `The ${tool} tool failed ${SIGN_RULES.repeatedFailures} times in a row.`,
        details: { tool, helper: r.stream },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6. Outlier

/**
 * The conversation's cost or run time is more than three times the median of
 * the project's last 20 finished conversations before it. The sign needs at
 * least 5 of them. A finished conversation is a measured one that neither
 * runs nor waits. The run time is the sum of the replies' durations.
 */
function outlier(db: Db, c: ConversationFacts, messages: StoredMessage[]): SignDraft[] {
  const rows = db
    .prepare(
      `SELECT id, origin, cost_usd, duration_ms FROM conversations
       WHERE project_id = ? AND id != ? AND origin != 'outside' AND state NOT IN ('running', 'waiting')
         AND (cost_usd > 0 OR duration_ms > 0) AND created_at <= ?
       ORDER BY COALESCE(last_activity_at, updated_at) DESC, id DESC LIMIT ?`,
    )
    .all(c.projectId, c.id, c.createdAt, SIGN_RULES.outlierWindow * 3) as { id: number; origin: string; cost_usd: number; duration_ms: number }[];
  const earlier = rows
    .filter((r) => r.origin === 'acc' || isMeasured(db, conversationFacts(db, r.id)!))
    .slice(0, SIGN_RULES.outlierWindow);
  if (earlier.length < SIGN_RULES.outlierMinimum) return [];
  const costMedian = median(earlier.map((r) => r.cost_usd));
  const timeMedian = median(earlier.map((r) => r.duration_ms));
  const reasons: string[] = [];
  if (costMedian > 0 && c.costUsd > SIGN_RULES.outlierFactor * costMedian) reasons.push('cost');
  if (timeMedian > 0 && c.durationMs > SIGN_RULES.outlierFactor * timeMedian) reasons.push('run time');
  if (!reasons.length) return [];
  const last = [...messages].reverse().find((m) => m.type === 'result') ?? messages[messages.length - 1];
  return [
    {
      kind: 'outlier',
      messageId: last?.id ?? null,
      dedupeKey: 'outlier',
      detail: `The conversation's ${reasons.join(' and ')} is more than ${SIGN_RULES.outlierFactor} times the project's median.`,
      details: {
        costUsd: c.costUsd,
        durationMs: c.durationMs,
        medianCostUsd: costMedian,
        medianDurationMs: timeMedian,
        compared: earlier.length,
        reasons,
      },
    },
  ];
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// ---------------------------------------------------------------------------
// 7. Restarted

/**
 * Dave started a new conversation in the same task less than 30 minutes after
 * the previous one went idle. The previous conversation is the latest other
 * one in the task that started before this one. Its idle time is the time of
 * its last message before this conversation started.
 */
function restarted(db: Db, c: ConversationFacts, messages: StoredMessage[]): SignDraft[] {
  if (c.taskId === null) return [];
  const prev = db
    .prepare('SELECT id FROM conversations WHERE task_id = ? AND id != ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(c.taskId, c.id, c.createdAt) as { id: number } | undefined;
  if (!prev) return [];
  const last = db
    .prepare('SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND created_at <= ?')
    .get(prev.id, c.createdAt) as { at: string | null };
  if (!last.at) return [];
  const gapMs = Date.parse(c.createdAt) - Date.parse(last.at);
  if (!(gapMs >= 0 && gapMs < SIGN_RULES.restartMinutes * 60_000)) return [];
  const first = daveMessages(messages)[0] ?? messages[0];
  return [
    {
      kind: 'restarted',
      messageId: first?.id ?? null,
      dedupeKey: 'restarted',
      detail: `Dave started this conversation ${Math.round(gapMs / 60_000)} minutes after the previous one in the task went idle.`,
      details: { previousConversationId: prev.id, gapMinutes: Math.round(gapMs / 60_000) },
    },
  ];
}

// ---------------------------------------------------------------------------
// 8. Compacted mid-task

/**
 * Claude Code compacted the context on its own while the task was active. A
 * compaction that Dave asked for with /compact does not count. A conversation
 * without a task counts as its own task. A compaction after the task was
 * marked done does not count.
 */
function compacted(db: Db, c: ConversationFacts, messages: StoredMessage[]): SignDraft[] {
  let doneAt: string | null = null;
  if (c.taskId !== null) {
    const t = db.prepare('SELECT done_at FROM tasks WHERE id = ?').get(c.taskId) as { done_at: string | null } | undefined;
    doneAt = t?.done_at ?? null;
  }
  const out: SignDraft[] = [];
  for (const m of messages) {
    if (m.type !== 'system' || m.subtype !== 'compact_boundary') continue;
    const meta = (m.content.compact_metadata ?? m.content.compactMetadata ?? {}) as { trigger?: unknown; pre_tokens?: unknown; preTokens?: unknown };
    if (meta.trigger === 'manual') continue;
    if (doneAt && doneAt < m.createdAt) continue;
    out.push({
      kind: 'compacted',
      messageId: m.id,
      dedupeKey: `compacted:${m.id}`,
      detail: 'Claude Code compacted the context on its own while the task was active.',
      details: { preTokens: meta.pre_tokens ?? meta.preTokens ?? null },
    });
  }
  return out;
}

function safeObject(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
