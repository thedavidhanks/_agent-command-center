// The cost estimate before a trial runs (spec section 6.20, item 29). This
// function is pure.
//
// ACC bases the estimate on the original calls. For each case and model, it
// prices the original call's tokens at the trial model's list price. A case
// whose original call has no token counts uses a fixed guess of 40,000 input
// tokens and 4,000 output tokens. Each graded run adds one grader call on the
// judge's model, guessed from the size of the texts that the grader reads.
import { createHash } from 'node:crypto';
import type { TrialEstimate, TrialVariant } from '../../shared/trials.js';
import { estimateCost } from '../review/pricing.js';

export interface EstimateCase {
  id: number;
  commitSha: string;
  prompt: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  originalOutputChars: number;
}

export interface EstimateInput {
  trialId: number;
  definition: unknown;
  cases: EstimateCase[];
  variants: { variant: TrialVariant; model: string }[];
  graderModel: string;
  spentTodayUsd: number;
  dailyLimitUsd: number;
  actions: string[];
  warnings: string[];
  problems: string[];
}

export const GUESS = { inputTokens: 40_000, outputTokens: 4_000 };

/** A rough dollar figure for a model that ACC can't price: Opus's list price. */
function priceOr(model: string, tokens: Parameters<typeof estimateCost>[1]): number {
  return estimateCost(model, tokens) ?? estimateCost('claude-opus-5-5', tokens)!;
}

export function estimateTrial(input: EstimateInput): TrialEstimate {
  const basis: string[] = [];
  const warnings = [...input.warnings];
  const problems = [...input.problems];
  let guessed = 0;
  const perModel = input.variants.map(({ variant, model }) => {
    let cost = 0;
    for (const c of input.cases) {
      const known = c.inputTokens + c.outputTokens + c.cacheReadTokens + c.cacheCreationTokens > 0;
      if (!known) guessed++;
      cost += priceOr(model, known ? c : { ...GUESS, cacheReadTokens: 0, cacheCreationTokens: 0 });
    }
    return { model, variant, runs: input.cases.length, costUsd: cost };
  });
  const runs = input.cases.length * input.variants.length;
  let graderCost = 0;
  for (const c of input.cases) {
    // The grader reads the agent, the request, the original output, the lead's next steps, and the run's output.
    const chars = 6_000 + c.prompt.length + c.originalOutputChars * 2;
    graderCost += priceOr(input.graderModel, { inputTokens: Math.ceil(chars / 4), outputTokens: 400 }) * input.variants.length;
  }
  const total = perModel.reduce((s, m) => s + m.costUsd, 0) + graderCost;
  basis.push('ACC priced each original helper call\'s tokens at each trial model\'s list price.');
  if (guessed) basis.push(`Some original calls have no token counts, so ACC guessed ${GUESS.inputTokens.toLocaleString('en-US')} input tokens and ${GUESS.outputTokens.toLocaleString('en-US')} output tokens for them.`);
  basis.push(`Each run also gets one grading call on ${input.graderModel}.`);
  basis.push('A run may use more or fewer tokens than the original call, so the real cost can differ.');
  const remaining = input.dailyLimitUsd - input.spentTodayUsd;
  if (total > remaining) {
    problems.push(
      `The estimate of $${total.toFixed(2)} is more than the $${Math.max(0, remaining).toFixed(2)} left of today's trial limit of $${input.dailyLimitUsd.toFixed(2)}. Raise the limit or remove cases or models.`,
    );
  } else if (total > remaining * 0.8) {
    warnings.push(`The estimate uses most of the $${remaining.toFixed(2)} left of today's trial limit. ACC stops the trial if the limit is reached.`);
  }
  const material = {
    trialId: input.trialId,
    definition: input.definition,
    cases: input.cases.map((c) => [c.id, c.commitSha, createHash('sha256').update(c.prompt).digest('hex').slice(0, 16)]),
    variants: input.variants,
    perModel: perModel.map((m) => [m.variant, m.model, Math.round(m.costUsd * 10_000)]),
    grader: Math.round(graderCost * 10_000),
    limit: input.dailyLimitUsd,
    problems,
  };
  return {
    runs,
    perModel,
    graderCostUsd: graderCost,
    totalUsd: total,
    spentTodayUsd: input.spentTodayUsd,
    dailyLimitUsd: input.dailyLimitUsd,
    basis,
    actions: input.actions,
    warnings,
    problems,
    planKey: createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32),
  };
}
