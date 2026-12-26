// Reads stored messages for the review module (spec sections 6.6, item 7, and
// 6.19). ACC stores every SDK message, and M11 imports the VS Code part of a
// handed-off conversation into the same table. Both use Claude Code's message
// shape: { type, message: { role, content } }, so one reader serves both.
import type { Db } from '../db/index.js';

export interface StoredMessage {
  id: number;
  conversationId: number;
  seq: number;
  origin: 'sdk' | 'dave' | 'acc';
  type: string;
  subtype: string | null;
  parentToolUseId: string | null;
  content: Record<string, unknown>;
  createdAt: string;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  seq: number;
  origin: StoredMessage['origin'];
  type: string;
  subtype: string | null;
  parent_tool_use_id: string | null;
  content_json: string;
  created_at: string;
}

export function loadMessages(db: Db, conversationId: number): StoredMessage[] {
  const rows = db
    .prepare('SELECT id, conversation_id, seq, origin, type, subtype, parent_tool_use_id, content_json, created_at FROM messages WHERE conversation_id = ? ORDER BY seq')
    .all(conversationId) as MessageRow[];
  return rows.map((r) => ({
    id: r.id,
    conversationId: r.conversation_id,
    seq: r.seq,
    origin: r.origin,
    type: r.type,
    subtype: r.subtype,
    parentToolUseId: r.parent_tool_use_id,
    content: parseObject(r.content_json),
    createdAt: r.created_at,
  }));
}

function parseObject(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return {};
  }
}

export interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

/** The content blocks of a user or assistant message. A string becomes one text block. */
export function blocksOf(m: StoredMessage): Block[] {
  const inner = m.content.message as { content?: unknown } | undefined;
  const c = inner?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  if (Array.isArray(c)) return c.filter((b): b is Block => Boolean(b) && typeof b === 'object');
  return [];
}

/** The plain text of a message's text blocks. */
export function textOf(m: StoredMessage): string {
  return blocksOf(m)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n')
    .trim();
}

/** The text of a tool result's content, which may be a string or a list of blocks. */
export function toolResultText(b: Block): string {
  if (typeof b.content === 'string') return b.content;
  if (Array.isArray(b.content)) {
    return (b.content as Block[])
      .map((x) => (x && typeof x === 'object' && typeof x.text === 'string' ? x.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Text that Claude Code writes itself into a user message. Dave never typed it. */
const MACHINE_PREFIXES = ['<command-', '<local-command', '<bash-', '<task-notification>', '<system-reminder>', '<user-memory-input>', 'Caveat:'];

export const INTERRUPT_PREFIX = '[Request interrupted by user';

/** Claude Code's tool result when a person rejects a tool use in VS Code or a terminal. */
export const REJECTED_TEXT = "The user doesn't want to proceed with this tool use";

/**
 * Finds the messages that Dave typed (spec section 6.20, item 1).
 *
 * 1. A message with origin "dave" came from ACC's chat box.
 * 2. A user message with origin "sdk" counts when it holds text and no tool
 *    result, has no parent tool use, and is not one that Claude Code wrote
 *    itself. Such messages come from the VS Code part of a handed-off
 *    conversation, which M11 imports.
 * 3. An SDK message with the same text as Dave's latest ACC message, and no
 *    other message of Dave's in between, is an echo and does not count.
 */
export function daveMessages(messages: StoredMessage[]): StoredMessage[] {
  const out: StoredMessage[] = [];
  let lastAccText: string | null = null;
  for (const m of messages) {
    if (m.origin === 'dave' && m.type === 'user') {
      out.push(m);
      lastAccText = textOf(m);
      continue;
    }
    if (!isTypedUserMessage(m)) continue;
    const text = textOf(m);
    if (lastAccText !== null && text === lastAccText) {
      lastAccText = null;
      continue;
    }
    lastAccText = null;
    out.push(m);
  }
  return out;
}

/** A user message that a person typed, not a tool result or text that Claude Code wrote itself. */
export function isTypedUserMessage(m: StoredMessage): boolean {
  if (m.origin !== 'sdk' || m.type !== 'user' || m.parentToolUseId) return false;
  const c = m.content;
  if (c.isMeta || c.isCompactSummary || c.isSynthetic || c.isReplay || c.isSidechain) return false;
  const blocks = blocksOf(m);
  if (!blocks.length || blocks.some((b) => b.type === 'tool_result')) return false;
  const text = textOf(m);
  if (!text) return false;
  if (text.startsWith(INTERRUPT_PREFIX)) return false;
  return !MACHINE_PREFIXES.some((p) => text.startsWith(p));
}

/** True for ACC's stop note and for Claude Code's "[Request interrupted by user]" message. */
export function isInterruptMarker(m: StoredMessage): boolean {
  if (m.type === 'acc_note' && m.subtype === 'stop') return true;
  if (m.type !== 'user' || m.parentToolUseId) return false;
  return textOf(m).startsWith(INTERRUPT_PREFIX);
}

/** Maps each tool use ID to its tool name and the assistant message that holds it. */
export function toolUses(messages: StoredMessage[]): Map<string, { name: string; messageId: number }> {
  const map = new Map<string, { name: string; messageId: number }>();
  for (const m of messages) {
    if (m.type !== 'assistant') continue;
    for (const b of blocksOf(m)) {
      if (b.type === 'tool_use' && typeof b.id === 'string') map.set(b.id, { name: String(b.name ?? 'unknown'), messageId: m.id });
    }
  }
  return map;
}

export interface ToolResultRef {
  messageId: number;
  toolUseId: string;
  isError: boolean;
  text: string;
  /** The helper that ran the tool, or null for the lead. */
  stream: string | null;
}

export function toolResults(messages: StoredMessage[]): ToolResultRef[] {
  const out: ToolResultRef[] = [];
  for (const m of messages) {
    if (m.type !== 'user') continue;
    for (const b of blocksOf(m)) {
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
      out.push({ messageId: m.id, toolUseId: b.tool_use_id, isError: b.is_error === true, text: toolResultText(b), stream: m.parentToolUseId });
    }
  }
  return out;
}

/** The text of the lead's last assistant message before a message, cut to its end. */
export function previousAgentText(messages: StoredMessage[], beforeSeq: number, maxChars = 2000): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.seq >= beforeSeq) continue;
    if (m.type !== 'assistant' || m.parentToolUseId) continue;
    const text = textOf(m);
    if (text) return text.length > maxChars ? `...${text.slice(-maxChars)}` : text;
  }
  return '';
}
