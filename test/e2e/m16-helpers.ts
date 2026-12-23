// Seeding helpers for the Phase 6 browser tests (milestone M16). They call
// the launcher's test-only routes in server.mjs and the real trial API. The
// advisor, the grader, and the trial executor are fakes, so nothing here
// reaches Vertex or Docker. Every prompt and name is invented.
import { expect, type APIRequestContext } from '@playwright/test';

export interface SeedRecord {
  relPath: string;
  agentType?: string;
  model?: string;
  description?: string;
  prompt?: string;
  result?: string;
  outcome?: 'used' | 'rerun' | 'corrected' | null;
  outcomeReason?: string;
  costUsd?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  commit?: 'head' | null;
  dirty?: boolean;
  agoMs?: number;
}

export const OPUS = 'claude-opus-5-5';
export const SONNET = 'claude-sonnet-5-6';
export const HAIKU = 'claude-haiku-4-5';

export async function seedUsage(request: APIRequestContext, records: SeedRecord[]): Promise<number[]> {
  const r = await request.post('/__e2e/usage-seed', { data: { records } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as { ids: number[] }).ids;
}

/**
 * Seeds the helper calls of one page-review pattern: four reproducible calls
 * on Opus, one that asks for a push, and three calls that can't be cases for
 * three different reasons.
 */
export async function seedPageReviews(request: APIRequestContext, tag: string): Promise<{ usable: number[]; excluded: number[] }> {
  const base = { agentType: 'general-purpose', model: OPUS, commit: 'head' as const, result: 'The header overlaps the search field at 390px.' };
  const usable = await seedUsage(request, [
    { ...base, relPath: 'climbing-log', description: `Review the route list page ${tag}`, prompt: `Review the route list page for layout and contrast problems (${tag}).`, outcome: 'used', agoMs: 50_000 },
    { ...base, relPath: 'climbing-log', description: `Review the session log page ${tag}`, prompt: `Review the session log page at 390px and list each problem (${tag}).`, outcome: 'used', costUsd: 0.7, agoMs: 40_000 },
    { ...base, relPath: 'climbing-log', description: `Review the grade chart ${tag}`, prompt: `Check the grade chart for contrast in dark mode (${tag}).`, outcome: 'rerun', outcomeReason: 'The lead ran the same helper again with a narrower prompt.', costUsd: 0.9, agoMs: 30_000 },
    { ...base, relPath: 'acme-link-shortener', description: `Review the report page ${tag}`, prompt: `Review the click report page with the keyboard only (${tag}).`, outcome: 'corrected', outcomeReason: 'Your next message corrected the agent.', costUsd: 0.85, agoMs: 20_000 },
    { ...base, relPath: 'climbing-log', description: `Review and push ${tag}`, prompt: `Review the footer, then commit the fix and git push it (${tag}).`, outcome: 'used', agoMs: 10_000 },
  ]);
  const excluded = await seedUsage(request, [
    { ...base, relPath: 'climbing-log', description: `Review with local edits ${tag}`, prompt: `Review the unsaved filter page (${tag}).`, dirty: true, outcome: 'used', agoMs: 9_000 },
    { ...base, relPath: 'climbing-log', description: `Review from before M14 ${tag}`, prompt: `Review the old landing page (${tag}).`, commit: null, outcome: 'used', agoMs: 8_000 },
    { ...base, relPath: 'sample-notes/chore-planner', description: `Review the shopping list ${tag}`, prompt: `Review the shopping list page (${tag}).`, commit: null, outcome: 'used', agoMs: 7_000 },
  ]);
  return { usable, excluded };
}

/** Raises the daily trial limit so that many trials fit in one test run, and puts the other settings back to their defaults. */
export async function roomyTrialSettings(request: APIRequestContext): Promise<void> {
  const r = await request.put('/api/settings/trials', { data: { dailySpendLimitUsd: 900, maxCases: 5, minPassRate: 0.6, advisorEnabled: true } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await request.post('/__e2e/trial-fakes', { data: { hold: false, gradeAll: null, runDelayMs: 250, advisorDelayMs: 300 } });
}

export interface SuggestionLite {
  id: number;
  name: string;
  status: string;
  trialPassed: boolean;
}

/** Runs the fake advisor with one suggestion of the given name and returns the new suggestion. */
export async function adviseOne(request: APIRequestContext, name: string, extra: Record<string, unknown> = {}): Promise<SuggestionLite> {
  await request.post('/__e2e/advisor-next', {
    data: {
      suggestions: [
        {
          kind: 'new_agent',
          name,
          description: 'Reviews one web page for layout, contrast, and keyboard problems.',
          prompt: 'You review one web page at 390px and 1440px in light and dark mode. List each problem with the file and the fix.',
          tools: ['Read', 'Grep', 'Glob'],
          rationale: 'Page reviews ran many times through a general-purpose agent on Opus.',
          ...extra,
        },
      ],
    },
  });
  const run = await request.post('/api/advisor/run');
  expect(run.status(), await run.text()).toBe(202);
  await request.post('/__e2e/trials-settled');
  const list = (await (await request.get('/api/suggestions?status=open')).json()) as { suggestions: SuggestionLite[] };
  const s = list.suggestions.find((x) => x.name === name);
  if (!s) throw new Error(`The advisor did not suggest ${name}`);
  return s;
}

interface TrialLite {
  id: number;
  status: string;
  passed: boolean | null;
  suggestionId: number | null;
}

/** Creates a trial of a suggestion through the API, confirms its estimate, and waits until it ends. */
export async function runTrial(request: APIRequestContext, suggestionId: number, cases: number[], opts: { models?: string[]; compareToday?: boolean } = {}): Promise<TrialLite> {
  const c = await request.post('/api/trials', { data: { suggestionId, cases: cases.map((usageRecordId) => ({ usageRecordId })), models: opts.models ?? null, compareToday: opts.compareToday ?? true } });
  expect(c.status(), await c.text()).toBe(201);
  const { trial } = (await c.json()) as { trial: TrialLite };
  const e = await request.post(`/api/trials/${trial.id}/estimate`);
  const { estimate } = (await e.json()) as { estimate: { planKey: string; problems: string[] } };
  expect(estimate.problems).toEqual([]);
  const ok = await request.post(`/api/trials/${trial.id}/confirm`, { data: { planKey: estimate.planKey } });
  expect(ok.status(), await ok.text()).toBe(202);
  await request.post('/__e2e/trials-settled');
  return ((await (await request.get(`/api/trials/${trial.id}`)).json()) as { trial: TrialLite }).trial;
}

/** Applies a suggestion through the API with its preview's plan key. */
export async function applyThroughApi(request: APIRequestContext, suggestionId: number, input: Record<string, unknown>): Promise<{ id: number; agentName: string }> {
  const p = await request.post(`/api/suggestions/${suggestionId}/apply/preview`, { data: input });
  const preview = (await p.json()) as { planKey: string; problems: string[] };
  expect(preview.problems).toEqual([]);
  const a = await request.post(`/api/suggestions/${suggestionId}/apply`, { data: { ...input, planKey: preview.planKey } });
  expect(a.ok(), await a.text()).toBeTruthy();
  return ((await a.json()) as { adoption: { id: number; agentName: string } }).adoption;
}
