// Turns stored conversation messages into chat entries (spec section 6.6,
// items 7 and 8). M3 stores each SDK message as Claude Code sent it, Dave's
// messages with origin "dave", and ACC's own notes with origin "acc".
import type { ConversationMessage } from '../../shared/sessions.js';

/**
 * One chat entry. `messageId` is the stored message that the entry shows, so
 * the Went wrong button and a Review link can name it (milestone M15). A tool
 * entry also shows the message that holds its result.
 */
export type ChatEntry =
  | { kind: 'dave'; key: string; messageId: number; text: string; at: string }
  | { kind: 'text'; key: string; messageId: number; text: string; at: string; helper: boolean }
  | {
      kind: 'tool';
      key: string;
      messageId: number;
      resultMessageId: number | null;
      toolUseId: string;
      name: string;
      summary: string;
      input: unknown;
      result: string | null;
      isError: boolean;
      helper: boolean;
      at: string;
    }
  | { kind: 'result'; key: string; messageId: number; ok: boolean; text: string; at: string }
  | { kind: 'system'; key: string; messageId: number; text: string; at: string }
  | { kind: 'note'; key: string; messageId: number; text: string; tone: 'info' | 'warn'; at: string };

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

function blocksOf(content: unknown): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

/** A short one-line summary of a tool call, such as the command it runs. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : null);
  const value =
    pick('command') ??
    pick('file_path') ??
    pick('notebook_path') ??
    pick('pattern') ??
    pick('url') ??
    pick('query') ??
    pick('description') ??
    pick('prompt') ??
    pick('path');
  const line = (value ?? '').split('\n')[0]!.trim();
  if (name === 'AskUserQuestion') {
    const q = (i.questions as { question?: string }[] | undefined)?.[0]?.question;
    return q ?? 'asked a question';
  }
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return blocksOf(content)
    .map((b) => (b.type === 'text' ? (b.text ?? '') : b.type ? `[${b.type}]` : ''))
    .join('\n');
}

function money(n: unknown): string {
  return typeof n === 'number' ? `$${n.toFixed(2)}` : '';
}

/** Builds the chat entries in order. Tool results join the tool call that they answer. */
export function toEntries(messages: ConversationMessage[]): ChatEntry[] {
  const entries: ChatEntry[] = [];
  const tools = new Map<string, Extract<ChatEntry, { kind: 'tool' }>>();

  for (const m of messages) {
    const at = m.createdAt;
    const c = (m.content ?? {}) as Record<string, unknown>;
    const helper = m.parentToolUseId !== null && m.parentToolUseId !== undefined;

    if (m.origin === 'dave') {
      const msg = c.message as { content?: unknown } | undefined;
      const text = blocksOf(msg?.content ?? c.text)
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
      entries.push({ kind: 'dave', key: `m${m.id}`, messageId: m.id, text, at });
      continue;
    }

    if (m.origin === 'acc') {
      if (m.type === 'acc_baseline_block') {
        entries.push({
          kind: 'note',
          key: `m${m.id}`,
          messageId: m.id,
          tone: 'warn',
          text: `ACC blocked a command: ${String(c.command ?? '')}. ${String(c.reason ?? '')}`.trim(),
          at,
        });
      } else {
        entries.push({ kind: 'note', key: `m${m.id}`, messageId: m.id, tone: 'info', text: String(c.text ?? ''), at });
      }
      continue;
    }

    if (m.type === 'assistant') {
      const msg = c.message as { content?: unknown } | undefined;
      blocksOf(msg?.content).forEach((b, i) => {
        if (b.type === 'text' && b.text?.trim()) {
          entries.push({ kind: 'text', key: `m${m.id}-${i}`, messageId: m.id, text: b.text, at, helper });
        } else if (b.type === 'tool_use' && b.id) {
          const name = b.name ?? 'tool';
          const entry: Extract<ChatEntry, { kind: 'tool' }> = {
            kind: 'tool',
            key: `m${m.id}-${i}`,
            messageId: m.id,
            resultMessageId: null,
            toolUseId: b.id,
            name,
            summary: toolSummary(name, b.input),
            input: b.input,
            result: null,
            isError: false,
            helper,
            at,
          };
          tools.set(b.id, entry);
          entries.push(entry);
        }
      });
      continue;
    }

    if (m.type === 'user') {
      const msg = c.message as { content?: unknown } | undefined;
      for (const b of blocksOf(msg?.content)) {
        if (b.type === 'tool_result' && b.tool_use_id) {
          const tool = tools.get(b.tool_use_id);
          if (tool) {
            tool.result = resultText(b.content);
            tool.resultMessageId = m.id;
            tool.isError = b.is_error === true;
          }
        }
      }
      continue;
    }

    if (m.type === 'result') {
      const ok = m.subtype === 'success' && c.is_error !== true;
      const parts: string[] = [];
      if (typeof c.duration_ms === 'number') parts.push(`${Math.round(c.duration_ms / 1000)} s`);
      if (typeof c.num_turns === 'number') parts.push(`${c.num_turns} turns`);
      const cost = money(c.total_cost_usd);
      if (cost) parts.push(cost);
      const head = ok ? 'The reply finished' : `The reply ended with an error (${m.subtype ?? 'unknown'})`;
      entries.push({ kind: 'result', key: `m${m.id}`, messageId: m.id, ok, text: parts.length ? `${head}: ${parts.join(', ')}.` : `${head}.`, at });
      continue;
    }

    if (m.type === 'system' && m.subtype === 'init') {
      const model = typeof c.model === 'string' ? c.model : null;
      const cwd = typeof c.cwd === 'string' ? c.cwd : null;
      const bits = [model && `model ${model}`, cwd && `in ${cwd}`].filter(Boolean).join(', ');
      entries.push({ kind: 'system', key: `m${m.id}`, messageId: m.id, text: bits ? `The session started with ${bits}.` : 'The session started.', at });
    }
  }
  return entries;
}

/** Splits text into prose and fenced code blocks, so the chat can show code in a monospace block. */
export function splitFences(text: string): { code: boolean; text: string; lang: string | null }[] {
  const out: { code: boolean; text: string; lang: string | null }[] = [];
  const re = /```([\w+-]*)\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index), lang: null });
    out.push({ code: true, text: m[2]!.replace(/\n$/, ''), lang: m[1] || null });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last), lang: null });
  return out.filter((p) => p.code || p.text.trim() !== '');
}

/** Adds new messages to a list without duplicates, in sequence order. */
export function mergeMessages(list: ConversationMessage[], more: ConversationMessage[]): ConversationMessage[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of more) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The key of the entry that shows a message, for a Review link such as
 * `?message=14` (spec section 6.19, item 22). A message that the chat does not
 * show itself, such as a tool result, maps to the nearest earlier entry.
 */
export function entryKeyForMessage(messages: ConversationMessage[], entries: ChatEntry[], messageId: number): string | null {
  const direct = entries.find((e) => e.messageId === messageId || (e.kind === 'tool' && e.resultMessageId === messageId));
  if (direct) return direct.key;
  const target = messages.find((m) => m.id === messageId);
  if (!target) return null;
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  let best: ChatEntry | null = null;
  for (const e of entries) {
    const seq = seqOf.get(e.messageId);
    if (seq !== undefined && seq <= target.seq) best = e;
  }
  return best?.key ?? null;
}
