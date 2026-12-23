// Unit tests for the Phase 6 pages' pure logic (milestone M16, spec section
// 6.20): suggestion holders and sentences, the advisor status, the client
// checks that mirror the server, case and model editing, the trial's progress
// and confirm label, Apply's labels, the adopted agents' numbers, the usage
// labels, the trial settings, and the finding source labels. Every name and
// text here is invented.
import { describe, expect, it } from 'vitest';
import type { Finding } from '../src/shared/review.js';
import type { AdoptedAgent, AdoptionPreview, AdvisorStatus, AgentSuggestion, CaseCandidate, Trial, TrialEstimate, TrialRun, TrialSettingsValue } from '../src/shared/trials.js';
import { findingHolder, findingSourceLabel, findingStateSentence } from '../src/web/lib/review-logic.js';
import {
  adoptChoiceProblem,
  adoptionDrift,
  adoptionRows,
  adoptionWhere,
  adoptLabel,
  advisorRunning,
  advisorSentences,
  budgetSentence,
  canAdopt,
  canConfirm,
  caseProblems,
  casesFromTrial,
  casesPayload,
  checkDefinition,
  confirmLabel,
  defaultCases,
  modelLabel,
  modelProblems,
  outcomeLabel,
  parseTools,
  parseTrialSettings,
  pct,
  progressSentence,
  rowSummary,
  shortSha,
  suggestionHolder,
  suggestionRacks,
  suggestionSentences,
  suggestionTitle,
  suggestionTrialSentence,
  toggleCase,
  toggleModel,
  trialProgress,
  trialSettingsChanges,
  trialSettingsDraft,
  upsertSuggestion,
  usedShare,
  variantLabel,
  verdict,
} from '../src/web/lib/trials-logic.js';

const HAIKU = 'claude-haiku-4-5';
const SONNET = 'claude-sonnet-5-6';
const OPUS = 'claude-opus-5-5';

function suggestion(id: number, extra: Partial<AgentSuggestion> = {}): AgentSuggestion {
  return {
    id,
    advisorRunId: 1,
    kind: 'new_agent',
    status: 'open',
    name: 'ui-reviewer',
    description: 'Reviews a page for layout and contrast problems.',
    tools: ['Read', 'Grep'],
    model: SONNET,
    prompt: 'Review the page and list each problem with its fix.',
    targetAgentType: null,
    currentModel: null,
    sourceAgentType: 'general-purpose',
    sourceModel: OPUS,
    rationale: 'UI reviews ran many times through a general agent on Opus.',
    evidence: { agentType: 'general-purpose', model: OPUS, count: 14, medianCostUsd: 0.8, medianDurationMs: 360_000, medianTokens: 52_000, projects: 3, sentences: ['The advisor cited 14 helper calls from 3 projects.'] },
    exampleUsageIds: [1, 2],
    dismissReason: null,
    latestTrial: null,
    trialPassed: false,
    createdAt: `2026-12-2${id % 10}T10:00:00Z`,
    updatedAt: '2026-12-23T10:00:00Z',
    ...extra,
  };
}

function candidate(id: number, extra: Partial<CaseCandidate> = {}): CaseCandidate {
  return {
    usageRecordId: id,
    projectId: 1,
    projectName: 'tide-tables',
    agentType: 'general-purpose',
    model: OPUS,
    description: `Review page ${id}`,
    prompt: `Review page ${id} for contrast problems.`,
    commitSha: 'abcdef1234567890',
    repoDirty: false,
    outcome: 'used',
    createdAt: '2026-12-22T10:00:00Z',
    excluded: null,
    ...extra,
  };
}

function run(id: number, extra: Partial<TrialRun> = {}): TrialRun {
  return {
    id,
    caseId: 1,
    variant: 'agent',
    model: HAIKU,
    status: 'pending',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: null,
    costUsd: null,
    durationMs: null,
    numTurns: null,
    resultSubtype: null,
    outputText: null,
    changedFiles: [],
    denied: [],
    grade: null,
    gradeReason: null,
    gradeCostUsd: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    ...extra,
  };
}

function estimate(extra: Partial<TrialEstimate> = {}): TrialEstimate {
  return {
    runs: 6,
    perModel: [],
    graderCostUsd: 0.3,
    totalUsd: 1.42,
    spentTodayUsd: 2,
    dailyLimitUsd: 10,
    basis: [],
    actions: [],
    warnings: [],
    problems: [],
    planKey: 'plan-1',
    ...extra,
  };
}

function adoption(extra: Partial<AdoptedAgent> = {}): AdoptedAgent {
  return {
    id: 1,
    suggestionId: 1,
    trialId: 7,
    destination: 'project_agent',
    projectId: 2,
    projectName: 'tide-tables',
    agentName: 'ui-reviewer',
    model: SONNET,
    targetRef: 'project_agents:3',
    adoptedAt: '2026-12-23T10:00:00Z',
    trial: { passRate: 1, medianCostUsd: 0.03, medianDurationMs: 20_000, medianTokens: 11_000 },
    live: { calls: 6, withOutcome: 5, passRate: 0.6, medianCostUsd: 0.04, medianDurationMs: 25_000, medianTokens: 12_000 },
    comparison: 'Live, ui-reviewer passed 60% of 5 calls.',
    findingId: null,
    ...extra,
  };
}

function finding(extra: Partial<Finding> = {}): Finding {
  return {
    id: 1,
    projectId: 1,
    projectName: 'tide-tables',
    conversationId: null,
    conversationTitle: null,
    taskId: null,
    source: 'judge',
    messageId: null,
    reason: null,
    summary: 'A finding.',
    evidence: [],
    cause: null,
    signKind: null,
    proposal: null,
    status: 'open',
    dismissReason: null,
    answeredBy: null,
    laterAt: null,
    createdAt: '2026-12-23T10:00:00Z',
    updatedAt: '2026-12-23T10:00:00Z',
    closedAt: null,
    judgeDueAt: null,
    ...extra,
  };
}

describe('Models and shares', () => {
  it('names the model families and keeps other IDs', () => {
    expect(modelLabel(HAIKU)).toBe('Haiku');
    expect(modelLabel(SONNET)).toBe('Sonnet');
    expect(modelLabel(OPUS)).toBe('Opus');
    expect(modelLabel('custom-model-1')).toBe('custom-model-1');
    expect(modelLabel(null)).toBe('an unknown model');
  });
  it('shows a share as a whole percentage', () => {
    expect(pct(2 / 3)).toBe('67%');
    expect(pct(null)).toBe('no grade');
  });
});

describe('Suggestions', () => {
  it('names each state on the holder in words', () => {
    expect(suggestionHolder(suggestion(1))).toEqual({ label: 'Suggested', tone: 'question' });
    expect(suggestionHolder(suggestion(1, { status: 'applied' })).label).toBe('Applied');
    expect(suggestionHolder(suggestion(1, { status: 'dismissed' })).label).toBe('Dismissed');
    expect(suggestionHolder(suggestion(1, { trialPassed: true })).label).toBe('Passed');
    expect(suggestionHolder(suggestion(1, { latestTrial: { id: 3, status: 'running', passed: null } })).label).toBe('In trial');
    expect(suggestionHolder(suggestion(1, { latestTrial: { id: 3, status: 'done', passed: false } })).label).toBe('Failed');
    expect(suggestionHolder(suggestion(1, { latestTrial: { id: 3, status: 'draft', passed: null } })).label).toBe('Suggested');
  });

  it('titles a new agent and a model change', () => {
    expect(suggestionTitle(suggestion(1))).toBe('New agent: ui-reviewer');
    expect(suggestionTitle(suggestion(1, { kind: 'model_change', name: 'Explore', targetAgentType: 'Explore', model: HAIKU, currentModel: SONNET }))).toBe('Run Explore on Haiku instead of Sonnet');
  });

  it('says what a suggestion proposes in full sentences', () => {
    expect(suggestionSentences(suggestion(1))).toEqual(['The advisor proposes a new agent named ui-reviewer on Sonnet.', 'The work runs through general-purpose on Opus today.']);
    expect(suggestionSentences(suggestion(1, { rationale: 'Dave wrote this definition for a trial.' }))).toEqual(['You wrote the agent ui-reviewer for a trial.']);
    expect(suggestionSentences(suggestion(1, { kind: 'model_change', targetAgentType: 'Explore', model: HAIKU, currentModel: SONNET }))).toEqual([
      'The advisor proposes that Explore runs on Haiku.',
      'It runs on Sonnet today.',
    ]);
  });

  it('says where the suggestion stands with its trials', () => {
    expect(suggestionTrialSentence(suggestion(1))).toBe('No trial has run yet. Apply needs a trial that passed.');
    expect(suggestionTrialSentence(suggestion(1, { trialPassed: true }))).toBe('A trial passed, so you can apply the suggestion.');
    expect(suggestionTrialSentence(suggestion(1, { latestTrial: { id: 4, status: 'done', passed: false } }))).toBe('Trial 4 did not pass. Apply needs a trial that passed.');
    expect(suggestionTrialSentence(suggestion(1, { latestTrial: { id: 4, status: 'running', passed: null } }))).toBe('Trial 4 is running now.');
  });

  it('keeps dismissed suggestions in their own rack and applied ones after open ones', () => {
    const r = suggestionRacks([suggestion(1), suggestion(2, { status: 'applied' }), suggestion(3), suggestion(4, { status: 'dismissed' })]);
    expect(r.now.map((s) => s.id)).toEqual([3, 1, 2]);
    expect(r.dismissed.map((s) => s.id)).toEqual([4]);
  });

  it('replaces a suggestion or adds a new one at the front', () => {
    const list = [suggestion(1), suggestion(2)];
    expect(upsertSuggestion(list, suggestion(2, { status: 'dismissed' })).map((s) => s.status)).toEqual(['open', 'dismissed']);
    expect(upsertSuggestion(list, suggestion(3)).map((s) => s.id)).toEqual([3, 1, 2]);
  });
});

describe('The advisor status', () => {
  const time = (iso: string) => `at ${iso.slice(11, 16)}`;
  const base: AdvisorStatus = { enabled: true, intervalDays: 7, lastRun: null, nextDueAt: '2026-12-30T10:00:00Z' };

  it('says that the advisor has not run yet', () => {
    expect(advisorSentences(base, time)).toEqual(['The advisor has not run yet.', 'The next weekly run is due at 10:00, once ACC holds at least ten recent helper calls.']);
  });
  it('reports a finished manual run with its cost', () => {
    const a = { ...base, lastRun: { id: 1, trigger: 'manual', status: 'done', startedAt: '2026-12-23T09:00:00Z', finishedAt: '2026-12-23T09:01:00Z', error: null, suggestions: 2, costUsd: 0.12 } };
    expect(advisorSentences(a, time).slice(0, 2)).toEqual(['The advisor last ran at 09:01 when you asked and made 2 new suggestions.', 'That run cost $0.12.']);
    expect(advisorRunning(a)).toBe(false);
  });
  it('reports a running run and a failed run', () => {
    const running = { ...base, lastRun: { id: 1, trigger: 'weekly', status: 'running', startedAt: '2026-12-23T09:00:00Z', finishedAt: null, error: null, suggestions: 0, costUsd: null } };
    expect(advisorSentences(running, time)[0]).toBe('The advisor started at 09:00 on its weekly schedule and is still running.');
    expect(advisorRunning(running)).toBe(true);
    const failed = { ...running, lastRun: { ...running.lastRun, status: 'failed', finishedAt: '2026-12-23T09:02:00Z' } };
    expect(advisorSentences(failed, time)[0]).toBe("The advisor's last run on its weekly schedule failed at 09:02.");
  });
  it('says when the weekly run is off', () => {
    expect(advisorSentences({ ...base, enabled: false, nextDueAt: null }, time)).toContain('The weekly run is off. You can still run the advisor now.');
  });
});

describe('Definition checks mirror the server', () => {
  it('splits tools on commas and new lines, but not inside a rule', () => {
    expect(parseTools('Read, Grep\nBash(git log:*), Bash(npm run a,b)')).toEqual(['Read', 'Grep', 'Bash(git log:*)', 'Bash(npm run a,b)']);
    expect(parseTools(' , ')).toEqual([]);
  });

  it('accepts a good definition and lowercases the name', () => {
    const r = checkDefinition({ name: ' UI-Reviewer ', description: 'Reviews pages.', tools: 'Read, mcp__playwright__browser_snapshot', prompt: 'Review the page.' });
    expect(r.errors).toEqual({});
    expect(r.value).toEqual({ name: 'ui-reviewer', description: 'Reviews pages.', prompt: 'Review the page.', tools: ['Read', 'mcp__playwright__browser_snapshot'] });
  });

  it('names each field that fails', () => {
    const r = checkDefinition({ name: 'UI reviewer!', description: '', tools: 'read files', prompt: ' ' });
    expect(Object.keys(r.errors).sort()).toEqual(['description', 'name', 'prompt', 'tools']);
    expect(r.errors.tools).toContain('"read files" does not look like a Claude Code tool.');
    expect(checkDefinition({ name: `a${'b'.repeat(64)}`, description: 'x', tools: '', prompt: 'x' }).errors.name).toBeDefined();
    expect(checkDefinition({ name: 'ok', description: 'x'.repeat(2001), tools: '', prompt: 'x' }).errors.description).toBe('The description has at most 2,000 characters.');
    expect(checkDefinition({ name: 'ok', description: 'x', tools: Array.from({ length: 31 }, (_, i) => `Tool${i}`).join(','), prompt: 'x' }).errors.tools).toBe(
      'A definition names at most 30 tools.',
    );
  });
});

describe('Cases', () => {
  it('picks the first usable calls up to the limit', () => {
    const list = defaultCases([candidate(1), candidate(2, { excluded: 'The folder had uncommitted changes.' }), candidate(3), candidate(4)], 2);
    expect(list.map((c) => c.usageRecordId)).toEqual([1, 3]);
  });

  it('adds and removes a case, and refuses an excluded call and a sixth case', () => {
    let r = toggleCase([], candidate(1), 5);
    expect(r.list.map((c) => c.usageRecordId)).toEqual([1]);
    r = toggleCase(r.list, candidate(1), 5);
    expect(r.list).toEqual([]);
    expect(toggleCase([], candidate(2, { excluded: 'The project is not a git repo.' }), 5).error).toBe('The project is not a git repo.');
    const five = defaultCases([1, 2, 3, 4, 5].map((i) => candidate(i)), 5);
    const sixth = toggleCase(five, candidate(6), 5);
    expect(sixth.list).toHaveLength(5);
    expect(sixth.error).toBe('A trial has at most 5 cases. Remove one before you add another.');
  });

  it('lists the problems of a case list', () => {
    expect(caseProblems([], 5)).toEqual(['A trial needs at least one case.']);
    const list = defaultCases([candidate(1)], 5).map((c) => ({ ...c, prompt: ' ' }));
    expect(caseProblems(list, 5)).toEqual(['Case 1 needs a prompt.']);
  });

  it('sends an edited prompt and leaves an unchanged one out', () => {
    const list = defaultCases([candidate(1), candidate(2)], 5);
    list[1] = { ...list[1]!, prompt: 'Review only the header.' };
    expect(casesPayload(list)).toEqual([{ usageRecordId: 1 }, { usageRecordId: 2, prompt: 'Review only the header.' }]);
  });

  it("rebuilds a trial's cases with the original prompts from the candidates", () => {
    const t = {
      cases: [
        { id: 1, position: 1, usageRecordId: 2, projectId: 1, projectName: 'tide-tables', commitSha: 'abc1234', prompt: 'Edited.', originalAgentType: 'general-purpose', originalModel: OPUS, originalOutput: null, leadNext: null, originalOutcome: 'used', originalCostUsd: null, originalTokens: null, originalDurationMs: null },
      ],
    } as unknown as Trial;
    const out = casesFromTrial(t, [candidate(2)]);
    expect(out[0]).toMatchObject({ usageRecordId: 2, prompt: 'Edited.', original: 'Review page 2 for contrast problems.' });
    expect(shortSha('abcdef1234')).toBe('abcdef1');
    expect(shortSha(null)).toBe('no commit');
  });
});

describe('Models of a trial', () => {
  it('checks the model list like the server', () => {
    expect(modelProblems([HAIKU, SONNET, OPUS])).toEqual([]);
    expect(modelProblems([])).toEqual(['Pick at least one model.']);
    expect(modelProblems(['a1', 'b1', 'c1', 'd1', 'e1'])).toEqual(['A trial tries at most four models.']);
    expect(modelProblems(['Claude Opus'])[0]).toContain('"Claude Opus" is not a model ID.');
  });
  it('toggles a model', () => {
    expect(toggleModel([HAIKU, SONNET], HAIKU)).toEqual([SONNET]);
    expect(toggleModel([SONNET], OPUS)).toEqual([SONNET, OPUS]);
  });
});

describe('The trial state', () => {
  it('counts the progress and says it in a sentence', () => {
    const t = { status: 'running' as const, runs: [run(1, { status: 'done' }), run(2, { status: 'failed' }), run(3, { status: 'running' }), run(4)] };
    expect(trialProgress(t)).toEqual({ total: 4, finished: 2, running: 1, pending: 1, skipped: 0 });
    expect(progressSentence(t)).toBe('2 of 4 runs are finished. One run is going now.');
    expect(progressSentence({ status: 'stopped', runs: [run(1, { status: 'done' }), run(2, { status: 'skipped' })] })).toBe('1 of 2 runs are finished. 1 run was skipped.');
    expect(progressSentence({ status: 'draft', runs: [] })).toBe('The trial has no runs yet.');
  });

  it("labels today's way and the verdict", () => {
    expect(variantLabel({ variant: 'today', model: OPUS })).toBe("Opus (today's way)");
    expect(verdict({ status: 'done', passed: true })).toEqual({ text: 'passed', tone: 'ok' });
    expect(verdict({ status: 'done', passed: false })).toEqual({ text: 'did not pass', tone: 'danger' });
    expect(verdict({ status: 'running', passed: null }).tone).toBe('neutral');
  });

  it('names the runs and the cost on the confirm button, and refuses an estimate with problems', () => {
    expect(confirmLabel(estimate())).toBe('Confirm: start 6 runs for about $1.42');
    expect(confirmLabel(estimate({ runs: 1 }))).toBe('Confirm: start 1 run for about $1.42');
    expect(canConfirm(estimate())).toBe(true);
    expect(canConfirm(estimate({ problems: ['Another trial is running.'] }))).toBe(false);
    expect(canConfirm(null)).toBe(false);
    expect(budgetSentence(estimate())).toBe('Trials spent $2.00 today of the $10.00 daily limit, so $8.00 is left.');
  });

  it('summarises a results row in one sentence', () => {
    expect(rowSummary({ label: 'Sonnet', passRate: 1, medianCostUsd: 0.03, medianDurationMs: 20_000, medianTokens: 11_000 })).toBe(
      'Sonnet passed 100% at a median cost of $0.03, a median time of 20 s, and median tokens of 11k.',
    );
  });
});

describe('Apply', () => {
  const p = (extra: Partial<AdoptionPreview> = {}): AdoptionPreview => ({
    suggestionId: 1,
    destination: 'project_agent',
    projectId: 2,
    name: 'ui-reviewer',
    model: SONNET,
    description: [],
    before: null,
    after: '---\nname: ui-reviewer\n---\n',
    taskOffer: null,
    warnings: [],
    problems: [],
    planKey: 'k',
    ...extra,
  });

  it('names the change on the apply button', () => {
    expect(adoptLabel(p(), 'tide-tables')).toBe('Apply: add ui-reviewer to the ACC project agents of tide-tables');
    expect(adoptLabel(p({ destination: 'catalog' }), null)).toBe("Apply: add ui-reviewer to ACC's catalog as acc/agent/ui-reviewer");
    const offer = { projectId: 5, projectName: 'agent-plugins', pluginKey: 'helpers@agent-plugins', task: { name: 'Add the ui-reviewer agent', description: '' }, taskPreview: null };
    expect(adoptLabel(p({ destination: 'plugin_task', taskOffer: offer }), null)).toBe('Apply: start the task \u201cAdd the ui-reviewer agent\u201d in agent-plugins');
  });

  it('applies only a preview without problems, and a plugin task only with its offer', () => {
    expect(canAdopt(p())).toBe(true);
    expect(canAdopt(p({ problems: ['No trial of this suggestion has passed yet.'] }))).toBe(false);
    expect(canAdopt(p({ destination: 'plugin_task' }))).toBe(false);
    expect(canAdopt(null)).toBe(false);
  });

  it('asks for the project or the plugin before a preview', () => {
    expect(adoptChoiceProblem('project_agent', null, '')).toBe('Pick the project that gets the agent.');
    expect(adoptChoiceProblem('plugin_task', null, ' ')).toBe('Pick the plugin that should own the agent.');
    expect(adoptChoiceProblem('catalog', null, '')).toBeNull();
  });
});

describe('Adopted agents', () => {
  it('sets the live numbers next to the trial numbers', () => {
    const [trial, live] = adoptionRows(adoption());
    expect(trial).toEqual({ label: 'Trial', passRate: '100%', cost: '$0.03', time: '20 s', tokens: '11k', calls: 'trial 7' });
    expect(live).toEqual({ label: 'Live', passRate: '60%', cost: '$0.04', time: '25 s', tokens: '12k', calls: '6 calls, 5 with an outcome' });
  });
  it('says when there are no live calls yet', () => {
    const [, live] = adoptionRows(adoption({ live: { calls: 0, withOutcome: 0, passRate: null, medianCostUsd: null, medianDurationMs: null, medianTokens: null } }));
    expect(live.passRate).toBe('too few calls');
    expect(live.cost).toBe('no calls yet');
  });
  it('marks a live pass rate more than ten points below the trial', () => {
    expect(adoptionDrift(adoption())).toBe(true);
    expect(adoptionDrift(adoption({ live: { ...adoption().live, passRate: 0.95 } }))).toBe(false);
  });
  it('says where the agent went', () => {
    expect(adoptionWhere(adoption())).toBe('It is an ACC project agent in tide-tables.');
    expect(adoptionWhere(adoption({ destination: 'catalog' }))).toBe("It is in ACC's catalog as acc/agent/ui-reviewer.");
  });
});

describe('Usage labels', () => {
  it('names each outcome', () => {
    expect(outcomeLabel('used')).toBe('used');
    expect(outcomeLabel('rerun')).toBe('run again');
    expect(outcomeLabel('corrected')).toBe('corrected');
    expect(outcomeLabel(null)).toBe('not decided');
    expect(usedShare({ used: 8, rerun: 1, corrected: 1, unknown: 4 })).toBe('8 of 10 used');
    expect(usedShare({ used: 0, rerun: 0, corrected: 0, unknown: 3 })).toBe('no outcome yet');
  });
});

describe('Trial settings', () => {
  const s: TrialSettingsValue = { dailySpendLimitUsd: 10, maxCases: 5, minPassRate: 0.6, maxTurns: 30, runTimeoutMinutes: 15, advisorEnabled: true, advisorIntervalDays: 7, adoptionMinCalls: 5 };

  it('shows the pass rate as a percentage and sends a share', () => {
    const d = trialSettingsDraft(s);
    expect(d.minPassRate).toBe('60');
    const r = parseTrialSettings({ ...d, minPassRate: '75', dailySpendLimitUsd: '4.5' });
    expect(r.errors).toEqual({});
    expect(r.patch).toMatchObject({ minPassRate: 0.75, dailySpendLimitUsd: 4.5, maxCases: 5, advisorEnabled: true });
  });

  it('refuses values outside the server limits', () => {
    const r = parseTrialSettings({ ...trialSettingsDraft(s), maxCases: '6', maxTurns: '2.5', dailySpendLimitUsd: '', minPassRate: '120' });
    expect(r.errors).toEqual({
      maxCases: 'A trial can have from 1 to 5 cases.',
      maxTurns: 'The turn limit of a trial run must be a whole number from 1 to 200.',
      dailySpendLimitUsd: 'The daily trial spend limit must be a number of dollars from 0 to 1,000.',
      minPassRate: 'The pass rate for Apply must be a number from 0 to 100 percent.',
    });
  });

  it('says what changed in full sentences', () => {
    expect(trialSettingsChanges(s, { ...s, dailySpendLimitUsd: 4, advisorEnabled: false })).toEqual([
      'Trials now stop for the day at $4.00.',
      'The advisor no longer runs on its own. You can still run it by hand.',
    ]);
    expect(trialSettingsChanges(s, s)).toEqual(['Nothing changed.']);
  });
});

describe('Finding sources (spec section 6.20, item 32)', () => {
  it('gives each source its own label', () => {
    expect(findingSourceLabel('dave')).toBe('from your flag');
    expect(findingSourceLabel('judge')).toBe('from the judge');
    expect(findingSourceLabel('always_allow')).toBe('from repeated approvals');
    expect(findingSourceLabel('adoption')).toBe('from an adopted agent\u2019s live numbers');
  });

  it('holds an adoption finding without a proposal as below its trial', () => {
    expect(findingHolder(finding({ source: 'adoption' }))).toEqual({ label: 'Below trial', tone: 'failure' });
    expect(findingStateSentence(finding({ source: 'adoption' }))).toContain('ACC proposes no change for this agent.');
    const withProposal = finding({ source: 'adoption', proposal: { kind: 'project_agent', summary: 'Run it on Opus.', name: 'ui-reviewer', model: OPUS } });
    expect(findingHolder(withProposal).label).toBe('Proposed');
    expect(findingStateSentence(withProposal)).toBe('ACC proposes the next stronger model for this agent. The preview shows the change before anything happens.');
    expect(findingStateSentence(finding())).toContain('The judge proposes no change');
  });
});
