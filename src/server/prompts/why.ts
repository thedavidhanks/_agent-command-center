// Why the agent asks (spec section 6.7, items 26 and 27).
//
// 1. The title is the task's title, else the conversation's title. An outside
//    session has no title.
// 2. The last words are the text that the agent wrote after Dave's last
//    message and before the tool call. A helper's last words come from that
//    helper's own messages. ACC keeps about the last 1,500 characters
//    (spec section 12, item 141) and never rewrites them.
// 3. An ACC session's words come from the stored messages. An outside
//    session's words come from the transcript that the hook names.
//
// ACC reads these when the browser loads a prompt, not when the prompt
// opens. The SDK can ask for permission before ACC has stored the assistant
// message that holds the tool call.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.js';
import type { PromptContext } from '../../shared/sessions.js';
import { blocksOf, isTypedUserMessage, textOf, type StoredMessage } from '../review/messages.js';
import { parseRecordLine } from '../history/records.js';

export const LAST_WORDS_CHARS = 1500;
/** How many recent messages ACC reads back through for an ACC session. */
const MESSAGE_WINDOW = 400;
/** How much of an outside transcript's end ACC reads. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

export interface WhyPrompt {
  source: 'acc' | 'outside';
  conversationId: number | null;
  toolName: string | null;
  toolUseId: string | null;
  input: Record<string, unknown>;
  transcriptPath: string | null;
  location: 'container' | 'host' | null;
}

export interface TranscriptRoots {
  /** The shared claude-code-config volume's projects folder, as ACC's container sees it. */
  container: string | null;
  /** The host's ~/.claude/projects, mounted read-only. */
  host: string | null;
}

export function promptContext(db: Db, p: WhyPrompt, roots: TranscriptRoots): PromptContext {
  if (p.source === 'acc') {
    const title = p.conversationId !== null ? titleOf(db, p.conversationId) : null;
    const messages = p.conversationId !== null ? recentMessages(db, p.conversationId) : [];
    return { title, ...lastWords(messages, findAccCall(messages, p)) };
  }
  const file = resolveTranscript(p.transcriptPath, p.location, roots);
  if ('reason' in file) return unreadable(file.reason);
  const read = readTranscriptTail(file.path);
  if ('reason' in read) return unreadable(read.reason);
  return { title: null, ...lastWords(read.messages, findOutsideCall(read.messages, p)) };
}

function unreadable(reason: string): PromptContext {
  return { title: null, lastWords: null, lastWordsClipped: false, lastWordsState: 'unreadable', unreadableReason: reason };
}

function titleOf(db: Db, conversationId: number): PromptContext['title'] {
  const row = db
    .prepare('SELECT c.title AS conversation, t.title AS task FROM conversations c LEFT JOIN tasks t ON t.id = c.task_id WHERE c.id = ?')
    .get(conversationId) as { conversation: string | null; task: string | null } | undefined;
  if (row?.task?.trim()) return { kind: 'task', text: row.task.trim() };
  if (row?.conversation?.trim()) return { kind: 'conversation', text: row.conversation.trim() };
  return null;
}

function recentMessages(db: Db, conversationId: number): StoredMessage[] {
  const rows = db
    .prepare(
      `SELECT id, conversation_id, seq, origin, type, subtype, parent_tool_use_id, content_json, created_at
       FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(conversationId, MESSAGE_WINDOW) as {
    id: number;
    conversation_id: number;
    seq: number;
    origin: StoredMessage['origin'];
    type: string;
    subtype: string | null;
    parent_tool_use_id: string | null;
    content_json: string;
    created_at: string;
  }[];
  return rows.reverse().map((r) => ({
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

/** Where the call sits: the message index, the tool use's block index, and the stream (null for the lead). */
interface CallRef {
  index: number;
  block: number;
  stream: string | null;
}

function findAccCall(messages: StoredMessage[], p: WhyPrompt): CallRef | null {
  if (p.toolUseId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.type !== 'assistant') continue;
      const block = blocksOf(m).findIndex((b) => b.type === 'tool_use' && b.id === p.toolUseId);
      if (block >= 0) return { index: i, block, stream: m.parentToolUseId };
    }
  }
  return null;
}

/**
 * An outside prompt carries no tool use ID. ACC looks for the latest tool use
 * with the same name and input, then the latest with the same name.
 */
function findOutsideCall(messages: StoredMessage[], p: WhyPrompt): CallRef | null {
  const wanted = stableJson(p.input);
  let byName: CallRef | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.type !== 'assistant') continue;
    const blocks = blocksOf(m);
    for (let b = blocks.length - 1; b >= 0; b--) {
      const blk = blocks[b]!;
      if (blk.type !== 'tool_use' || blk.name !== p.toolName) continue;
      if (stableJson(blk.input) === wanted) return { index: i, block: b, stream: null };
      byName ??= { index: i, block: b, stream: null };
    }
  }
  return byName;
}

/**
 * Collects the agent's text in the call's stream, from the start of the
 * stream's current turn up to the tool use. Without a call, it reads the
 * lead's stream up to the latest message.
 */
export function lastWords(messages: StoredMessage[], call: CallRef | null): Omit<PromptContext, 'title'> {
  const stream = call?.stream ?? null;
  const end = call ? call.index : messages.length - 1;
  const parts: string[] = [];
  for (let i = end; i >= 0; i--) {
    const m = messages[i]!;
    if ((m.parentToolUseId ?? null) !== stream) continue;
    if (startsTurn(m, stream)) break;
    if (m.type !== 'assistant') continue;
    const blocks = blocksOf(m);
    const upto = call && i === call.index ? call.block : blocks.length;
    const text = blocks
      .slice(0, upto)
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!.trim())
      .filter(Boolean)
      .join('\n\n');
    if (text) parts.unshift(text);
  }
  const all = parts.join('\n\n').trim();
  if (!all) return { lastWords: null, lastWordsClipped: false, lastWordsState: 'silent', unreadableReason: null };
  const clipped = all.length > LAST_WORDS_CHARS;
  return {
    lastWords: clipped ? clipFromStart(all, LAST_WORDS_CHARS) : all,
    lastWordsClipped: clipped,
    lastWordsState: 'said',
    unreadableReason: null,
  };
}

/** Dave's message starts the lead's turn. A helper's turn starts at the prompt that the lead gave it. */
function startsTurn(m: StoredMessage, stream: string | null): boolean {
  if (m.type !== 'user') return false;
  if (stream === null) return (m.origin === 'dave' && !m.parentToolUseId) || isTypedUserMessage(m);
  const blocks = blocksOf(m);
  return blocks.length > 0 && !blocks.some((b) => b.type === 'tool_result') && textOf(m) !== '';
}

/** Keeps the end of the text, starting at a word boundary when one is near. */
function clipFromStart(text: string, n: number): string {
  let cut = text.slice(text.length - n);
  const space = cut.search(/\s/);
  if (space > 0 && space < 80) cut = cut.slice(space + 1);
  return cut;
}

/**
 * Maps the hook's transcript path to a file that ACC can read (spec section
 * 6.7, item 26.3). The hook names the path as the session saw it, such as
 * `/home/vscode/.claude/projects/<folder>/<session>.jsonl` in a dev container
 * or `C:\Users\...\.claude\projects\<folder>\<session>.jsonl` on the host.
 * ACC keeps only the last two parts and reads them under its own mount of
 * the same folder. A part with `..` or a slash never reaches the file system.
 */
export function resolveTranscript(
  transcriptPath: string | null,
  location: 'container' | 'host' | null,
  roots: TranscriptRoots,
): { path: string } | { reason: string } {
  if (!transcriptPath) return { reason: 'The session did not name its transcript.' };
  const parts = transcriptPath.split(/[\\/]+/).filter(Boolean);
  const file = parts.at(-1) ?? '';
  const folder = parts.at(-2) ?? '';
  if (parts.at(-3) !== 'projects' || !file.endsWith('.jsonl')) return { reason: 'The transcript is not in a Claude projects folder that ACC can see.' };
  if (!safePart(file) || !safePart(folder)) return { reason: 'The transcript path has a part that ACC does not accept.' };
  const root = location === 'host' ? roots.host : roots.container;
  if (!root) return { reason: location === 'host' ? "ACC can't see the host's Claude projects folder." : "ACC can't see the shared Claude projects folder." };
  return { path: path.join(root, folder, file) };
}

function safePart(part: string): boolean {
  return part !== '.' && part !== '..' && !part.includes('/') && !part.includes('\\') && part.length <= 255 && !part.includes('\0');
}

/** Reads the end of a transcript and turns its user and assistant lines into stored-message form. */
export function readTranscriptTail(file: string): { messages: StoredMessage[] } | { reason: string } {
  let fd: number | null = null;
  let text: string;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    text = buf.subarray(0, n).toString('utf8');
    // A read from the middle of the file starts with part of a line.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { reason: code === 'ENOENT' ? "ACC can't find the session's transcript." : `ACC could not read the session's transcript (${code ?? 'error'}).` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const messages: StoredMessage[] = [];
  let seq = 0;
  for (const line of text.split('\n')) {
    const rec = parseRecordLine(line);
    if (!rec || (rec.type !== 'user' && rec.type !== 'assistant') || rec.isSidechain === true) continue;
    seq++;
    messages.push({ id: seq, conversationId: 0, seq, origin: 'sdk', type: rec.type, subtype: null, parentToolUseId: null, content: rec, createdAt: '' });
  }
  return { messages };
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function parseObject(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
