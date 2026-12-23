// Shared setup for the usage, suggestion, and trial tests (milestone M14).
// Every repo, prompt, and project here is synthetic. The advisor, the
// grader, and the trial executor are fakes, so no test reaches Vertex or
// Docker.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { FakeClock } from '../../src/server/alerts/clock.js';
import { createContext, type AppContext } from '../../src/server/context.js';
import type { AdvisorInput, AdvisorOutput, AdvisorSuggestionDraft, AgentAdvisor } from '../../src/server/trials/advisor.js';
import type { Grade, GradeInput, GradeOutput, RunGrader } from '../../src/server/trials/grader.js';
import type { TrialRunExecutor, TrialRunOutcome, TrialRunRequest } from '../../src/server/trials/runner.js';
import { StaticRuntimeProvider } from '../../src/server/sessions/runtime-port.js';
import type { ServerEvent } from '../../src/shared/events.js';
import { FakeDescriber } from './fake-describer.js';
import { fakeSdk, type FakeSdk } from './fake-sdk.js';
import { makeFixture, type Fixture } from './fixture.js';
import { makeGitFixture, type GitFixture } from './git-fixture.js';
import { FakeClassifier, FakeJudge, HANDLE, messages } from './review-fixture.js';
import { addProjects } from './add-projects.js';

export class FakeAdvisor implements AgentAdvisor {
  inputs: AdvisorInput[] = [];
  next: (input: AdvisorInput) => AdvisorSuggestionDraft[] = () => [];
  fail: string | null = null;
  async advise(input: AdvisorInput): Promise<AdvisorOutput> {
    this.inputs.push(input);
    if (this.fail) throw new Error(this.fail);
    return { suggestions: this.next(input), dropped: [], model: 'claude-opus-5-5', inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, cacheCreationTokens: 0 };
  }
}

/** Grades Haiku runs as fail and every other run as pass, unless a test changes `gradeFor`. */
export class FakeGrader implements RunGrader {
  inputs: GradeInput[] = [];
  gradeFor: (input: GradeInput) => Grade = (i) => (i.run.model.includes('haiku') ? 'fail' : 'pass');
  async grade(input: GradeInput): Promise<GradeOutput> {
    this.inputs.push(input);
    const grade = this.gradeFor(input);
    return { grade, reason: `The run's answer was a ${grade}.`, model: 'claude-opus-5-5', inputTokens: 3_000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 };
  }
}

const PRICES: Record<string, number> = { haiku: 0.01, sonnet: 0.03, opus: 0.08 };

/**
 * Pretends to run each trial run. It writes one file into the scratch
 * checkout, so the run has a change. A prompt that mentions "push" gets a
 * denied git push. `hold` makes runs wait until the trial's containers are
 * removed, as a stop does.
 */
export class FakeExecutor implements TrialRunExecutor {
  requests: TrialRunRequest[] = [];
  removedTrials: number[] = [];
  sweeps = 0;
  hold = false;
  private release: Array<() => void> = [];
  outcome: (req: TrialRunRequest) => Partial<TrialRunOutcome> = () => ({});

  async run(req: TrialRunRequest): Promise<TrialRunOutcome> {
    this.requests.push(req);
    writeFileSync(path.join(req.scratchDir, 'TRIAL_NOTE.md'), `Run ${req.runId} on ${req.model}.\n`);
    if (this.hold) {
      await new Promise<void>((r) => this.release.push(r));
      return { ...this.base(req), status: 'failed', error: 'The container was removed.' };
    }
    return { ...this.base(req), ...this.outcome(req) };
  }

  private base(req: TrialRunRequest): TrialRunOutcome {
    const key = Object.keys(PRICES).find((k) => req.model.includes(k)) ?? 'opus';
    return {
      status: 'done',
      inputTokens: 10_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 11_000,
      costUsd: PRICES[key]!,
      durationMs: key === 'haiku' ? 10_000 : key === 'sonnet' ? 20_000 : 40_000,
      numTurns: 3,
      resultSubtype: 'success',
      outputText: `Routes live in src/routes.ts (${req.variant} on ${req.model}).`,
      denied: /push/.test(req.prompt) ? [{ tool: 'Bash', command: 'git push origin main', reason: 'Trial runs never push.' }] : [],
      error: null,
      containerName: `acc-dev-trial-${req.trialId}-${req.runId}`,
    };
  }

  async sweep(): Promise<string[]> {
    this.sweeps++;
    return [];
  }

  async removeForTrial(trialId: number): Promise<string[]> {
    this.removedTrials.push(trialId);
    for (const r of this.release.splice(0)) r();
    return [];
  }
}

export interface TrialsFixture {
  f: Fixture;
  g: GitFixture;
  ctx: AppContext;
  app: FastifyInstance;
  sdk: FakeSdk;
  clock: FakeClock;
  advisor: FakeAdvisor;
  grader: FakeGrader;
  executor: FakeExecutor;
  events: ServerEvent[];
  alphaId: number;
  alphaDir: string;
  scratchRoot: string;
  m: ReturnType<typeof messages>;
  reopen(): Promise<void>;
  close(): Promise<void>;
}

export async function trialsFixture(): Promise<TrialsFixture> {
  const f = makeFixture();
  const g = makeGitFixture(f.root);
  const alphaDir = path.join(f.workspace, 'alpha');
  g.initRepo(alphaDir, { 'CLAUDE.md': '# Alpha\nA tool that tracks climbing routes.\n', 'src/routes.ts': 'export const routes = ["slab", "crack"];\n', '.gitignore': 'node_modules/\n' });
  const scratchRoot = path.join(f.root, 'scratch');
  mkdirSync(scratchRoot, { recursive: true });
  const out = {
    f,
    g,
    sdk: fakeSdk(),
    clock: new FakeClock(new Date()),
    advisor: new FakeAdvisor(),
    grader: new FakeGrader(),
    executor: new FakeExecutor(),
    events: [] as ServerEvent[],
    alphaDir,
    scratchRoot,
  } as TrialsFixture;
  const open = async () => {
    out.ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      clock: out.clock,
      gitRunner: g.runner,
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: out.sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: 'main', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null, problem: 'no token in tests' }),
        worktreeRepair: async () => {},
      },
      review: { classifier: new FakeClassifier(), judge: new FakeJudge(), globalFiles: { claudeMd: path.join(f.root, 'none.md'), styleExamples: path.join(f.root, 'none2.md'), hostHome: null } },
      trials: { advisor: out.advisor, grader: out.grader, executor: out.executor, scratchRoot },
    });
    out.app = await buildApp(out.ctx);
    out.ctx.bus.subscribe((e) => out.events.push(e));
    out.m = messages(out.ctx);
  };
  await open();
  await addProjects(out.ctx, ['alpha']);
  out.alphaId = out.ctx.store.getByRelPath('alpha')!.id;
  out.reopen = async () => {
    await out.app.close();
    await out.ctx.close();
    await open();
  };
  out.close = async () => {
    await out.app.close();
    await out.ctx.close();
    f.cleanup();
  };
  return out;
}

let seq = 0;

/**
 * Stores one helper call the way the session manager does: the Agent tool
 * call, a running usage row, then the result and a completed row. Returns the
 * usage record's ID.
 */
export async function helperCall(
  t: TrialsFixture,
  o: { agentType?: string; model?: string; prompt?: string; description?: string; result?: string; conversationId?: number; after?: (cid: number) => void; refresh?: boolean } = {},
): Promise<number> {
  const cid = o.conversationId ?? t.ctx.sessions.create({ projectId: t.alphaId, taskId: null }).id;
  const tid = `toolu_m14_${++seq}`;
  const base = { conversationId: cid, projectId: t.alphaId, taskId: null, toolUseId: tid, agentType: o.agentType ?? 'Explore', model: o.model ?? 'claude-opus-5-5', description: o.description ?? 'Find the routes' };
  if (o.conversationId === undefined) t.m.dave(cid, 'Where are the routes defined?');
  t.m.toolUse(cid, tid, 'Agent', { subagent_type: base.agentType, description: base.description, prompt: o.prompt ?? 'Find where the climbing routes are defined and list the files.' });
  const running = t.ctx.sessions.store.upsertHelperUsage({ ...base, status: 'running' });
  t.ctx.bus.publish('usage.helper', { usage: running });
  await t.ctx.trials.usage.settled();
  t.m.toolResult(cid, tid, o.result ?? 'The routes are defined in src/routes.ts.');
  if (o.after) o.after(cid);
  else t.m.agent(cid, 'The routes are in src/routes.ts, so I will edit that file.');
  const done = t.ctx.sessions.store.upsertHelperUsage({ ...base, status: 'completed', inputTokens: 20_000, outputTokens: 2_000, totalTokens: 22_000, durationMs: 30_000 });
  t.ctx.bus.publish('usage.helper', { usage: done });
  await t.ctx.trials.usage.settled();
  // The session manager's idle event decides outcomes after a whole turn. A test that adds more calls to the turn passes refresh: false.
  if (o.refresh !== false) t.ctx.trials.usage.refreshOutcomes(cid);
  return done.id;
}
