// Turns stored messages into the judge's transcript (spec section 6.19, item
// 9.1). Each line starts with the message's ID, so the judge can cite it.
//
// Large tool outputs are cut sensibly:
//   1. Dave's messages and the lead's text stay whole up to 8,000 characters.
//   2. Tool inputs keep up to 1,500 characters.
//   3. Tool outputs keep their start and their end, up to 1,500 characters.
//      A failed tool keeps more, because errors matter to the judge.
//   4. Helpers' messages are cut harder, to 600 characters each.
//   5. When the whole transcript is still too long, ACC cuts tool outputs
//      further. Then it leaves out the oldest messages that no sign or flag
//      points at, and says how many it left out.
import { blocksOf, daveMessages, isInterruptMarker, textOf, toolResultText, type StoredMessage } from './messages.js';

export interface TranscriptOptions {
  maxChars?: number;
  /** Messages that a sign or flag points at. They are never left out. */
  keep?: Set<number>;
}

interface Line {
  id: number;
  text: string;
  /** Lines that shrink when the transcript is too long. */
  shrink: ((limit: number) => string) | null;
}

export function buildTranscript(messages: StoredMessage[], opts: TranscriptOptions = {}): { text: string; messageIds: number[] } {
  const maxChars = opts.maxChars ?? 300_000;
  const keep = opts.keep ?? new Set<number>();
  const dave = new Set(daveMessages(messages).map((m) => m.id));
  const lines: Line[] = [];
  for (const m of messages) {
    const line = lineFor(m, dave.has(m.id));
    if (line) lines.push(line);
  }

  const total = () => lines.reduce((n, l) => n + l.text.length + 1, 0);
  for (const limit of [600, 200, 80]) {
    if (total() <= maxChars) break;
    for (const l of lines) if (l.shrink) l.text = l.shrink(limit);
  }
  let omitted = 0;
  if (total() > maxChars) {
    // Keep the first two lines for context, then drop the oldest others.
    for (let i = 2; i < lines.length && total() > maxChars; ) {
      if (keep.has(lines[i]!.id) || i >= lines.length - 10) {
        i++;
        continue;
      }
      lines.splice(i, 1);
      omitted++;
    }
  }
  const out = lines.map((l) => l.text);
  if (omitted) out.splice(2, 0, `[... ${omitted} older messages left out to fit ...]`);
  return { text: out.join('\n'), messageIds: lines.map((l) => l.id) };
}

function lineFor(m: StoredMessage, isDave: boolean): Line | null {
  const helper = m.parentToolUseId ? ' helper' : '';
  const tag = (who: string) => `#${m.id} [${who}${helper}]`;
  const per = m.parentToolUseId ? 600 : 8000;

  if (isDave) return { id: m.id, text: `${tag('Dave')} ${clip(textOf(m), 8000)}`, shrink: null };
  if (isInterruptMarker(m)) return { id: m.id, text: `${tag('event')} Dave stopped the reply.`, shrink: null };
  if (m.type === 'acc_note' || m.type === 'acc_baseline_block') {
    const c = m.content as { text?: unknown; command?: unknown; reason?: unknown };
    const body = typeof c.text === 'string' ? c.text : `ACC blocked \`${String(c.command ?? '')}\`: ${String(c.reason ?? '')}`;
    return { id: m.id, text: `${tag('ACC')} ${clip(body, 1500)}`, shrink: null };
  }
  if (m.type === 'system') {
    if (m.subtype === 'compact_boundary') return { id: m.id, text: `${tag('event')} Claude Code compacted the context.`, shrink: null };
    return null;
  }
  if (m.type === 'result') {
    const r = m.content as { subtype?: unknown; total_cost_usd?: unknown; duration_ms?: unknown; num_turns?: unknown };
    return {
      id: m.id,
      text: `${tag('result')} The reply ended (${String(r.subtype ?? 'unknown')}, ${String(r.num_turns ?? '?')} turns, ${String(r.duration_ms ?? '?')} ms).`,
      shrink: null,
    };
  }
  if (m.type === 'assistant') {
    const parts: string[] = [];
    const tools: { name: string; input: string }[] = [];
    for (const b of blocksOf(m)) {
      if (b.type === 'text' && b.text) parts.push(clip(b.text, per));
      if (b.type === 'tool_use') tools.push({ name: String(b.name ?? 'tool'), input: safeJson(b.input) });
    }
    if (!parts.length && !tools.length) return null;
    const render = (limit: number) =>
      [
        tag('agent'),
        ...parts,
        ...tools.map((t) => `calls ${t.name} ${clip(t.input, Math.min(limit, m.parentToolUseId ? 600 : 1500))}`),
      ].join(' ');
    return { id: m.id, text: render(1500), shrink: tools.length ? render : null };
  }
  if (m.type === 'user') {
    const results = blocksOf(m).filter((b) => b.type === 'tool_result');
    if (!results.length) {
      const text = textOf(m);
      return text ? { id: m.id, text: `${tag('user')} ${clip(text, 1500)}`, shrink: null } : null;
    }
    const render = (limit: number) =>
      [
        tag('tool result'),
        ...results.map((b) => {
          const base = m.parentToolUseId ? 600 : b.is_error ? 3000 : 1500;
          return `${b.is_error ? 'ERROR ' : ''}${headTail(toolResultText(b), Math.min(base, limit === 1500 ? base : limit))}`;
        }),
      ].join(' ');
    return { id: m.id, text: render(1500), shrink: render };
  }
  return null;
}

function clip(text: string, n: number): string {
  const t = text.trim();
  return t.length > n ? `${t.slice(0, n)} [... ${t.length - n} more characters]` : t;
}

/** Keeps the start and the end of a long output, where errors and summaries usually are. */
export function headTail(text: string, n: number): string {
  const t = text.trim();
  if (t.length <= n) return t;
  const head = Math.ceil(n * 0.6);
  const tail = n - head;
  return `${t.slice(0, head)} [... ${t.length - n} characters cut ...] ${t.slice(-tail)}`;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return String(v);
  }
}
