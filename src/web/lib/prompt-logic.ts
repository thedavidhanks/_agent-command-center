// Pure helpers for the prompt answering UI (spec section 6.7, items 3 and 4).
// The task page and the "needs you" list share them.
import type { Prompt, PromptAnswer } from '../../shared/sessions.js';

export interface QuestionOption {
  /** The exact label. The answer must send this text. */
  label: string;
  /** The label without a "(Recommended)" marker, for display. */
  display: string;
  description: string | null;
  recommended: boolean;
}

export interface ParsedQuestion {
  question: string;
  header: string | null;
  multiSelect: boolean;
  options: QuestionOption[];
}

const RECOMMENDED = /\s*\((recommended)\)\s*$/i;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/**
 * An option counts as recommended when the input marks it. Claude Code's
 * AskUserQuestion has no flag for it, so agents write "(Recommended)" after
 * the label. Some write "Recommended" at the start of the description, and a
 * `recommended: true` field is accepted too.
 */
export function isRecommended(option: { label?: unknown; description?: unknown; recommended?: unknown }): boolean {
  if (option.recommended === true) return true;
  const label = str(option.label) ?? '';
  const description = str(option.description) ?? '';
  return RECOMMENDED.test(label) || /^\(?recommended\b/i.test(description.trim());
}

/** Reads the questions of an AskUserQuestion input. Malformed parts are skipped. */
export function parseQuestions(input: unknown): ParsedQuestion[] {
  const list = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) return [];
  const out: ParsedQuestion[] = [];
  for (const raw of list) {
    const q = raw as { question?: unknown; header?: unknown; multiSelect?: unknown; options?: unknown };
    const question = str(q.question);
    if (!question) continue;
    const options: QuestionOption[] = [];
    if (Array.isArray(q.options)) {
      for (const o of q.options as { label?: unknown; description?: unknown; recommended?: unknown }[]) {
        const label = str(o?.label);
        if (!label) continue;
        options.push({
          label,
          display: label.replace(RECOMMENDED, '').trim() || label,
          description: str(o.description),
          recommended: isRecommended(o),
        });
      }
    }
    out.push({ question, header: str(q.header), multiSelect: q.multiSelect === true, options });
  }
  return out;
}

/** Dave's draft answer to one question. */
export interface QuestionDraft {
  selected: string[];
  /** True when Dave picked "Other". */
  useOther: boolean;
  other: string;
}

export const emptyDraft = (): QuestionDraft => ({ selected: [], useOther: false, other: '' });

/** Applies a click on an option to a draft. A single-select question keeps one choice. */
export function toggleOption(q: ParsedQuestion, draft: QuestionDraft, label: string): QuestionDraft {
  if (!q.multiSelect) return { ...draft, selected: [label], useOther: false };
  const has = draft.selected.includes(label);
  return { ...draft, selected: has ? draft.selected.filter((l) => l !== label) : [...draft.selected, label] };
}

/** Turns "Other" on. A single-select question then drops its picked option. */
export function chooseOther(q: ParsedQuestion, draft: QuestionDraft, on = true): QuestionDraft {
  if (!q.multiSelect) return { ...draft, useOther: on, selected: on ? [] : draft.selected };
  return { ...draft, useOther: on };
}

/**
 * Builds the answer body for POST /api/prompts/:id/answer. The answers are
 * keyed by the exact question text. A single-select answer is one label or
 * Dave's own words. A multi-select answer is a list.
 * `missing` lists questions without an answer, so the submit button can stay off.
 */
export function buildAnswer(
  questions: ParsedQuestion[],
  drafts: QuestionDraft[],
): { answer: PromptAnswer & { decision: 'answer' }; missing: string[] } {
  const answers: Record<string, string | string[]> = {};
  const missing: string[] = [];
  questions.forEach((q, i) => {
    const d = drafts[i] ?? emptyDraft();
    const other = d.useOther ? d.other.trim() : '';
    if (q.multiSelect) {
      const picked = [...q.options.map((o) => o.label).filter((l) => d.selected.includes(l)), ...(other ? [other] : [])];
      if (picked.length === 0) missing.push(q.question);
      else answers[q.question] = picked;
    } else {
      const value = d.useOther ? other : d.selected[0];
      if (!value) missing.push(q.question);
      else answers[q.question] = value;
    }
  });
  return { answer: { decision: 'answer', answers }, missing };
}

/** What a permission prompt asks to do, in a form the page can show. */
export interface PermissionView {
  tool: string;
  /** The main thing the tool acts on, such as the command or the file path. */
  primary: string | null;
  primaryLabel: string;
  /** Other input fields, as text. */
  details: [string, string][];
  /** The agent's own description of the call, such as Bash's `description` (spec section 6.7, item 22). */
  agentSays: string | null;
}

const PRIMARY_FIELDS: [string, string][] = [
  ['command', 'Command'],
  ['plan', 'Plan'],
  ['file_path', 'File'],
  ['notebook_path', 'Notebook'],
  ['url', 'URL'],
  ['pattern', 'Pattern'],
  ['path', 'Path'],
  ['query', 'Query'],
];

export function permissionView(prompt: Pick<Prompt, 'toolName' | 'input'>): PermissionView {
  const input = prompt.input ?? {};
  let primary: string | null = null;
  let primaryLabel = 'Input';
  let primaryKey: string | null = null;
  for (const [key, label] of PRIMARY_FIELDS) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) {
      primary = v;
      primaryLabel = label;
      primaryKey = key;
      break;
    }
  }
  // Bash's description shows as "The agent says", so it leaves the details.
  const d = input.description;
  const agentSays = prompt.toolName === 'Bash' && typeof d === 'string' && d.trim() ? d.trim() : null;
  const details: [string, string][] = [];
  for (const [key, value] of Object.entries(input)) {
    if (key === primaryKey || value === undefined || value === null || value === '') continue;
    if (agentSays !== null && key === 'description') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    details.push([key, text.length > 4000 ? `${text.slice(0, 4000)}…` : text]);
  }
  return { tool: prompt.toolName ?? 'a tool', primary, primaryLabel, details, agentSays };
}

/**
 * The rule that "allow always" would store, from Claude Code's suggestions,
 * such as "Bash(npm test:*)". Null when Claude Code suggested none; M3 then
 * uses its own default.
 */
export function suggestedRule(prompt: Pick<Prompt, 'suggestions'>): string | null {
  for (const s of prompt.suggestions ?? []) {
    const sug = s as { type?: unknown; behavior?: unknown; rules?: unknown };
    if (sug.type !== 'addRules' || (sug.behavior !== undefined && sug.behavior !== 'allow') || !Array.isArray(sug.rules)) continue;
    for (const r of sug.rules as { toolName?: unknown; ruleContent?: unknown }[]) {
      if (typeof r?.toolName !== 'string') continue;
      return typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
    }
  }
  return null;
}

/** True for the prompt that asks Dave to approve a plan (spec section 6.7, item 16). */
export function isPlan(prompt: Pick<Prompt, 'toolName'>): boolean {
  return prompt.toolName === 'ExitPlanMode';
}

/** True for a prompt from Claude Code's AskUserQuestion tool. */
export function isQuestion(prompt: Pick<Prompt, 'kind' | 'toolName'>): boolean {
  return prompt.kind === 'question' || prompt.toolName === 'AskUserQuestion';
}
