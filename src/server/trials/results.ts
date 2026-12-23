// The trial's results table and its recommendation (spec section 6.20,
// items 27, 28, and 18). These functions are pure.
import type { TrialRecommendation, TrialResultRow, TrialRun, TrialVariant } from '../../shared/trials.js';
import { median } from '../usage/service.js';

export interface ModelIds {
  opus: string;
  sonnet: string;
  haiku: string;
}

export function modelLabel(model: string, models: ModelIds): string {
  if (model === models.haiku) return 'Haiku';
  if (model === models.sonnet) return 'Sonnet';
  if (model === models.opus) return 'Opus';
  return model;
}

function tokensOf(r: TrialRun): number {
  return r.totalTokens ?? r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens;
}

/** One row per model and variant, in the order of the trial's models, with "today's way" last. */
export function resultsTable(runs: TrialRun[], order: { variant: TrialVariant; model: string }[], models: ModelIds): TrialResultRow[] {
  return order.map(({ variant, model }) => {
    const mine = runs.filter((r) => r.variant === variant && r.model === model);
    const finished = mine.filter((r) => r.status === 'done');
    const graded = finished.filter((r) => r.grade !== null);
    const passes = graded.filter((r) => r.grade === 'pass').length;
    return {
      variant,
      model,
      label: `${modelLabel(model, models)}${variant === 'today' ? " (today's way)" : ''}`,
      runs: mine.length,
      graded: graded.length,
      passes,
      partials: graded.filter((r) => r.grade === 'partial').length,
      fails: graded.filter((r) => r.grade === 'fail').length,
      passRate: graded.length ? passes / graded.length : null,
      medianCostUsd: median(finished.map((r) => r.costUsd ?? NaN)),
      medianDurationMs: median(finished.map((r) => r.durationMs ?? NaN)),
      medianTokens: median(finished.map(tokensOf)),
    };
  });
}

const EPS = 1e-9;

function money(n: number | null): string {
  return n === null ? 'unknown' : `$${n.toFixed(4)}`;
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

/** A count as a capitalized word, such as "Two", so a sentence can start with it. */
function countWord(n: number): string {
  return ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six'][n] ?? String(n);
}

/** Joins names into one phrase, such as "Haiku and Sonnet" or "Haiku, Sonnet, and Opus". */
function joinAnd(names: string[]): string {
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

/**
 * Recommends the cheapest model whose pass rate matches the best model's
 * pass rate (spec section 6.20, item 28). When two models tie on median cost,
 * the faster one wins. Costs tie when they agree to a hundredth of a cent.
 * Only rows of the agent being tried take part. "Today's way" is shown for
 * comparison only.
 */
export function recommend(rows: TrialResultRow[]): TrialRecommendation {
  const agentRows = rows.filter((r) => r.variant === 'agent' && r.passRate !== null);
  if (!agentRows.length) return { model: null, label: null, reason: ['No run was graded, so ACC can make no recommendation.'] };
  const best = Math.max(...agentRows.map((r) => r.passRate!));
  if (best <= 0) return { model: null, label: null, reason: ['No model passed any case, so ACC recommends none of them.'] };
  const top = agentRows.filter((r) => Math.abs(r.passRate! - best) < EPS);
  const cost = (r: TrialResultRow) => (r.medianCostUsd === null ? Number.POSITIVE_INFINITY : Math.round(r.medianCostUsd * 10_000));
  const time = (r: TrialResultRow) => r.medianDurationMs ?? Number.POSITIVE_INFINITY;
  const sorted = [...top].sort((a, b) => cost(a) - cost(b) || time(a) - time(b));
  const pick = sorted[0]!;
  const reason = [`The best pass rate was ${pct(best)}.`];
  if (top.length === 1) reason.push(`${pick.label} was the only model that reached it.`);
  else {
    reason.push(`${countWord(top.length)} models reached it: ${joinAnd(top.map((r) => r.label))}.`);
    const tied = sorted.filter((r) => cost(r) === cost(pick));
    if (tied.length > 1) reason.push(`${joinAnd(tied.map((r) => r.label))} tied on median cost, so the faster one wins.`);
    else reason.push(`${pick.label} had the lowest median cost at ${money(pick.medianCostUsd)}.`);
  }
  return { model: pick.model, label: pick.label, reason };
}

/**
 * Whether the trial lets Dave apply its suggestion (spec section 6.20, item
 * 18). The recommended model's pass rate must reach the minimum from the
 * settings. When "today's way" ran, the recommended model must also pass at
 * least as often as today's way.
 */
export function trialPassed(rows: TrialResultRow[], rec: TrialRecommendation, minPassRate: number): { passed: boolean; reason: string } {
  if (!rec.model) return { passed: false, reason: 'The trial recommends no model, so it did not pass.' };
  const row = rows.find((r) => r.variant === 'agent' && r.model === rec.model)!;
  const rate = row.passRate ?? 0;
  if (rate + EPS < minPassRate) return { passed: false, reason: `${row.label} passed ${pct(rate)} of the cases, below the ${pct(minPassRate)} that Apply needs.` };
  const today = rows.find((r) => r.variant === 'today' && r.passRate !== null);
  if (today && rate + EPS < today.passRate!) {
    return { passed: false, reason: `${row.label} passed ${pct(rate)} of the cases, and today's way passed ${pct(today.passRate!)}.` };
  }
  return { passed: true, reason: `${row.label} passed ${pct(rate)} of the cases, which meets the rule for Apply.` };
}
