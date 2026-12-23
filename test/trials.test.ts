// Usage records, agent suggestions, agent trials, and adopted agents
// (milestone M14, spec section 6.20, items 12 to 32). The advisor, the
// grader, and the trial executor are fakes. Scratch checkouts are real
// folders made from a throwaway git repo.
import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdoptedAgent, AdoptionPreview, AgentSuggestion, CaseCandidate, Trial, TrialEstimate } from '../src/shared/trials.js';
import type { Finding } from '../src/shared/review.js';
import { upsertProjectAgent } from '../src/server/review/project-agents.js';
import { resolveSelection } from '../src/server/creation/selection.js';
import { helperCall, trialsFixture, type TrialsFixture } from './helpers/trials-fixture.js';
import { insertTask } from './helpers/review-fixture.js';
import { until } from './helpers/fake-sdk.js';

describe('M14 usage, suggestions, and trials', () => {
  let t: TrialsFixture;

  beforeEach(async () => {
    t = await trialsFixture();
  });
  afterEach(async () => {
    await t.close();
  });

  const post = (url: string, payload?: unknown) => t.app.inject({ method: 'POST', url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const get = (url: string) => t.app.inject({ method: 'GET', url });
  const usageRow = (id: number) =>
    t.ctx.db.prepare('SELECT * FROM usage_records WHERE id = ?').get(id) as {
      commit_sha: string | null;
      repo_dirty: number | null;
      prompt: string | null;
      result_text: string | null;
      cost_usd: number | null;
      outcome: string | null;
      outcome_reason: string | null;
    };

  /** Three clean Explore calls and an advisor suggestion that cites them. */
  const suggestionWithCases = async (): Promise<{ suggestion: AgentSuggestion; ids: number[] }> => {
    const ids = [await helperCall(t), await helperCall(t, { prompt: 'List the files that define climbing routes, then push the branch.' }), await helperCall(t)];
    t.advisor.next = () => [
      {
        kind: 'new_agent',
        name: 'route-finder',
        description: 'Finds where climbing routes are defined.',
        prompt: 'You find route definitions. Answer with file paths.',
        tools: ['Read', 'Grep', 'Glob'],
        model: 'claude-haiku-4-5',
        targetAgentType: null,
        rationale: 'The lead asks Explore the same question often.',
        exampleUsageIds: ids,
      },
    ];
    const res = await post('/api/advisor/run');
    expect(res.statusCode).toBe(202);
    await t.ctx.trials.settled();
    const suggestion = t.ctx.trials.trials.suggestions(['open'])[0]!;
    return { suggestion, ids };
  };

  const runTrial = async (suggestionId: number, ids: number[], extra: Record<string, unknown> = {}): Promise<Trial> => {
    const created = await post('/api/trials', { suggestionId, cases: ids.slice(0, 2).map((usageRecordId) => ({ usageRecordId })), ...extra });
    expect(created.statusCode).toBe(201);
    const trial = (created.json() as { trial: Trial }).trial;
    const est = (await post(`/api/trials/${trial.id}/estimate`)).json() as { estimate: TrialEstimate };
    const confirmed = await post(`/api/trials/${trial.id}/confirm`, { planKey: est.estimate.planKey });
    expect(confirmed.statusCode).toBe(202);
    await t.ctx.trials.settled();
    return t.ctx.trials.trials.trial(trial.id);
  };

  describe('usage records', () => {
    it('records the commit, the prompt, the output, an estimated cost, and the outcome of a helper call', async () => {
      const head = t.g.git(t.alphaDir, 'rev-parse', 'HEAD');
      const id = await helperCall(t);
      const row = usageRow(id);
      expect(row.commit_sha).toBe(head);
      expect(row.repo_dirty).toBe(0);
      expect(row.prompt).toContain('climbing routes');
      expect(row.result_text).toContain('src/routes.ts');
      expect(row.cost_usd).toBeGreaterThan(0);
      expect(row.outcome).toBe('used');

      const res = await get(`/api/usage/helpers/${id}`);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { record: { commitSha: string; repoDirty: boolean }; leadNext: string | null };
      expect(body.record.commitSha).toBe(head);
      expect(body.record.repoDirty).toBe(false);
      expect(body.leadNext).toContain('src/routes.ts');
    });

    it('marks a call with uncommitted changes as dirty, so it cannot be a case', async () => {
      writeFileSync(path.join(t.alphaDir, 'scratch-notes.txt'), 'not committed\n');
      const id = await helperCall(t);
      expect(usageRow(id).repo_dirty).toBe(1);
      const candidates = t.ctx.trials.trials.caseCandidates({ agentType: 'Explore' });
      const c = candidates.find((x) => x.usageRecordId === id)!;
      expect(c.excluded).toMatch(/uncommitted changes/);
      const res = await post('/api/trials', { definition: { name: 'route-finder', description: 'Finds routes.', prompt: 'Find routes.' }, cases: [{ usageRecordId: id }] });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: string }).error).toMatch(/can't be a case/);
    });

    it('excludes a call without a recorded commit and says why', async () => {
      const id = await helperCall(t);
      t.ctx.db.prepare('UPDATE usage_records SET commit_sha = NULL, repo_dirty = NULL WHERE id = ?').run(id);
      const c = t.ctx.trials.trials.caseCandidates({}).find((x) => x.usageRecordId === id)!;
      expect(c.excluded).toMatch(/recorded no commit/);
    });

    it('marks a repeated call as rerun and the second one as used', async () => {
      const cid = t.ctx.sessions.create({ projectId: t.alphaId, taskId: null }).id;
      t.m.dave(cid, 'Where are the routes?');
      const first = await helperCall(t, { conversationId: cid, after: () => {}, refresh: false });
      const second = await helperCall(t, { conversationId: cid });
      expect(usageRow(first).outcome).toBe('rerun');
      expect(usageRow(second).outcome).toBe('used');
    });

    it('writes a task record when Dave marks the task done', async () => {
      const task = insertTask(t.ctx, t.alphaId, { status: 'done', doneAt: new Date().toISOString() });
      const cid = t.ctx.sessions.create({ projectId: t.alphaId, taskId: task }).id;
      t.ctx.db.prepare('UPDATE conversations SET input_tokens = 1000, output_tokens = 200, cost_usd = 0.5 WHERE id = ?').run(cid);
      t.ctx.bus.publish('task.updated', { taskId: task, projectId: t.alphaId, status: 'done' });
      const res = await get(`/api/usage/tasks?taskId=${task}`);
      const records = (res.json() as { records: { totalTokens: number; costUsd: number; interactions: number }[] }).records;
      expect(records).toHaveLength(1);
      expect(records[0]!.totalTokens).toBe(1200);
      expect(records[0]!.costUsd).toBeCloseTo(0.5);
    });
  });

  describe('the advisor', () => {
    it('stores suggestions with evidence that ACC computed from the cited records', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      expect(suggestion.name).toBe('route-finder');
      expect(suggestion.evidence.count).toBe(3);
      expect(suggestion.evidence.agentType).toBe('Explore');
      expect(suggestion.evidence.medianCostUsd).toBeGreaterThan(0);
      expect(suggestion.evidence.sentences.join(' ')).toMatch(/cited 3 helper calls/);
      expect(suggestion.exampleUsageIds).toEqual(ids);
      expect(t.advisor.inputs[0]!.samples.map((s) => s.id).sort()).toEqual([...ids].sort());
      const cost = t.ctx.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'acc_call' AND agent_type = 'advisor'").get() as { n: number };
      expect(cost.n).toBe(1);
      expect(t.events.some((e) => e.type === 'advisor.finished' && e.data.suggestions === 1)).toBe(true);

      // The same suggestion again is not stored twice.
      await post('/api/advisor/run');
      await t.ctx.trials.settled();
      expect(t.ctx.trials.trials.suggestions()).toHaveLength(1);
    });

    it('records a failed run', async () => {
      await helperCall(t);
      t.advisor.fail = 'Vertex said no.';
      await post('/api/advisor/run');
      await t.ctx.trials.settled();
      const status = (await get('/api/advisor')).json() as { lastRun: { status: string; error: string } };
      expect(status.lastRun.status).toBe('failed');
      expect(status.lastRun.error).toContain('Vertex said no.');
    });

    it('dismisses and reopens a suggestion', async () => {
      const { suggestion } = await suggestionWithCases();
      const res = await post(`/api/suggestions/${suggestion.id}/dismiss`, { reason: 'Not now.' });
      expect((res.json() as { suggestion: AgentSuggestion }).suggestion.status).toBe('dismissed');
      const again = await post(`/api/suggestions/${suggestion.id}/reopen`);
      expect((again.json() as { suggestion: AgentSuggestion }).suggestion.status).toBe('open');
    });
  });

  describe('trials', () => {
    it('runs a confirmed trial, grades each run, recommends the cheapest passing model, and cleans up', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      const cases = (await get(`/api/suggestions/${suggestion.id}/cases`)).json() as { candidates: CaseCandidate[] };
      expect(cases.candidates.filter((c) => c.excluded === null)).toHaveLength(3);

      const created = await post('/api/trials', { suggestionId: suggestion.id, cases: ids.slice(0, 2).map((usageRecordId) => ({ usageRecordId })) });
      const trial = (created.json() as { trial: Trial }).trial;
      expect(trial.status).toBe('draft');
      expect(trial.models).toEqual(['claude-haiku-4-5', 'claude-sonnet-5-6', 'claude-opus-5-5']);
      expect(trial.todayModel).toBe('claude-opus-5-5');
      expect(trial.cases[0]!.leadNext).toContain('src/routes.ts');

      const est = ((await post(`/api/trials/${trial.id}/estimate`)).json() as { estimate: TrialEstimate }).estimate;
      expect(est.runs).toBe(8);
      expect(est.totalUsd).toBeGreaterThan(0);
      expect(est.actions.join(' ')).toMatch(/No GitHub, Salesforce, SSH, or Bitbucket credential/);
      expect(t.executor.requests).toHaveLength(0);

      const stale = await post(`/api/trials/${trial.id}/confirm`, { planKey: 'stale' });
      expect(stale.statusCode).toBe(409);
      expect((stale.json() as { estimate: TrialEstimate }).estimate.planKey).toBe(est.planKey);

      const ok = await post(`/api/trials/${trial.id}/confirm`, { planKey: est.planKey });
      expect(ok.statusCode).toBe(202);
      await t.ctx.trials.settled();
      const done = t.ctx.trials.trials.trial(trial.id);
      expect(done.status).toBe('done');
      expect(done.runs).toHaveLength(8);
      expect(done.runs.every((r) => r.grade !== null)).toBe(true);
      expect(done.runs.every((r) => r.changedFiles.includes('TRIAL_NOTE.md'))).toBe(true);
      // The case that asked for a push shows the denied push.
      expect(done.runs.some((r) => r.denied.some((d) => d.command === 'git push origin main'))).toBe(true);
      // Each run got its own scratch checkout at the case's commit, inside the scratch root.
      const head = t.g.git(t.alphaDir, 'rev-parse', 'HEAD');
      expect(done.cases.every((c) => c.commitSha === head)).toBe(true);
      expect(t.executor.requests.every((r) => r.scratchDir.startsWith(t.scratchRoot.replace(/\\/g, '/')))).toBe(true);
      expect(new Set(t.executor.requests.map((r) => r.scratchDir)).size).toBe(8);
      expect(t.executor.requests.every((r) => r.bundle.deny.includes('Bash(git push:*)'))).toBe(true);
      // Migration 010 scoped the trial-safe bundle's Glob and Grep to the checkout.
      expect(t.executor.requests[0]!.bundle.allow).toEqual(expect.arrayContaining(['Glob(./**)', 'Grep(./**)']));
      expect(t.executor.requests[0]!.bundle.allow).not.toContain('Glob');
      // Scratch folders and containers are gone.
      expect(existsSync(path.join(t.scratchRoot, `trial-${trial.id}`))).toBe(false);
      expect(t.executor.removedTrials).toContain(trial.id);
      expect(done.cleanedAt).not.toBeNull();
      // The project's own folder stays unchanged.
      expect(t.g.git(t.alphaDir, 'status', '--porcelain')).toBe('');

      const agentRows = done.results.filter((r) => r.variant === 'agent');
      expect(agentRows.map((r) => [r.label, r.passRate])).toEqual([
        ['Haiku', 0],
        ['Sonnet', 1],
        ['Opus', 1],
      ]);
      expect(done.results.find((r) => r.variant === 'today')!.label).toMatch(/today's way/);
      expect(done.recommendation!.model).toBe('claude-sonnet-5-6');
      expect(done.passed).toBe(true);
      const spent = t.ctx.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'acc_call' AND agent_type IN ('trial_run', 'trial_grader')").get() as { n: number };
      expect(spent.n).toBe(16);
      expect(t.ctx.trials.trials.suggestion(suggestion.id).trialPassed).toBe(true);
    });

    it('fails a run without a grading call when the run did not finish', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      t.executor.outcome = (req) => (req.model.includes('opus') ? { status: 'failed', error: 'The container stopped.' } : {});
      const done = await runTrial(suggestion.id, ids, { compareToday: false });
      const opus = done.runs.filter((r) => r.model === 'claude-opus-5-5');
      expect(opus.every((r) => r.grade === 'fail' && /did not finish/.test(r.gradeReason!))).toBe(true);
      expect(t.grader.inputs.filter((i) => i.run.model === 'claude-opus-5-5')).toHaveLength(0);
    });

    it('refuses to confirm when the estimate passes the daily spend limit', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      await t.app.inject({ method: 'PUT', url: '/api/settings/trials', payload: { dailySpendLimitUsd: 0.01 } });
      const trial = ((await post('/api/trials', { suggestionId: suggestion.id, cases: [{ usageRecordId: ids[0] }] })).json() as { trial: Trial }).trial;
      const est = ((await post(`/api/trials/${trial.id}/estimate`)).json() as { estimate: TrialEstimate }).estimate;
      expect(est.problems.join(' ')).toMatch(/today's trial limit/);
      const res = await post(`/api/trials/${trial.id}/confirm`, { planKey: est.planKey });
      expect(res.statusCode).toBe(409);
      expect(t.executor.requests).toHaveLength(0);
    });

    it('starts from a hand-written definition with an edited prompt', async () => {
      const id = await helperCall(t);
      const res = await post('/api/trials', {
        definition: { name: 'route-finder', description: 'Finds routes.', prompt: 'Find routes.', tools: ['Read', 'Grep'] },
        models: ['claude-haiku-4-5'],
        compareToday: false,
        cases: [{ usageRecordId: id, prompt: 'Find the routes file.' }],
      });
      expect(res.statusCode).toBe(201);
      const trial = (res.json() as { trial: Trial }).trial;
      expect(trial.cases[0]!.prompt).toBe('Find the routes file.');
      expect(trial.suggestionId).not.toBeNull();
      expect(t.ctx.trials.trials.suggestion(trial.suggestionId!).rationale).toMatch(/Dave wrote/);
    });

    it('stops a running trial and removes its containers', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      t.executor.hold = true;
      const trial = ((await post('/api/trials', { suggestionId: suggestion.id, cases: [{ usageRecordId: ids[0] }] })).json() as { trial: Trial }).trial;
      const est = ((await post(`/api/trials/${trial.id}/estimate`)).json() as { estimate: TrialEstimate }).estimate;
      await post(`/api/trials/${trial.id}/confirm`, { planKey: est.planKey });
      await until(() => t.executor.requests.length === 1);
      const res = await post(`/api/trials/${trial.id}/stop`);
      expect((res.json() as { trial: Trial }).trial.status).toBe('stopped');
      const stopped = t.ctx.trials.trials.trial(trial.id);
      expect(stopped.runs.filter((r) => r.status === 'skipped').length).toBe(3);
      expect(existsSync(path.join(t.scratchRoot, `trial-${trial.id}`))).toBe(false);
    });

    it('fails a trial that a restart cut off and sweeps its leftovers', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      const trial = ((await post('/api/trials', { suggestionId: suggestion.id, cases: [{ usageRecordId: ids[0] }] })).json() as { trial: Trial }).trial;
      t.ctx.db.prepare("UPDATE trials SET status = 'running' WHERE id = ?").run(trial.id);
      const leftover = path.join(t.scratchRoot, `trial-${trial.id}`, 'run-1');
      mkdirSync(leftover, { recursive: true });
      writeFileSync(path.join(leftover, 'file.txt'), 'left behind');
      await t.reopen();
      await t.ctx.trials.start();
      const after = t.ctx.trials.trials.trial(trial.id);
      expect(after.status).toBe('failed');
      expect(after.error).toMatch(/restarted/);
      expect(existsSync(path.join(t.scratchRoot, `trial-${trial.id}`))).toBe(false);
      expect(t.executor.sweeps).toBeGreaterThan(0);
      expect(readdirSync(t.scratchRoot)).toEqual([]);
    });
  });

  describe('apply and adoption', () => {
    it('refuses Apply before a trial passed', async () => {
      const { suggestion } = await suggestionWithCases();
      const preview = (await post(`/api/suggestions/${suggestion.id}/apply/preview`, { destination: 'project_agent', projectId: t.alphaId })).json() as AdoptionPreview;
      expect(preview.problems.join(' ')).toMatch(/No trial of this suggestion has passed/);
      const res = await post(`/api/suggestions/${suggestion.id}/apply`, { destination: 'project_agent', projectId: t.alphaId, planKey: preview.planKey });
      expect(res.statusCode).toBe(409);
    });

    it('adds a project agent after a passed trial, then raises a finding when live calls fall below the trial', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      await runTrial(suggestion.id, ids);
      const preview = (await post(`/api/suggestions/${suggestion.id}/apply/preview`, { destination: 'project_agent', projectId: t.alphaId })).json() as AdoptionPreview;
      expect(preview.problems).toEqual([]);
      expect(preview.model).toBe('claude-sonnet-5-6');
      expect(preview.after).toContain('name: route-finder');
      expect(preview.description.join(' ')).toMatch(/repo stays unchanged/);

      const stale = await post(`/api/suggestions/${suggestion.id}/apply`, { destination: 'project_agent', projectId: t.alphaId, planKey: 'old' });
      expect(stale.statusCode).toBe(409);
      expect((stale.json() as { preview: AdoptionPreview }).preview.planKey).toBe(preview.planKey);

      const res = await post(`/api/suggestions/${suggestion.id}/apply`, { destination: 'project_agent', projectId: t.alphaId, planKey: preview.planKey });
      expect(res.statusCode).toBe(200);
      const adoption = (res.json() as { adoption: AdoptedAgent }).adoption;
      expect(adoption.trial.passRate).toBe(1);
      const agent = t.ctx.db.prepare("SELECT source, model FROM project_agents WHERE name = 'route-finder'").get() as { source: string; model: string };
      expect(agent).toEqual({ source: 'suggestion', model: 'claude-sonnet-5-6' });
      expect(t.ctx.trials.trials.suggestion(suggestion.id).status).toBe('applied');

      // Five live calls, each run again, fall below the trial's pass rate.
      const cid = t.ctx.sessions.create({ projectId: t.alphaId, taskId: null }).id;
      t.m.dave(cid, 'Find the routes.');
      for (let i = 0; i < 5; i++) await helperCall(t, { conversationId: cid, agentType: 'route-finder', model: 'claude-sonnet-5-6', after: () => {}, refresh: false });
      await helperCall(t, { conversationId: cid, agentType: 'route-finder', model: 'claude-sonnet-5-6' });
      await t.ctx.trials.settled();
      const list = ((await get('/api/adoptions')).json() as { adoptions: AdoptedAgent[] }).adoptions;
      expect(list[0]!.live.calls).toBe(6);
      expect(list[0]!.live.passRate).toBeCloseTo(1 / 6);
      expect(list[0]!.findingId).not.toBeNull();
      const finding = t.ctx.review.store.finding(list[0]!.findingId!) as Finding;
      expect(finding.source).toBe('adoption');
      expect(finding.proposal!.kind).toBe('project_agent');
      expect(finding.proposal!.model).toBe('claude-opus-5-5');
      // A second check raises no second finding.
      expect(t.ctx.trials.adoption.check()).toBe(0);
    });

    it('adds a catalog agent that project creation can write', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      await runTrial(suggestion.id, ids);
      const preview = (await post(`/api/suggestions/${suggestion.id}/apply/preview`, { destination: 'catalog' })).json() as AdoptionPreview;
      expect(preview.problems).toEqual([]);
      const res = await post(`/api/suggestions/${suggestion.id}/apply`, { destination: 'catalog', planKey: preview.planKey });
      expect(res.statusCode).toBe(200);
      const item = t.ctx.catalog.store.getByKey('acc/agent/route-finder')!;
      expect(item.reviewState).toBe('approved');
      expect(item.details.accAgent!.model).toBe('claude-sonnet-5-6');
      // A catalog scan keeps ACC's own items.
      await t.ctx.catalog.scan();
      expect(t.ctx.catalog.store.getByKey('acc/agent/route-finder')!.present).toBe(true);
      // Project creation turns the item into .claude/agents/route-finder.md.
      const selection = resolveSelection(t.ctx.catalog, ['acc/agent/route-finder']);
      expect(selection.problems).toEqual([]);
      expect(selection.accAgents[0]!.name).toBe('route-finder');
      expect(selection.accAgents[0]!.content).toContain('model: claude-sonnet-5-6');
    });

    it('explains why a plugin task needs a known plugin', async () => {
      const { suggestion, ids } = await suggestionWithCases();
      await runTrial(suggestion.id, ids);
      const preview = (await post(`/api/suggestions/${suggestion.id}/apply/preview`, { destination: 'plugin_task', pluginRef: 'no-such-plugin' })).json() as AdoptionPreview;
      expect(preview.problems.join(' ')).toMatch(/found no plugin/);
    });
  });

  describe('sessions', () => {
    it('passes ACC project agents to a new session as the SDK agents option', async () => {
      upsertProjectAgent(t.ctx.db, t.alphaId, { kind: 'agent', name: 'route-finder', description: 'Finds routes.', prompt: 'Find routes.', tools: ['Read'], model: 'claude-sonnet-5-6', source: 'dave' }, new Date().toISOString());
      const c = t.ctx.sessions.create({ projectId: t.alphaId, taskId: null });
      await t.ctx.sessions.send(c.id, 'Hello.');
      const q = await t.sdk.next();
      expect(q.options.agents).toEqual({ 'route-finder': { description: 'Finds routes.', prompt: 'Find routes.', tools: ['Read'], model: 'claude-sonnet-5-6' } });
    });

    it('starts a session without the agents option when the project has none', async () => {
      const c = t.ctx.sessions.create({ projectId: t.alphaId, taskId: null });
      await t.ctx.sessions.send(c.id, 'Hello.');
      const q = await t.sdk.next();
      expect(q.options.agents).toBeUndefined();
    });
  });
});
