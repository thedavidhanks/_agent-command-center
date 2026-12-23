// What happened after a helper call (spec section 6.20, item 12.4).
//
// ACC derives the outcome from the stored messages with this heuristic. The
// result window starts at the helper's tool result and ends at Dave's next
// typed message, or at the end of the conversation when it is no longer busy.
//
//   1. "corrected": Dave's first typed message after the result is a
//      correction. The review module's correction classifier decides that
//      (spec section 6.19, item 4.2), and ACC reads its cached answer.
//   2. "rerun": inside the window, the same agent (the lead or the helper that
//      launched the call) launched another helper of the same agent type, and
//      the second call repeats the first. A repeat has the same description,
//      or a prompt whose words overlap the first prompt's words by at least
//      half (Jaccard index), or it follows a first call that failed.
//   3. "used": neither of the above happened.
//
// A correction wins over a rerun, because it cost Dave his own time. A call
// that never returned a result, or whose result was an error, gets no outcome.
// Its reason says why. The window is still open while the conversation runs
// and Dave has not written again, so ACC waits.
import type { Db } from '../db/index.js';
import type { HelperOutcome } from '../../shared/trials.js';
import { blocksOf, daveMessages, loadMessages, textOf, toolResultText, type StoredMessage } from '../review/messages.js';

const AGENT_TOOLS = new Set(['Agent', 'Task']);

export interface OutcomeDecision {
  id: number;
  outcome: HelperOutcome | null;
  reason: string;
}

export interface HelperCall {
  toolUseId: string;
  /** The helper that launched the call, or null for the lead. */
  stream: string | null;
  agentType: string;
  description: string | null;
  prompt: string;
  launchSeq: number;
  resultSeq: number | null;
  resultText: string | null;
  resultIsError: boolean;
}

/** Every Agent or Task tool call in a conversation, with its result when it has one. */
export function helperCalls(messages: StoredMessage[]): HelperCall[] {
  const calls = new Map<string, HelperCall>();
  for (const m of messages) {
    if (m.type === 'assistant') {
      for (const b of blocksOf(m)) {
        if (b.type !== 'tool_use' || typeof b.id !== 'string' || !AGENT_TOOLS.has(String(b.name))) continue;
        const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
        calls.set(b.id, {
          toolUseId: b.id,
          stream: m.parentToolUseId,
          agentType: typeof input.subagent_type === 'string' && input.subagent_type ? input.subagent_type : 'general-purpose',
          description: typeof input.description === 'string' ? input.description : null,
          prompt: typeof input.prompt === 'string' ? input.prompt : '',
          launchSeq: m.seq,
          resultSeq: null,
          resultText: null,
          resultIsError: false,
        });
      }
    }
    if (m.type === 'user') {
      for (const b of blocksOf(m)) {
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
        const call = calls.get(b.tool_use_id);
        if (!call || call.resultSeq !== null) continue;
        call.resultSeq = m.seq;
        call.resultIsError = b.is_error === true;
        call.resultText = resultTextOf(m, b);
      }
    }
  }
  return [...calls.values()];
}

/** The helper's final output: the Agent tool's structured result when present, else the tool result's text. */
function resultTextOf(m: StoredMessage, b: Parameters<typeof toolResultText>[0]): string {
  const structured = m.content.tool_use_result as { content?: unknown } | undefined;
  if (structured && Array.isArray(structured.content)) {
    const text = (structured.content as { type?: string; text?: string }[])
      .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
      .map((x) => x.text!)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return toolResultText(b);
}

/** Lowercase words of three or more letters. */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).slice(0, 2000));
}

export function jaccard(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** True when `later` repeats `first` (rule 2 above). */
export function isRepeat(first: HelperCall, later: HelperCall): boolean {
  if (later.agentType !== first.agentType || later.stream !== first.stream) return false;
  if (first.resultIsError) return true;
  if (first.description && later.description && first.description.trim() === later.description.trim()) return true;
  return jaccard(first.prompt, later.prompt) >= 0.5;
}

export interface DeriveOptions {
  /** True while the conversation runs or waits. The window then stays open until Dave writes. */
  busy: boolean;
  /** Returns the classifier's cached answer for a message: true, false, or null when it has none yet. */
  isCorrection: (messageId: number) => boolean | null;
  /** False when the review module is off. A missing classification then counts as "not a correction". */
  classifierOn: boolean;
}

/** Decides the outcome of one call. Returns null while the window is still open. */
export function decideOutcome(call: HelperCall, all: HelperCall[], dave: StoredMessage[], opts: DeriveOptions): { outcome: HelperOutcome | null; reason: string } | null {
  if (call.resultSeq === null) {
    if (opts.busy) return null;
    return { outcome: null, reason: 'The helper never returned a result, so ACC records no outcome.' };
  }
  const next = dave.find((d) => d.seq > call.resultSeq!) ?? null;
  if (!next && opts.busy) return null;
  const end = next ? next.seq : Number.POSITIVE_INFINITY;

  if (next) {
    const corr = opts.isCorrection(next.id);
    if (corr === null && opts.classifierOn) return null;
    if (corr === true) {
      return { outcome: 'corrected', reason: `Dave's next message corrected the work after this helper: "${clip(textOf(next), 160)}"` };
    }
  }
  const repeat = all.find((c) => c !== call && c.launchSeq > call.resultSeq! && c.launchSeq < end && isRepeat(call, c));
  if (repeat) {
    return { outcome: 'rerun', reason: `The ${call.agentType} helper ran again with a similar request before Dave wrote again.` };
  }
  if (call.resultIsError) return { outcome: null, reason: 'The helper ended with an error, so ACC records no outcome.' };
  return { outcome: 'used', reason: 'The lead went on without running the helper again, and Dave did not correct the result.' };
}

/** Decides outcomes for the conversation's helper records that have none yet. */
export function deriveOutcomes(db: Db, conversationId: number, opts: Omit<DeriveOptions, 'isCorrection'>): OutcomeDecision[] {
  const pending = db
    .prepare("SELECT id, tool_use_id FROM usage_records WHERE kind = 'helper' AND conversation_id = ? AND outcome IS NULL AND outcome_at IS NULL AND tool_use_id IS NOT NULL")
    .all(conversationId) as { id: number; tool_use_id: string }[];
  if (!pending.length) return [];
  const messages = loadMessages(db, conversationId);
  const calls = helperCalls(messages);
  const byId = new Map(calls.map((c) => [c.toolUseId, c]));
  const dave = daveMessages(messages);
  const cls = db.prepare('SELECT is_correction FROM message_classifications WHERE message_id = ?');
  const isCorrection = (messageId: number) => {
    const r = cls.get(messageId) as { is_correction: number } | undefined;
    return r ? r.is_correction === 1 : null;
  };
  const out: OutcomeDecision[] = [];
  for (const p of pending) {
    const call = byId.get(p.tool_use_id);
    if (!call) {
      if (!opts.busy) out.push({ id: p.id, outcome: null, reason: 'ACC found no stored call for this helper, so it records no outcome.' });
      continue;
    }
    const d = decideOutcome(call, calls, dave, { ...opts, isCorrection });
    if (d) out.push({ id: p.id, ...d });
  }
  return out;
}

/** What the lead did after a helper's result, for the trial grader (spec section 6.20, item 26). */
export function leadNextText(messages: StoredMessage[], call: HelperCall, maxChars = 4000): string | null {
  if (call.resultSeq === null) return null;
  const parts: string[] = [];
  const dave = daveMessages(messages);
  const next = dave.find((d) => d.seq > call.resultSeq!);
  for (const m of messages) {
    if (m.seq <= call.resultSeq) continue;
    if (next && m.seq >= next.seq) break;
    if (m.type !== 'assistant' || m.parentToolUseId !== call.stream) continue;
    for (const b of blocksOf(m)) {
      if (b.type === 'text' && b.text?.trim()) parts.push(b.text.trim());
      if (b.type === 'tool_use') {
        const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
        const detail = typeof input.command === 'string' ? input.command : typeof input.file_path === 'string' ? input.file_path : typeof input.description === 'string' ? input.description : '';
        parts.push(`[The lead called ${String(b.name)}${detail ? `: ${clip(detail, 200)}` : ''}]`);
      }
    }
    if (parts.join('\n').length > maxChars) break;
  }
  if (next) parts.push(`[Dave then wrote: ${clip(textOf(next), 500)}]`);
  const text = parts.join('\n').trim();
  return text ? clip(text, maxChars) : null;
}

export function clip(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n - 3)}...` : text;
}
