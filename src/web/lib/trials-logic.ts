// Pure logic for the Phase 6 pages (milestone M16, spec section 6.20, items 1
// and 12 to 32). Every sentence that names an effect lives here, so Vitest
// checks the wording without a browser. The checks on agent definitions,
// cases, models, and trial settings mirror the server's checks in
// src/server/trials/service.ts and src/server/trials/settings.ts. The server
// still decides, and the page shows its answer when the two disagree.
import type {
  AdoptedAgent,
  AdoptionDestination,
  AdoptionPreview,
  AdvisorStatus,
  AgentSuggestion,
  CaseCandidate,
  HelperOutcome,
  HelperRecord,
  Trial,
  TrialEstimate,
  TrialRun,
  TrialSettingsValue,
  TrialStatus,
} from '../../shared/trials.js';
import { formatCost, formatDuration, formatTokens } from './format.js';

// ---- Models ----------------------------------------------------------------------

/** "Haiku", "Sonnet", or "Opus" for a model ID that names one, or the ID itself. */
export function modelLabel(model: string | null | undefined): string {
  if (!model) return 'an unknown model';
  const m = model.toLowerCase();
  if (m.includes('haiku')) return 'Haiku';
  if (m.includes('sonnet')) return 'Sonnet';
  if (m.includes('opus')) return 'Opus';
  return model;
}

/** A share as a whole percentage, such as "67%". */
export function pct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return 'no grade';
  return `${Math.round(rate * 100)}%`;
}

// ---- Suggestions (items 14 to 18) --------------------------------------------------

export type Tone = 'question' | 'failure' | 'permission' | 'done' | 'neutral';

/** The words and tint of a suggestion's strip holder. The holder always names the state in words. */
export function suggestionHolder(s: AgentSuggestion): { label: string; tone: Tone } {
  if (s.status === 'applied') return { label: 'Applied', tone: 'done' };
  if (s.status === 'dismissed') return { label: 'Dismissed', tone: 'neutral' };
  if (s.trialPassed) return { label: 'Passed', tone: 'done' };
  if (s.latestTrial?.status === 'running') return { label: 'In trial', tone: 'permission' };
  if (s.latestTrial && s.latestTrial.status !== 'draft' && s.latestTrial.passed === false) return { label: 'Failed', tone: 'failure' };
  return { label: 'Suggested', tone: 'question' };
}

/** The suggestion's title on its strip. */
export function suggestionTitle(s: AgentSuggestion): string {
  if (s.kind === 'model_change') {
    const target = s.targetAgentType ?? s.name;
    return `Run ${target} on ${modelLabel(s.model)} instead of ${modelLabel(s.currentModel ?? s.sourceModel)}`;
  }
  return `New agent: ${s.name}`;
}

/** What the suggestion proposes, in full sentences. */
export function suggestionSentences(s: AgentSuggestion): string[] {
  const out: string[] = [];
  if (s.kind === 'model_change') {
    const target = s.targetAgentType ?? s.name;
    out.push(`The advisor proposes that ${target} runs on ${modelLabel(s.model)}.`);
    out.push(`It runs on ${modelLabel(s.currentModel ?? s.sourceModel)} today.`);
  } else if (s.rationale === 'Dave wrote this definition for a trial.') {
    out.push(`You wrote the agent ${s.name} for a trial.`);
  } else {
    out.push(`The advisor proposes a new agent named ${s.name}${s.model ? ` on ${modelLabel(s.model)}` : ''}.`);
    if (s.sourceAgentType) out.push(`The work runs through ${s.sourceAgentType} on ${modelLabel(s.sourceModel)} today.`);
  }
  return out;
}

/** Where the suggestion stands with its trials (spec section 6.20, item 18). */
export function suggestionTrialSentence(s: AgentSuggestion): string {
  if (s.status === 'applied') return 'You applied this suggestion.';
  if (s.trialPassed) return 'A trial passed, so you can apply the suggestion.';
  const t = s.latestTrial;
  if (!t) return 'No trial has run yet. Apply needs a trial that passed.';
  if (t.status === 'draft') return `Trial ${t.id} is a draft. It has not run yet.`;
  if (t.status === 'running') return `Trial ${t.id} is running now.`;
  if (t.status === 'stopped') return `Trial ${t.id} was stopped before it finished. Apply needs a trial that passed.`;
  if (t.passed === false) return `Trial ${t.id} did not pass. Apply needs a trial that passed.`;
  return `Trial ${t.id} ended without a result. Apply needs a trial that passed.`;
}

/** Splits suggestions into the current list and the dismissed rack. Each keeps the newest first. */
export function suggestionRacks(list: AgentSuggestion[]): { now: AgentSuggestion[]; dismissed: AgentSuggestion[] } {
  const byNewest = (a: AgentSuggestion, b: AgentSuggestion) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;
  const rank = (s: AgentSuggestion) => (s.status === 'applied' ? 1 : 0);
  return {
    now: list.filter((s) => s.status !== 'dismissed').sort((a, b) => rank(a) - rank(b) || byNewest(a, b)),
    dismissed: list.filter((s) => s.status === 'dismissed').sort(byNewest),
  };
}

/** Replaces one suggestion in a list, or adds it at the front. */
export function upsertSuggestion(list: AgentSuggestion[], s: AgentSuggestion): AgentSuggestion[] {
  return list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [s, ...list];
}

// ---- The advisor (item 14) ---------------------------------------------------------

/** The advisor's last run and its next weekly run, in full sentences. */
export function advisorSentences(a: AdvisorStatus, time: (iso: string) => string): string[] {
  const out: string[] = [];
  const r = a.lastRun;
  if (!r) out.push('The advisor has not run yet.');
  else {
    const how = r.trigger === 'manual' ? 'when you asked' : 'on its weekly schedule';
    if (r.status === 'running') out.push(`The advisor started ${time(r.startedAt)} ${how} and is still running.`);
    else if (r.status === 'failed') out.push(`The advisor's last run ${how} failed ${time(r.finishedAt ?? r.startedAt)}.`);
    else {
      const n = r.suggestions === 1 ? '1 new suggestion' : `${r.suggestions} new suggestions`;
      out.push(`The advisor last ran ${time(r.finishedAt ?? r.startedAt)} ${how} and made ${n}.`);
      if (r.costUsd !== null) out.push(`That run cost ${formatCost(r.costUsd)}.`);
    }
  }
  if (!a.enabled) out.push('The weekly run is off. You can still run the advisor now.');
  else if (a.nextDueAt) out.push(`The next weekly run is due ${time(a.nextDueAt)}, once ACC holds at least ten recent helper calls.`);
  return out;
}

export function advisorRunning(a: AdvisorStatus | null): boolean {
  return a?.lastRun?.status === 'running';
}

// ---- Agent definitions (item 21) -----------------------------------------------------

/** The agent name rule of src/server/review/project-agents.ts. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The tool rule of src/server/trials/service.ts. */
export const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*(\(.{1,200}\))?$|^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_-]+)?$/;
/** The model ID rule of src/server/trials/service.ts. */
export const MODEL_ID = /^[a-z0-9][a-z0-9.@_-]{1,99}$/;

export interface DefinitionDraft {
  name: string;
  description: string;
  tools: string;
  prompt: string;
}

export const EMPTY_DEFINITION: DefinitionDraft = { name: '', description: '', tools: '', prompt: '' };

/** Splits a tool list on commas and new lines, but not inside parentheses, so "Bash(git log:*)" stays whole. */
export function parseTools(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === '\n') && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return [...new Set(out.map((t) => t.trim()).filter(Boolean))];
}

/** Checks a hand-written definition the way the server does. Returns one sentence per field that fails. */
export function checkDefinition(d: DefinitionDraft): { errors: Partial<Record<keyof DefinitionDraft, string>>; value: { name: string; description: string; prompt: string; tools: string[] | null } } {
  const errors: Partial<Record<keyof DefinitionDraft, string>> = {};
  const name = d.name.trim().toLowerCase();
  if (!AGENT_NAME.test(name)) errors.name = 'An agent name uses lowercase letters, digits, and hyphens. It starts with a letter or a digit and has at most 64 characters.';
  const description = d.description.trim();
  if (!description) errors.description = 'The description needs at least one character.';
  else if (description.length > 2000) errors.description = 'The description has at most 2,000 characters.';
  const prompt = d.prompt.trim();
  if (!prompt) errors.prompt = 'The prompt needs at least one character.';
  else if (prompt.length > 20000) errors.prompt = 'The prompt has at most 20,000 characters.';
  const tools = parseTools(d.tools);
  const bad = tools.find((t) => !TOOL_NAME.test(t));
  if (bad) errors.tools = `"${bad}" does not look like a Claude Code tool. Write a tool name such as Read, or a rule such as Bash(npm test:*).`;
  else if (tools.length > 30) errors.tools = 'A definition names at most 30 tools.';
  return { errors, value: { name, description, prompt, tools: tools.length ? tools : null } };
}

// ---- Cases (items 22 and 23b) --------------------------------------------------------

export interface CaseDraft {
  usageRecordId: number;
  /** The prompt that the trial runs. */
  prompt: string;
  /** The helper call's own prompt, so the page can tell an edit apart. */
  original: string;
  projectName: string | null;
  agentType: string | null;
  model: string | null;
  description: string | null;
  commitSha: string | null;
}

export function caseFromCandidate(c: CaseCandidate): CaseDraft {
  return {
    usageRecordId: c.usageRecordId,
    prompt: c.prompt,
    original: c.prompt,
    projectName: c.projectName,
    agentType: c.agentType,
    model: c.model,
    description: c.description,
    commitSha: c.commitSha,
  };
}

/** The first `max` candidates that can be cases. ACC picks up to five (item 22). */
export function defaultCases(candidates: CaseCandidate[], max: number): CaseDraft[] {
  return candidates.filter((c) => c.excluded === null).slice(0, max).map(caseFromCandidate);
}

/** Adds or removes one candidate. Adding past the limit leaves the list as it is and says why. */
export function toggleCase(list: CaseDraft[], c: CaseCandidate, max: number): { list: CaseDraft[]; error: string | null } {
  if (list.some((x) => x.usageRecordId === c.usageRecordId)) return { list: list.filter((x) => x.usageRecordId !== c.usageRecordId), error: null };
  if (c.excluded) return { list, error: c.excluded };
  if (list.length >= max) return { list, error: `A trial has at most ${max} cases. Remove one before you add another.` };
  return { list: [...list, caseFromCandidate(c)], error: null };
}

/** Problems with the case list, in full sentences. An empty list means the list may be saved. */
export function caseProblems(list: CaseDraft[], max: number): string[] {
  const out: string[] = [];
  if (!list.length) out.push('A trial needs at least one case.');
  if (list.length > max) out.push(`A trial has at most ${max} cases.`);
  list.forEach((c, i) => {
    if (!c.prompt.trim()) out.push(`Case ${i + 1} needs a prompt.`);
    else if (c.prompt.length > 20000) out.push(`The prompt of case ${i + 1} has more than 20,000 characters.`);
  });
  return out;
}

/** The cases as the API takes them. An unchanged prompt is left out, so the server keeps the original. */
export function casesPayload(list: CaseDraft[]): { usageRecordId: number; prompt?: string }[] {
  return list.map((c) => (c.prompt.trim() && c.prompt !== c.original ? { usageRecordId: c.usageRecordId, prompt: c.prompt } : { usageRecordId: c.usageRecordId }));
}

/** A trial's stored cases as drafts. The original prompt comes from the candidates when ACC has it. */
export function casesFromTrial(t: Trial, candidates: CaseCandidate[]): CaseDraft[] {
  const byId = new Map(candidates.map((c) => [c.usageRecordId, c]));
  return t.cases
    .filter((c) => c.usageRecordId !== null)
    .map((c) => {
      const cand = byId.get(c.usageRecordId!);
      return {
        usageRecordId: c.usageRecordId!,
        prompt: c.prompt,
        original: cand?.prompt ?? c.prompt,
        projectName: c.projectName,
        agentType: c.originalAgentType,
        model: c.originalModel,
        description: cand?.description ?? null,
        commitSha: c.commitSha,
      };
    });
}

/** A commit as its first seven characters. */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : 'no commit';
}

// ---- Models for a trial (items 20 and 27) ---------------------------------------------

/** Problems with the model list, in full sentences. */
export function modelProblems(models: string[]): string[] {
  const out: string[] = [];
  if (!models.length) out.push('Pick at least one model.');
  if (models.length > 4) out.push('A trial tries at most four models.');
  const bad = models.find((m) => !MODEL_ID.test(m));
  if (bad) out.push(`"${bad}" is not a model ID. A model ID uses lowercase letters, digits, dots, and hyphens, such as claude-sonnet-5-6.`);
  return out;
}

/** Adds a model ID once, or removes it. */
export function toggleModel(list: string[], model: string): string[] {
  return list.includes(model) ? list.filter((m) => m !== model) : [...list, model];
}

// ---- The trial's state (items 25 to 30) -----------------------------------------------

export const TRIAL_STATUS: Record<TrialStatus, { label: string; tone: 'neutral' | 'warn' | 'ok' | 'danger' | 'accent' }> = {
  draft: { label: 'draft', tone: 'neutral' },
  running: { label: 'running', tone: 'accent' },
  done: { label: 'finished', tone: 'ok' },
  failed: { label: 'failed', tone: 'danger' },
  stopped: { label: 'stopped', tone: 'warn' },
};

export const RUN_STATUS: Record<TrialRun['status'], string> = {
  pending: 'waiting',
  running: 'running',
  done: 'finished',
  failed: 'failed',
  skipped: 'skipped',
};

export const GRADE_TONE: Record<'pass' | 'partial' | 'fail', 'ok' | 'warn' | 'danger'> = { pass: 'ok', partial: 'warn', fail: 'danger' };

/** How far the trial has come. */
export function trialProgress(t: Pick<Trial, 'runs'>): { total: number; finished: number; running: number; pending: number; skipped: number } {
  const n = (s: TrialRun['status']) => t.runs.filter((r) => r.status === s).length;
  return { total: t.runs.length, finished: n('done') + n('failed'), running: n('running'), pending: n('pending'), skipped: n('skipped') };
}

/** One sentence about the progress of a running trial. */
export function progressSentence(t: Pick<Trial, 'runs' | 'status'>): string {
  const p = trialProgress(t);
  if (!p.total) return 'The trial has no runs yet.';
  const base = `${p.finished} of ${p.total} runs are finished.`;
  if (t.status === 'running') return p.running ? `${base} One run is going now.` : base;
  if (p.skipped) return `${base} ${p.skipped === 1 ? '1 run was' : `${p.skipped} runs were`} skipped.`;
  return base;
}

/** What the run variant is called in a table. */
export function variantLabel(r: Pick<TrialRun, 'variant' | 'model'>): string {
  return `${modelLabel(r.model)}${r.variant === 'today' ? " (today's way)" : ''}`;
}

/** The label of the confirm button. It names the runs and the estimated cost. */
export function confirmLabel(e: TrialEstimate): string {
  const runs = e.runs === 1 ? '1 run' : `${e.runs} runs`;
  return `Confirm: start ${runs} for about ${formatCost(e.totalUsd)}`;
}

export function canConfirm(e: TrialEstimate | null): boolean {
  return e !== null && e.problems.length === 0 && e.runs > 0;
}

/** What is left of today's trial limit, as a sentence. */
export function budgetSentence(e: Pick<TrialEstimate, 'spentTodayUsd' | 'dailyLimitUsd' | 'totalUsd'>): string {
  const left = Math.max(0, e.dailyLimitUsd - e.spentTodayUsd);
  return `Trials spent ${formatCost(e.spentTodayUsd)} today of the ${formatCost(e.dailyLimitUsd)} daily limit, so ${formatCost(left)} is left.`;
}

/** The trial's verdict for Apply (item 18), as a tag. */
export function verdict(t: Pick<Trial, 'status' | 'passed'>): { text: string; tone: 'ok' | 'danger' | 'neutral' } {
  if (t.status === 'draft' || t.status === 'running') return { text: 'no result yet', tone: 'neutral' };
  if (t.passed === true) return { text: 'passed', tone: 'ok' };
  if (t.passed === false) return { text: 'did not pass', tone: 'danger' };
  return { text: 'no result', tone: 'neutral' };
}

/** The numbers of one results row in words, for a screen reader summary. */
export function rowSummary(r: { label: string; passRate: number | null; medianCostUsd: number | null; medianDurationMs: number | null; medianTokens: number | null }): string {
  return `${r.label} passed ${pct(r.passRate)} at a median cost of ${formatCost(r.medianCostUsd)}, a median time of ${formatDuration(r.medianDurationMs)}, and median tokens of ${formatTokens(r.medianTokens)}.`;
}

// ---- Apply (item 19) -------------------------------------------------------------------

export const DESTINATION_LABEL: Record<AdoptionDestination, string> = {
  project_agent: "A project's ACC project agents",
  catalog: "ACC's catalog, for new projects",
  plugin_task: "A task in the owning plugin's repo",
};

export const DESTINATION_HINT: Record<AdoptionDestination, string> = {
  project_agent: 'Every new ACC session in the project can use the agent. ACC changes only its own database, and the repo stays unchanged.',
  catalog: 'ACC adds the agent to its catalog as an approved item. A project that you create with it selected gets the agent file.',
  plugin_task: "ACC starts a task in the plugin's source repo to add the agent. ACC never edits the installed plugin.",
};

/** The label of the button that applies a previewed suggestion. It names what ACC changes (anti-goal 2). */
export function adoptLabel(p: AdoptionPreview, projectName: string | null): string {
  switch (p.destination) {
    case 'project_agent':
      return `Apply: add ${p.name} to the ACC project agents of ${projectName ?? 'the project'}`;
    case 'catalog':
      return `Apply: add ${p.name} to ACC's catalog as acc/agent/${p.name}`;
    case 'plugin_task':
      return p.taskOffer ? `Apply: start the task \u201c${p.taskOffer.task.name}\u201d in ${p.taskOffer.projectName}` : 'Apply';
  }
}

export function canAdopt(p: AdoptionPreview | null): boolean {
  if (!p || p.problems.length) return false;
  if (p.destination === 'plugin_task') return p.taskOffer !== null;
  return true;
}

/** What still blocks a preview request, or null when the choice is complete. */
export function adoptChoiceProblem(destination: AdoptionDestination, projectId: number | null, pluginRef: string): string | null {
  if (destination === 'project_agent' && !projectId) return 'Pick the project that gets the agent.';
  if (destination === 'plugin_task' && !pluginRef.trim()) return 'Pick the plugin that should own the agent.';
  return null;
}

// ---- Adopted agents (items 31 and 32) ---------------------------------------------------

export interface NumbersRow {
  label: string;
  passRate: string;
  cost: string;
  time: string;
  tokens: string;
  calls: string;
}

/** The trial row and the live row of an adopted agent, side by side. */
export function adoptionRows(a: AdoptedAgent): [NumbersRow, NumbersRow] {
  return [
    {
      label: 'Trial',
      passRate: pct(a.trial.passRate),
      cost: a.trial.medianCostUsd === null ? 'unknown' : formatCost(a.trial.medianCostUsd),
      time: a.trial.medianDurationMs === null ? 'unknown' : formatDuration(a.trial.medianDurationMs),
      tokens: a.trial.medianTokens === null ? 'unknown' : formatTokens(a.trial.medianTokens),
      calls: a.trialId ? `trial ${a.trialId}` : 'no trial',
    },
    {
      label: 'Live',
      passRate: a.live.passRate === null ? 'too few calls' : pct(a.live.passRate),
      cost: a.live.medianCostUsd === null ? 'no calls yet' : formatCost(a.live.medianCostUsd),
      time: a.live.medianDurationMs === null ? 'no calls yet' : formatDuration(a.live.medianDurationMs),
      tokens: a.live.calls === 0 || a.live.medianTokens === null ? 'no calls yet' : formatTokens(a.live.medianTokens),
      calls: `${a.live.calls} ${a.live.calls === 1 ? 'call' : 'calls'}, ${a.live.withOutcome} with an outcome`,
    },
  ];
}

/** Whether the live pass rate fell more than ten points below the trial's (item 32). */
export function adoptionDrift(a: AdoptedAgent): boolean {
  return a.live.passRate !== null && a.trial.passRate !== null && a.live.passRate < a.trial.passRate - 0.1;
}

/** Where the adopted agent went, in one sentence. */
export function adoptionWhere(a: AdoptedAgent): string {
  if (a.destination === 'project_agent') return `It is an ACC project agent in ${a.projectName ?? 'a project'}.`;
  if (a.destination === 'catalog') return `It is in ACC's catalog as acc/agent/${a.agentName}.`;
  return `ACC started a task in ${a.projectName ?? "the plugin's repo"} to add it to the plugin.`;
}

// ---- Usage (items 1, 12, and 13) ---------------------------------------------------------

export const OUTCOME_LABEL: Record<HelperOutcome, string> = { used: 'used', rerun: 'run again', corrected: 'corrected' };
export const OUTCOME_TONE: Record<HelperOutcome, 'ok' | 'warn' | 'danger'> = { used: 'ok', rerun: 'warn', corrected: 'danger' };

export function outcomeLabel(o: HelperOutcome | null): string {
  return o ? OUTCOME_LABEL[o] : 'not decided';
}

/** The tokens of a helper record. */
export function helperTokens(r: Pick<HelperRecord, 'totalTokens' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'>): number {
  return r.totalTokens ?? r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens;
}

/** The share of calls whose result the lead used, such as "8 of 10 used". */
export function usedShare(o: { used: number; rerun: number; corrected: number; unknown: number }): string {
  const known = o.used + o.rerun + o.corrected;
  if (!known) return 'No outcome yet';
  return `${o.used} of ${known} used`;
}

// ---- Trial settings ------------------------------------------------------------------------

export interface TrialSettingField {
  key: Exclude<keyof TrialSettingsValue, 'advisorEnabled'>;
  label: string;
  hint: string;
  min: number;
  max: number;
  integer: boolean;
  /** The page shows minPassRate as a percentage and sends a share. */
  percent?: boolean;
  dollars?: boolean;
  message: string;
}

/** The numeric trial settings with the server's limits from src/server/trials/settings.ts. */
export const TRIAL_SETTING_FIELDS: TrialSettingField[] = [
  { key: 'dailySpendLimitUsd', label: 'Daily trial spend limit in dollars', hint: 'Trial runs and their grading stop for the day at this amount.', min: 0, max: 1000, integer: false, dollars: true, message: 'The daily trial spend limit must be a number of dollars from 0 to 1,000.' },
  { key: 'maxCases', label: 'Most cases per trial', hint: 'ACC picks up to this many past helper calls as cases.', min: 1, max: 5, integer: true, message: 'A trial can have from 1 to 5 cases.' },
  { key: 'minPassRate', label: 'Pass rate that Apply needs, in percent', hint: 'The recommended model must pass at least this share of the cases.', min: 0, max: 100, integer: false, percent: true, message: 'The pass rate for Apply must be a number from 0 to 100 percent.' },
  { key: 'maxTurns', label: 'Most agent turns in one run', hint: 'A run stops after this many turns.', min: 1, max: 200, integer: true, message: 'The turn limit of a trial run must be a whole number from 1 to 200.' },
  { key: 'runTimeoutMinutes', label: 'Time limit of one run in minutes', hint: 'A run that takes longer stops and fails.', min: 1, max: 120, integer: true, message: 'The time limit of a trial run must be a whole number of minutes from 1 to 120.' },
  { key: 'advisorIntervalDays', label: 'Days between weekly advisor runs', hint: 'The advisor reads the usage records this often.', min: 1, max: 90, integer: true, message: 'The advisor interval must be a whole number of days from 1 to 90.' },
  { key: 'adoptionMinCalls', label: 'Live calls before a comparison', hint: 'ACC compares an adopted agent with its trial after this many live calls with an outcome.', min: 1, max: 1000, integer: true, message: 'The live call count must be a whole number from 1 to 1,000.' },
];

export type TrialSettingsDraft = Record<TrialSettingField['key'], string> & { advisorEnabled: boolean };

export function trialSettingsDraft(s: TrialSettingsValue): TrialSettingsDraft {
  const out = { advisorEnabled: s.advisorEnabled } as TrialSettingsDraft;
  for (const f of TRIAL_SETTING_FIELDS) {
    const v = s[f.key];
    out[f.key] = f.percent ? String(Math.round(v * 1000) / 10) : String(v);
  }
  return out;
}

/** Checks the draft the way the server does. Returns the patch or one sentence per bad field. */
export function parseTrialSettings(d: TrialSettingsDraft): { patch: Partial<TrialSettingsValue>; errors: Partial<Record<TrialSettingField['key'], string>> } {
  const patch: Partial<TrialSettingsValue> = { advisorEnabled: d.advisorEnabled };
  const errors: Partial<Record<TrialSettingField['key'], string>> = {};
  for (const f of TRIAL_SETTING_FIELDS) {
    const raw = d[f.key].trim();
    const n = raw === '' ? Number.NaN : Number(raw);
    if (!Number.isFinite(n) || n < f.min || n > f.max || (f.integer && !Number.isInteger(n))) {
      errors[f.key] = f.message;
      continue;
    }
    (patch as Record<string, number>)[f.key] = f.percent ? n / 100 : n;
  }
  return { patch, errors };
}

/** One full sentence per setting that changed. */
export function trialSettingsChanges(before: TrialSettingsValue, after: TrialSettingsValue): string[] {
  const out: string[] = [];
  if (before.dailySpendLimitUsd !== after.dailySpendLimitUsd) out.push(`Trials now stop for the day at ${formatCost(after.dailySpendLimitUsd)}.`);
  if (before.maxCases !== after.maxCases) out.push(`A trial now has at most ${after.maxCases} ${after.maxCases === 1 ? 'case' : 'cases'}.`);
  if (before.minPassRate !== after.minPassRate) out.push(`Apply now needs a pass rate of ${pct(after.minPassRate)}.`);
  if (before.maxTurns !== after.maxTurns) out.push(`A trial run now stops after ${after.maxTurns} turns.`);
  if (before.runTimeoutMinutes !== after.runTimeoutMinutes) out.push(`A trial run now stops after ${after.runTimeoutMinutes} minutes.`);
  if (before.advisorEnabled !== after.advisorEnabled) out.push(after.advisorEnabled ? 'The advisor now runs on its weekly schedule.' : 'The advisor no longer runs on its own. You can still run it by hand.');
  if (before.advisorIntervalDays !== after.advisorIntervalDays) out.push(`The advisor now runs every ${after.advisorIntervalDays} ${after.advisorIntervalDays === 1 ? 'day' : 'days'}.`);
  if (before.adoptionMinCalls !== after.adoptionMinCalls) out.push(`ACC now compares an adopted agent with its trial after ${after.adoptionMinCalls} live calls.`);
  return out.length ? out : ['Nothing changed.'];
}
