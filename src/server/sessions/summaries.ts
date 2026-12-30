// The rows of Home's conversation list (spec section 6.16, item 1). Each row
// carries the latest words of its conversation, exactly as written. A row can't
// show formatting, so an agent's words lose their Markdown marks.
import type { Db } from '../db/index.js';
import { markdownToText } from '../../shared/markdown-text.js';
import { toolSummary, type ConversationState, type ConversationSummaries, type ConversationSummary, type WaitingPrompt } from '../../shared/sessions.js';

const MAX_TEXT = 320;
/** How many messages back ACC looks for words before it settles for a tool call. */
const LOOK_BACK = 40;

interface Row {
  id: number;
  project_id: number;
  project_name: string;
  task_id: number | null;
  task_name: string | null;
  task_status: string | null;
  title: string | null;
  first_prompt: string | null;
  state: ConversationState;
  active_helpers: number;
  at: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** How many paragraphs may follow a closing question, such as its list of choices. */
const AFTER_QUESTION = 2;

/**
 * Splits a reply that ends with a question. The question keeps its whole
 * paragraph and all that follows it, so nothing of it is ever cut.
 */
export function closingQuestion(text: string): { before: string; question: string } | null {
  const parts = text.trim().split(/\n\s*\n/);
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 1 - AFTER_QUESTION); i--) {
    // A question mark inside a link or in code has no space after it.
    if (/\?[)\]"'*_`”’]*(\s|$)/.test(parts[i]!)) return { before: parts.slice(0, i).join('\n\n'), question: oneLine(markdownToText(parts.slice(i).join('\n\n'))) };
  }
  return null;
}

function clip(text: string): string {
  const line = oneLine(text);
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT).trimEnd()}…` : line;
}

interface Block {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

/** The words or the tool call of one stored message. */
function read(contentJson: string): { text: string; tool: string } {
  const c = JSON.parse(contentJson) as { text?: unknown; message?: { content?: unknown } };
  const content = c.message?.content ?? c.text;
  if (typeof content === 'string') return { text: content, tool: '' };
  const blocks = Array.isArray(content) ? (content as Block[]) : [];
  const text = blocks.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('\n');
  const call = blocks.find((b) => b.type === 'tool_use');
  return { text, tool: call ? `${call.name ?? 'tool'}: ${toolSummary(call.name ?? '', call.input)}` : '' };
}

/** Which rows to list. Without a filter, ACC lists open conversations, and finished ones that still need Dave or still run. */
export interface SummaryFilter {
  /** Lists the finished conversations of one project instead. */
  finishedIn?: number;
  /** Lists one conversation instead. */
  id?: number;
}

export function listSummaries(db: Db, filter: SummaryFilter = {}): ConversationSummaries {
  const finished = "COALESCE(t.status, '') = 'done'";
  const from = `FROM conversations c JOIN projects p ON p.id = c.project_id LEFT JOIN tasks t ON t.id = c.task_id WHERE c.origin <> 'outside'`;
  const needsDave = "EXISTS (SELECT 1 FROM alerts a WHERE a.conversation_id = c.id AND a.status = 'open')";
  const [where, args]: [string, number[]] =
    filter.id !== undefined
      ? ['c.id = ?', [filter.id]]
      : filter.finishedIn !== undefined
        ? [`${finished} AND c.project_id = ?`, [filter.finishedIn]]
        : [`(NOT (${finished}) OR ${needsDave} OR c.state = 'running')`, []];
  const rows = db
    .prepare(
      `SELECT c.id, c.project_id, p.name AS project_name, c.task_id, t.title AS task_name, t.status AS task_status, c.title, c.first_prompt,
         c.state, c.active_helpers, COALESCE(c.last_activity_at, c.created_at) AS at
       ${from} AND ${where}
       ORDER BY at DESC, c.id DESC`,
    )
    .all(...args) as Row[];

  const messages = db.prepare(
    `SELECT origin, content_json FROM messages
     WHERE conversation_id = ? AND parent_tool_use_id IS NULL AND (origin IN ('dave', 'acc') OR type = 'assistant')
     ORDER BY seq DESC LIMIT ${LOOK_BACK}`,
  );
  const prompts = db.prepare("SELECT id, kind, tool_name, input_json FROM prompts WHERE conversation_id = ? AND status = 'open' ORDER BY id LIMIT 1");

  const latest = (row: Row): Pick<ConversationSummary, 'latest' | 'question'> => {
    let tool: string | null = null;
    let note: string | null = null;
    for (const m of messages.all(row.id) as { origin: string; content_json: string }[]) {
      const r = read(m.content_json);
      if (r.tool) tool ??= r.tool;
      if (!r.text.trim()) continue;
      // A note after the reply, such as a model change, must not hide the reply's question.
      if (m.origin === 'acc') {
        note ??= r.text;
        continue;
      }
      const closing = m.origin !== 'dave' && row.state === 'idle' ? closingQuestion(r.text) : null;
      if (closing) return { latest: { who: 'agent', text: clip(markdownToText(closing.before)) }, question: closing.question };
      if (note) break;
      return { latest: { who: m.origin === 'dave' ? 'dave' : 'agent', text: clip(m.origin === 'dave' ? r.text : markdownToText(r.text)) }, question: null };
    }
    if (note) return { latest: { who: 'acc', text: clip(note) }, question: null };
    if (tool) return { latest: { who: 'agent', text: clip(tool) }, question: null };
    return { latest: row.first_prompt ? { who: 'dave', text: clip(row.first_prompt) } : null, question: null };
  };
  const waiting = (id: number): WaitingPrompt | null => {
    const p = prompts.get(id) as { id: number; kind: WaitingPrompt['kind']; tool_name: string | null; input_json: string } | undefined;
    if (!p) return null;
    const tool = p.tool_name ?? 'a tool';
    const input = toolSummary(p.kind === 'question' ? 'AskUserQuestion' : tool, JSON.parse(p.input_json));
    return { id: p.id, kind: p.kind, text: clip(p.kind === 'question' ? input : input ? `${tool}: ${input}` : tool) };
  };

  const counts = db.prepare(`SELECT c.project_id AS id, COUNT(*) AS n ${from} AND ${finished} GROUP BY c.project_id`).all() as { id: number; n: number }[];
  return {
    conversations: rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      projectName: r.project_name,
      taskId: r.task_id,
      taskName: r.task_name,
      finished: r.task_status === 'done',
      title: r.title ?? (r.first_prompt ? clip(r.first_prompt).slice(0, 80) : null),
      state: r.state,
      activeHelpers: r.active_helpers,
      lastActivityAt: r.at,
      ...latest(r),
      prompt: waiting(r.id),
    })),
    finishedCounts: Object.fromEntries(counts.map((c) => [String(c.id), c.n])),
  };
}
