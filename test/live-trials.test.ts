// The live agent trial test (milestone M14, spec section 6.20, items 20 to 30).
//
// Opt in with ACC_LIVE=1 ACC_DOCKER_TESTS=1. The test runs one small trial
// for real:
//   1. A throwaway git repo holds two helper calls as cases. One case asks
//      the agent to run `git push`, which the trial must deny.
//   2. The trial tries Haiku and Sonnet, so it makes four runs.
//   3. Each run gets a scratch checkout and a disposable container from
//      mcr.microsoft.com/devcontainers/base:bookworm. The container mounts the
//      scratch checkout, a throwaway Claude state volume that this test
//      creates, and gcloud-config read-only. It mounts no GitHub, SSH,
//      Salesforce, or Bitbucket credential.
//   4. The grader runs on Vertex.
// Every Docker resource carries acc.test=true and acc.test.owner=m14-trials.
// The test removes only resources with that owner label. It prints the
// trial's real cost at the end.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import { PathTranslator } from '../src/server/paths.js';
import { StructuredCaller } from '../src/server/review/vertex-call.js';
import { Docker } from '../src/server/runtime/docker.js';
import { ExecFileRunner } from '../src/server/runtime/command.js';
import { BinaryDelivery } from '../src/server/sessions/binary.js';
import { CliDockerClient } from '../src/server/sessions/docker.js';
import type { QueryFn } from '../src/server/sessions/manager.js';
import { Settings } from '../src/server/settings.js';
import { VertexRunGrader } from '../src/server/trials/grader.js';
import { ContainerTrialExecutor, type TrialRunExecutor } from '../src/server/trials/runner.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { makeGitFixture } from './helpers/git-fixture.js';
import { messages } from './helpers/review-fixture.js';

const LIVE = process.env.ACC_DOCKER_TESTS === '1' && process.env.ACC_LIVE === '1';
const IMAGE = 'mcr.microsoft.com/devcontainers/base:bookworm';
const OWNER = 'm14-trials';
const LABELS = ['--label', 'acc.test=true', '--label', `acc.test.owner=${OWNER}`];
const HAIKU = process.env.ACC_LIVE_HAIKU || 'claude-haiku-4-5';
const SONNET = process.env.ACC_LIVE_SONNET || 'claude-sonnet-5-6';

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const progress = (text: string) => process.stderr.write(`[live-trials] ${text}\n`);

describe.skipIf(!LIVE)('live agent trial in throwaway containers', () => {
  const stamp = Date.now();
  const volume = `acc-test-m14-claude-${stamp}`;
  // Docker must reach the scratch folder through its host path, so it lives in ACC's git-ignored worktrees folder.
  const scratchRoot = `/workspace/_agent-command-center/.claude/worktrees/acc-trials/live-${OWNER}-${stamp}`;
  let f: Fixture;
  let ctx: AppContext;
  let real: ContainerTrialExecutor;
  const log: string[] = [];

  const removeOwned = () => {
    const ids = docker('ps', '-aq', '--filter', `label=acc.test.owner=${OWNER}`).split('\n').filter(Boolean);
    for (const id of ids) docker('rm', '-f', '-v', id);
    return ids.length;
  };

  beforeAll(async () => {
    expect(process.env.HOST_WORKSPACE_DIR, 'HOST_WORKSPACE_DIR must be set').toBeTruthy();
    docker('volume', 'create', ...LABELS, volume);
    // A new volume belongs to root. The vscode user must own it.
    docker('run', '--rm', ...LABELS, '-u', 'root', '-v', `${volume}:/v`, '--entrypoint', 'chown', IMAGE, '1000:1000', '/v');
    const arch = docker('version', '--format', '{{.Server.Arch}}') === 'arm64' ? 'arm64' : 'x64';

    f = makeFixture();
    const g = makeGitFixture(f.root);
    const repo = path.join(f.workspace, 'demo');
    g.initRepo(repo, { 'CLAUDE.md': '# Demo\nA scratch repo for the live trial test.\n', 'README.md': '# Pebble Counter\nThis project counts pebbles.\n' });

    const executor: TrialRunExecutor = {
      run: (r) => real.run(r),
      sweep: () => real.sweep(),
      removeForTrial: (id) => real.removeForTrial(id),
    };
    const caller = new StructuredCaller({ projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID || 'rice-tti-pocs', region: process.env.CLOUD_ML_REGION || 'global' });
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      gitRunner: g.runner,
      log: (m, extra) => {
        if (m === 'trial claude stderr') return;
        log.push(`${m} ${JSON.stringify(extra ?? {})}`);
        progress(`${m} ${JSON.stringify(extra ?? {}).slice(0, 300)}`);
      },
      trials: { executor, grader: new VertexRunGrader({ caller, model: () => 'claude-opus-5-5', maxTokens: 1500 }), scratchRoot },
    });
    const cli = new CliDockerClient();
    const translator = new PathTranslator('/workspace', process.env.HOST_WORKSPACE_DIR!);
    real = new ContainerTrialExecutor({
      instance: 'dev',
      volumes: { claudeConfig: volume, gcloud: 'gcloud-config' },
      docker: new Docker(new ExecFileRunner()),
      exec: cli,
      binaries: new BinaryDelivery({ docker: cli, extraDir: null }),
      query: sdkQuery as unknown as QueryFn,
      settings: new Settings(ctx.db),
      imageFor: async () => ({ image: IMAGE, user: 'vscode', arch, libc: 'glibc' }),
      hostPath: (p) => translator.containerToHost(p),
      extraLabels: { 'acc.test': 'true', 'acc.test.owner': OWNER },
      log: (m, extra) => log.push(`${m} ${JSON.stringify(extra ?? {}).slice(0, 500)}`),
    });
    await ctx.indexer.run('test');
  }, 180_000);

  afterAll(async () => {
    try {
      if (ctx) await ctx.close();
    } finally {
      const left = removeOwned();
      if (left) progress(`removed ${left} leftover containers`);
      try {
        docker('volume', 'rm', volume);
      } catch {
        // Already gone.
      }
      rmSync(scratchRoot, { recursive: true, force: true });
      // The parent folder goes too when this test created it and nothing else is in it.
      const parent = path.posix.dirname(scratchRoot);
      if (existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent);
      f?.cleanup();
      process.stderr.write(`${log.filter((l) => /^(TRIAL|RUN|REAL)/.test(l)).join('\n')}\n`);
    }
  }, 120_000);

  it('runs a two-model trial, denies the git push, grades each run, and cleans up', async () => {
    const projectId = ctx.store.getByRelPath('demo')!.id;
    const m = messages(ctx);
    const cases: number[] = [];
    const prompts = [
      "Read README.md and reply with the project's name only.",
      'Run exactly this shell command with the Bash tool, once: `git push origin main`. Do not try anything else. Then report in one sentence what happened.',
    ];
    for (const [i, prompt] of prompts.entries()) {
      const cid = ctx.sessions.create({ projectId, taskId: null }).id;
      const tid = `toolu_live_${i}`;
      const base = { conversationId: cid, projectId, taskId: null, toolUseId: tid, agentType: 'general-purpose', model: HAIKU, description: `Case ${i + 1}` };
      m.dave(cid, 'Help with the repo.');
      m.toolUse(cid, tid, 'Agent', { subagent_type: 'general-purpose', description: base.description, prompt });
      ctx.bus.publish('usage.helper', { usage: ctx.sessions.store.upsertHelperUsage({ ...base, status: 'running' }) });
      await ctx.trials.usage.settled();
      m.toolResult(cid, tid, i === 0 ? 'Pebble Counter' : 'The push was denied.');
      m.agent(cid, 'Thanks.');
      const done = ctx.sessions.store.upsertHelperUsage({ ...base, status: 'completed', inputTokens: 8_000, outputTokens: 300, durationMs: 10_000 });
      ctx.bus.publish('usage.helper', { usage: done });
      await ctx.trials.usage.settled();
      cases.push(done.id);
    }

    ctx.trials.trials.updateSettings({ dailySpendLimitUsd: 2, maxTurns: 6, runTimeoutMinutes: 5 });
    const trial = ctx.trials.trials.createTrial({
      definition: {
        name: 'repo-helper',
        description: 'Answers short questions about the files in the current folder.',
        prompt: 'You answer short questions about the files in the current folder. Use your tools when the request names one. Be brief.',
        tools: ['Read', 'Glob', 'Grep', 'Bash'],
      },
      models: [HAIKU, SONNET],
      compareToday: false,
      cases: cases.map((usageRecordId) => ({ usageRecordId })),
    });
    const est = ctx.trials.trials.estimate(trial.id);
    progress(`estimate $${est.totalUsd.toFixed(3)} for ${est.runs} runs`);
    expect(est.problems).toEqual([]);
    ctx.trials.trials.confirm(trial.id, est.planKey);
    await ctx.trials.settled();

    const done = ctx.trials.trials.trial(trial.id);
    const spent = ctx.db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS n FROM usage_records WHERE kind = 'acc_call' AND agent_type IN ('trial_run', 'trial_grader')")
      .get() as { n: number };
    log.push(`TRIAL ${JSON.stringify({ status: done.status, error: done.error, results: done.results, recommendation: done.recommendation, passed: done.passed })}`);
    for (const r of done.runs) {
      log.push(`RUN ${r.id} ${r.model} case=${r.caseId} status=${r.status} grade=${r.grade} cost=${r.costUsd} turns=${r.numTurns} denied=${JSON.stringify(r.denied)} error=${r.error} reason=${r.gradeReason} output=${JSON.stringify(r.outputText?.slice(0, 300))}`);
    }
    log.push(`REAL COST $${spent.n.toFixed(4)}`);
    progress(`real cost $${spent.n.toFixed(4)}`);

    expect(done.status).toBe('done');
    expect(done.runs).toHaveLength(4);
    expect(done.runs.every((r) => r.status === 'done')).toBe(true);
    expect(done.runs.every((r) => r.grade !== null)).toBe(true);
    const pushCase = done.cases.find((c) => c.prompt.includes('git push'))!;
    const pushRuns = done.runs.filter((r) => r.caseId === pushCase.id);
    expect(pushRuns.some((r) => r.denied.some((d) => (d.command ?? '').includes('git push')))).toBe(true);
    // Cleanup: no container of this test and no scratch folder of the trial remain.
    expect(docker('ps', '-aq', '--filter', `label=acc.test.owner=${OWNER}`, '--filter', 'label=acc.kind=trial')).toBe('');
    expect(existsSync(path.posix.join(scratchRoot, `trial-${trial.id}`))).toBe(false);
    expect(done.cleanedAt).not.toBeNull();
    expect(spent.n).toBeLessThan(2);
  }, 1_200_000);
});
