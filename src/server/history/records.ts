// Reading Claude Code conversation records for the project page and for
// imports (spec section 6.15).
//
// A record is a .jsonl file named `<sessionId>.jsonl`. Most lines are user or
// assistant messages. Other lines hold titles, queue operations, request
// details, and file history, which ACC skips.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { markdownToText } from '../../shared/markdown-text.js';
import type { MessageOrigin } from '../../shared/sessions.js';
import { cleanPrompt } from '../claude-records.js';

/** A Claude session ID. ACC accepts only this form before it builds a path or a shell argument. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

/** The session ID that a record file's name holds, or null. */
export function sessionIdFromFile(file: string): string | null {
  const base = path.basename(file);
  if (!base.endsWith('.jsonl')) return null;
  const id = base.slice(0, -'.jsonl'.length);
  return isSessionId(id) ? id : null;
}

export interface RecordSummary {
  sessionId: string;
  firstPrompt: string | null;
  title: string | null;
  cwd: string | null;
  entrypoint: string | null;
  startedAt: string | null;
  mtimeMs: number;
  sizeBytes: number;
}

const HEAD_BYTES = 256 * 1024;

function readHead(file: string, maxBytes: number): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    // The last line may be cut off when the file is longer than maxBytes.
    if (n === maxBytes) lines.pop();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function parseRecordLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const p = part as { type?: unknown; text?: unknown } | null;
      return p && p.type === 'text' ? String(p.text ?? '') : '';
    })
    .join(' ');
}

/** True when a user line holds text that Dave typed, not a tool result or a meta line. */
export function isTypedPrompt(rec: Record<string, unknown>): boolean {
  if (rec.type !== 'user' || rec.isMeta === true || rec.isSidechain === true) return false;
  const message = rec.message as { role?: unknown; content?: unknown } | undefined;
  if (!message || message.role !== 'user') return false;
  const c = message.content;
  if (Array.isArray(c) && c.some((p) => (p as { type?: unknown } | null)?.type === 'tool_result')) return false;
  return cleanPrompt(textOf(c)).length > 0;
}

/**
 * Summarizes one record file for the project page. It reads only the first
 * 256 KiB, which always holds the first prompt and the cwd.
 */
export function summarizeRecord(file: string): RecordSummary | null {
  const sessionId = sessionIdFromFile(file);
  if (!sessionId) return null;
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return { sessionId, ...summarizeLines(readHead(file, HEAD_BYTES)), mtimeMs: st.mtimeMs, sizeBytes: st.size };
}

/** The parts of a summary that come from record lines. */
export function summarizeLines(lines: string[]): Pick<RecordSummary, 'firstPrompt' | 'title' | 'cwd' | 'entrypoint' | 'startedAt'> {
  let firstPrompt: string | null = null;
  let title: string | null = null;
  let summaryTitle: string | null = null;
  let cwd: string | null = null;
  let entrypoint: string | null = null;
  let startedAt: string | null = null;
  for (const line of lines) {
    const rec = parseRecordLine(line);
    if (!rec) continue;
    if (!startedAt && typeof rec.timestamp === 'string') startedAt = rec.timestamp;
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd) cwd = rec.cwd;
    if (!entrypoint && typeof rec.entrypoint === 'string' && rec.entrypoint) entrypoint = rec.entrypoint;
    if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) title = rec.aiTitle.trim();
    if (rec.type === 'summary' && typeof rec.summary === 'string' && !summaryTitle) summaryTitle = rec.summary.trim() || null;
    if (!firstPrompt && isTypedPrompt(rec)) {
      const message = rec.message as { content?: unknown };
      firstPrompt = cleanPrompt(textOf(message.content)).slice(0, 2000);
    }
  }
  return { firstPrompt, title: title ?? summaryTitle, cwd, entrypoint, startedAt };
}

/**
 * Reads at most the last `maxBytes` of a record. When the file is longer, the
 * first partial line is dropped, and `start` is the byte offset of the first
 * whole line. Throws when the file can't be read.
 */
export function readRecordWindow(file: string, maxBytes: number): { text: string; start: number } {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    let start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    let data = buf.subarray(0, n);
    if (start > 0) {
      const nl = data.indexOf(0x0a);
      if (nl < 0) return { text: '', start: size };
      data = data.subarray(nl + 1);
      start += nl + 1;
    }
    return { text: data.toString('utf8'), start };
  } finally {
    closeSync(fd);
  }
}

const TAIL_BYTES = 256 * 1024;

function readTail(file: string, maxBytes: number): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    // The first line may start in the middle when the file is longer than maxBytes.
    if (start > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The newest message and title near the end of a record. */
export interface RecordTail {
  latest: { who: 'dave' | 'agent'; text: string } | null;
  /** The newest Claude Code title in the last 256 KiB. A long conversation's title may sit past the head. */
  title: string | null;
}

/**
 * Reads the end of a record for Home's row (spec section 6.16, item 1.7). The
 * newest typed prompt or agent text wins. Tool calls, tool results, and helper
 * lines are skipped.
 */
export function readRecordTail(file: string, maxChars = 600): RecordTail {
  const lines = readTail(file, TAIL_BYTES);
  let latest: RecordTail['latest'] = null;
  let title: string | null = null;
  for (let i = lines.length - 1; i >= 0 && (!latest || !title); i--) {
    const rec = parseRecordLine(lines[i]!);
    if (!rec) continue;
    if (!title && rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) title = rec.aiTitle.trim();
    if (latest || rec.isSidechain === true || rec.isMeta === true) continue;
    const message = rec.message as { content?: unknown } | undefined;
    if (isTypedPrompt(rec)) {
      latest = { who: 'dave', text: cleanPrompt(textOf(message?.content)).slice(0, maxChars) };
    } else if (rec.type === 'assistant') {
      const text = textOf(message?.content).trim();
      if (text) latest = { who: 'agent', text: markdownToText(text).trim().slice(0, maxChars) };
    }
  }
  return { latest, title };
}

/** True for records that the Agent SDK wrote, such as ACC's own sessions. */
export function isSdkEntrypoint(entrypoint: string | null): boolean {
  return entrypoint !== null && entrypoint.startsWith('sdk');
}

/** A record line converted to the form that ACC stores in the messages table. */
export interface ImportedMessage {
  origin: MessageOrigin;
  type: string;
  subtype: string | null;
  sdkUuid: string | null;
  content: Record<string, unknown>;
}

/**
 * Converts record lines to messages in the SDK's stream form, so the chat
 * shows them like messages from a live session (spec section 6.6, item 7).
 *
 * 1. User and assistant lines become SDK user and assistant messages.
 * 2. A user line that Dave typed gets the origin `dave`. Tool results keep `sdk`.
 * 3. Helper lines (`isSidechain`), meta lines, and bookkeeping lines are skipped.
 * 4. A compact boundary becomes a system message, so the chat can mark it.
 * 5. Each message carries `acc_import` with its source and the record's time.
 */
export function recordLinesToMessages(lines: string[], source: 'host' | 'container' | 'vscode'): ImportedMessage[] {
  const out: ImportedMessage[] = [];
  for (const line of lines) {
    const rec = parseRecordLine(line);
    if (!rec || rec.isSidechain === true) continue;
    const uuid = typeof rec.uuid === 'string' ? rec.uuid : null;
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : null;
    const acc_import = { source, timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : null };
    if (rec.type === 'user' || rec.type === 'assistant') {
      if (rec.isMeta === true) continue;
      const message = rec.message as { role?: unknown } | undefined;
      if (!message || typeof message !== 'object') continue;
      out.push({
        origin: isTypedPrompt(rec) ? 'dave' : 'sdk',
        type: rec.type,
        subtype: null,
        sdkUuid: uuid,
        content: {
          type: rec.type,
          message,
          parent_tool_use_id: null,
          uuid,
          session_id: sessionId,
          ...(rec.type === 'assistant' && typeof rec.error === 'string' ? { error: rec.error } : {}),
          acc_import,
        },
      });
    } else if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      out.push({
        origin: 'sdk',
        type: 'system',
        subtype: 'compact_boundary',
        sdkUuid: uuid,
        content: {
          type: 'system',
          subtype: 'compact_boundary',
          uuid,
          session_id: sessionId,
          compact_metadata: rec.compactMetadata ?? null,
          acc_import,
        },
      });
    }
  }
  return out;
}

/** Splits text into lines. A last line without a newline is incomplete, so it is returned apart. */
export function completeLines(text: string): { lines: string[]; consumedBytes: number } {
  const end = text.lastIndexOf('\n');
  if (end < 0) return { lines: [], consumedBytes: 0 };
  const done = text.slice(0, end + 1);
  return { lines: done.split('\n').filter((l) => l.length > 0), consumedBytes: Buffer.byteLength(done, 'utf8') };
}
