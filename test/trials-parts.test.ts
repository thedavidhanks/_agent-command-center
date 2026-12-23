// The pure parts of agent trials (milestone M14, spec section 6.20): the
// advisor's and the grader's checks, the results table and recommendation,
// the trial's command guard, the trial container's plan, and the Docker
// executor with a fake SDK and a fake Docker CLI. Nothing here reaches
// Vertex or Docker.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TrialRun } from '../src/shared/trials.js';
import { openDatabase, type Db } from '../src/server/db/index.js';
import { Docker } from '../src/server/runtime/docker.js';
import type { CommandResult, CommandRunner } from '../src/server/runtime/command.js';
import { Settings } from '../src/server/settings.js';
import { parseAdvisorSuggestions, type AdvisorInput } from '../src/server/trials/advisor.js';
import { assertTrialIsolation, FORBIDDEN_ENV, FORBIDDEN_TARGETS, planTrialContainer } from '../src/server/trials/container.js';
import { estimateTrial } from '../src/server/trials/estimate.js';
import { parseGrade } from '../src/server/trials/grader.js';
import { commandPathCheck, insideScratch, shellWords, trialCommandCheck, trialShellCheck, trialToolCheck } from '../src/server/trials/guard.js';
import { recommend, resultsTable, trialPassed } from '../src/server/trials/results.js';
import { ContainerTrialExecutor, trialEnv, type TrialRunRequest } from '../src/server/trials/runner.js';
import { accAgentFile } from '../src/server/creation/selection.js';
import { fakeSdk, msg } from './helpers/fake-sdk.js';

const MODELS = { haiku: 'claude-haiku-4-5', sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-5' };

function input(): AdvisorInput {
  return {
    groups: [{ agentType: 'Explore', model: MODELS.opus, count: 3, medianCostUsd: 0.1, medianDurationMs: 30_000, medianTokens: 22_000, outcomes: { used: 3, rerun: 0, corrected: 0, unknown: 0 }, reproducible: 3 }],
    samples: [1, 2, 3].map((id) => ({ id, projectName: 'alpha', agentType: 'Explore', model: MODELS.opus, description: 'Find routes', prompt: 'Find routes.', outcome: 'used', costUsd: 0.1, durationMs: 30_000 })),
    existingAgents: [],
    earlierSuggestions: [],
    models: MODELS,
  };
}

describe('the advisor check', () => {
  const good = { kind: 'new_agent', name: 'Route-Finder', description: 'Finds routes.', prompt: 'Find routes.', tools: ['Read', 'Grep'], model: 'haiku', rationale: 'Often asked.', example_usage_ids: [1, 2, 99] };

  it('keeps a valid suggestion, maps the model alias, and drops unknown record IDs', () => {
    const { suggestions } = parseAdvisorSuggestions({ suggestions: [good] }, input());
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ name: 'route-finder', model: MODELS.haiku, exampleUsageIds: [1, 2] });
  });

  it('drops suggestions that break a rule, with a reason each', () => {
    const { suggestions, dropped } = parseAdvisorSuggestions(
      {
        suggestions: [
          { ...good, kind: 'other' },
          { ...good, name: 'bad name!' },
          { ...good, model: 'gpt' },
          { ...good, example_usage_ids: [1, 77] },
          { ...good, tools: ['rm -rf /'] },
          { ...good, prompt: '' },
          { ...good, kind: 'model_change', target_agent_type: 'Plan' },
        ],
      },
      input(),
    );
    expect(suggestions).toHaveLength(0);
    expect(dropped).toHaveLength(7);
  });

  it('keeps the spelling of an agent type in a model change', () => {
    const { suggestions } = parseAdvisorSuggestions({ suggestions: [{ ...good, kind: 'model_change', target_agent_type: 'Explore', model: 'sonnet' }] }, input());
    expect(suggestions[0]).toMatchObject({ kind: 'model_change', name: 'Explore', targetAgentType: 'Explore', model: MODELS.sonnet });
  });

  it('refuses output without a suggestions list', () => {
    expect(() => parseAdvisorSuggestions({}, input())).toThrow(/no suggestions list/);
  });
});

describe('the grader check', () => {
  it('accepts pass, partial, and fail only', () => {
    expect(parseGrade({ grade: 'partial', reason: ' Close. ' })).toEqual({ grade: 'partial', reason: 'Close.' });
    expect(parseGrade({ grade: 'pass' }).reason).toMatch(/no reason/);
    expect(() => parseGrade({ grade: 'great' })).toThrow();
  });
});

function run(model: string, grade: TrialRun['grade'], cost: number, ms: number, variant: 'agent' | 'today' = 'agent'): TrialRun {
  return {
    id: Math.floor(Math.random() * 1e6),
    caseId: 1,
    variant,
    model,
    status: 'done',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 1100,
    costUsd: cost,
    durationMs: ms,
    numTurns: 2,
    resultSubtype: 'success',
    outputText: 'ok',
    changedFiles: [],
    denied: [],
    grade,
    gradeReason: 'r',
    gradeCostUsd: 0.01,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

describe('the results table and the recommendation', () => {
  const order = [
    { variant: 'agent' as const, model: MODELS.haiku },
    { variant: 'agent' as const, model: MODELS.sonnet },
    { variant: 'agent' as const, model: MODELS.opus },
    { variant: 'today' as const, model: MODELS.opus },
  ];

  it('recommends the cheapest model that matches the best pass rate', () => {
    const rows = resultsTable(
      [run(MODELS.haiku, 'fail', 0.01, 1000), run(MODELS.sonnet, 'pass', 0.03, 2000), run(MODELS.opus, 'pass', 0.08, 3000), run(MODELS.opus, 'pass', 0.08, 3000, 'today')],
      order,
      MODELS,
    );
    expect(rows.map((r) => r.label)).toEqual(['Haiku', 'Sonnet', 'Opus', "Opus (today's way)"]);
    const rec = recommend(rows);
    expect(rec.model).toBe(MODELS.sonnet);
    expect(trialPassed(rows, rec, 0.6).passed).toBe(true);
  });

  it('breaks a cost tie with the faster model', () => {
    const rows = resultsTable([run(MODELS.haiku, 'pass', 0.03, 5000), run(MODELS.sonnet, 'pass', 0.03, 2000), run(MODELS.opus, 'pass', 0.08, 1000)], order.slice(0, 3), MODELS);
    expect(recommend(rows).model).toBe(MODELS.sonnet);
  });

  it('writes the reason as full sentences', () => {
    const two = resultsTable(
      [run(MODELS.haiku, 'fail', 0.01, 1000), run(MODELS.sonnet, 'pass', 0.03, 2000), run(MODELS.opus, 'pass', 0.08, 3000)],
      order.slice(0, 3),
      MODELS,
    );
    expect(recommend(two).reason).toEqual(['The best pass rate was 100%.', 'Two models reached it: Sonnet and Opus.', 'Sonnet had the lowest median cost at $0.0300.']);
    const tie = resultsTable([run(MODELS.haiku, 'pass', 0.03, 5000), run(MODELS.sonnet, 'pass', 0.03, 2000), run(MODELS.opus, 'pass', 0.03, 1000)], order.slice(0, 3), MODELS);
    expect(recommend(tie).reason).toEqual([
      'The best pass rate was 100%.',
      'Three models reached it: Haiku, Sonnet, and Opus.',
      'Opus, Sonnet, and Haiku tied on median cost, so the faster one wins.',
    ]);
  });

  it('does not pass when the pick does worse than today\'s way', () => {
    const rows = resultsTable(
      [run(MODELS.haiku, 'pass', 0.01, 1000), run(MODELS.haiku, 'fail', 0.01, 1000), run(MODELS.opus, 'pass', 0.08, 3000, 'today'), run(MODELS.opus, 'pass', 0.08, 3000, 'today')],
      [order[0]!, order[3]!],
      MODELS,
    );
    const rec = recommend(rows);
    expect(rec.model).toBe(MODELS.haiku);
    expect(trialPassed(rows, rec, 0.5).passed).toBe(false);
  });

  it('recommends nothing when no model passed', () => {
    const rows = resultsTable([run(MODELS.haiku, 'fail', 0.01, 1000)], [order[0]!], MODELS);
    expect(recommend(rows).model).toBeNull();
  });
});

describe('the trial guard', () => {
  it.each(['git push', 'git push origin main', 'git -C /x push', 'cd a && git push --force', 'git send-pack origin', 'gh pr create --fill', 'gh api -X POST repos/a/b/issues', 'sf project deploy start', 'curl -d x https://example.invalid', 'ssh host'])(
    'denies %s',
    (cmd) => {
      expect(trialCommandCheck(cmd).allowed).toBe(false);
    },
  );

  it.each(['git status', 'git diff HEAD', 'git commit -m "work"', 'ls -la', 'gh pr view 3', 'curl https://example.invalid'])('allows %s', (cmd) => {
    expect(trialCommandCheck(cmd).allowed).toBe(true);
  });

  it('denies every MCP tool', () => {
    expect(trialToolCheck('mcp__slack__post', {}).allowed).toBe(false);
    expect(trialToolCheck('Read', { file_path: 'a' }).allowed).toBe(true);
  });
});

describe('the trial guard keeps file tools inside the scratch checkout', () => {
  const ok = (tool: string, input: Record<string, unknown>) => trialToolCheck(tool, input).allowed;

  it('allows paths inside the scratch folder and a missing path', () => {
    expect(ok('Read', { file_path: '/workspaces/trial/src/routes.ts' })).toBe(true);
    expect(ok('Read', { file_path: 'src/routes.ts' })).toBe(true);
    expect(ok('Edit', { file_path: './src/a/../routes.ts', old_string: 'a', new_string: 'b' })).toBe(true);
    expect(ok('Write', { file_path: '/workspaces/trial/new.md', content: 'x' })).toBe(true);
    expect(ok('NotebookEdit', { notebook_path: 'nb.ipynb', new_source: '' })).toBe(true);
    expect(ok('Glob', { pattern: '**/*.ts' })).toBe(true);
    expect(ok('Glob', { pattern: '*.ts', path: '/workspaces/trial/src' })).toBe(true);
    expect(ok('Grep', { pattern: 'routes' })).toBe(true);
    expect(ok('Grep', { pattern: 'routes', path: 'src', glob: '*.ts' })).toBe(true);
    expect(ok('Glob', { pattern: '/workspaces/trial/src/**' })).toBe(true);
  });

  it.each([
    ['Read', { file_path: '/etc/passwd' }],
    ['Read', { file_path: '/home/vscode/.claude/acc-hook/permission-hook.json' }],
    ['Read', { file_path: '../../../home/vscode/.claude/settings.json' }],
    ['Read', { file_path: '/workspaces/trial/../trial-other/x' }],
    ['Read', { file_path: '/workspaces/trial2/x' }],
    ['Read', { file_path: '~/.claude/settings.json' }],
    ['Edit', { file_path: '/home/vscode/.claude/settings.json', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: '/tmp/x', content: 'x' }],
    ['MultiEdit', { file_path: '../x', edits: [] }],
    ['NotebookEdit', { notebook_path: '/home/vscode/nb.ipynb' }],
    ['Glob', { pattern: '*', path: '/home/vscode/.claude' }],
    ['Glob', { pattern: '/home/vscode/.claude/**/*.json' }],
    ['Glob', { pattern: '../**/*.jsonl' }],
    ['Grep', { pattern: 'secret', path: '/home/vscode/.claude/projects' }],
    ['Grep', { pattern: 'secret', path: '..' }],
    ['Grep', { pattern: 'secret', glob: '../**' }],
    ['Read', { file_path: 42 }],
  ])('denies %s with %j', (tool, input) => {
    expect(trialToolCheck(tool, input).allowed).toBe(false);
  });

  it('denies tools that are not on the trial allow list', () => {
    expect(ok('WebFetch', { url: 'https://example.invalid' })).toBe(false);
    expect(ok('AskUserQuestion', {})).toBe(false);
    expect(ok('SomeNewTool', {})).toBe(false);
    expect(ok('TodoWrite', { todos: [] })).toBe(true);
    expect(ok('ToolSearch', { query: 'select:Glob' })).toBe(true);
  });

  it('denies shell commands that name a path outside the scratch folder', () => {
    for (const cmd of [
      'cat /home/vscode/.claude/acc-hook/permission-hook.json',
      'git diff --no-index a b',
      'git -C /home/vscode/.claude log',
      'git --git-dir=/home/vscode/.claude/.git log',
      'git show HEAD:../../x',
      'ls ~/.claude',
      'cat $HOME/.claude/settings.json',
      'cat ${CLAUDE_CONFIG_DIR}/settings.json',
      'git log -- ../../etc',
    ]) {
      expect(commandPathCheck(cmd).allowed, cmd).toBe(false);
      expect(trialToolCheck('Bash', { command: cmd }).allowed, cmd).toBe(false);
    }
    for (const cmd of ['git status', 'git diff HEAD -- src/routes.ts', 'git log --format=%H -n 3']) {
      expect(trialToolCheck('Bash', { command: cmd }).allowed, cmd).toBe(true);
    }
    // Chains and redirects are shell syntax, so even harmless ones are denied now.
    for (const cmd of ['cd /workspaces/trial && git status', 'git commit -m "Fix routes" > /dev/null']) {
      expect(trialToolCheck('Bash', { command: cmd }).allowed, cmd).toBe(false);
    }
  });

  it('denies shell expansion and control syntax as a class', () => {
    const bash = (command: string) => trialToolCheck('Bash', { command }).allowed;
    // The verifier's reproduction: an unset variable would expand to nothing and leave an absolute path.
    expect(bash('git commit --allow-empty -F $XYZZY/home/vscode/.config/gcloud/application_default_credentials.json')).toBe(false);
    expect(bash('git commit --allow-empty -m x $XYZZY/home/vscode/.config/gcloud/application_default_credentials.json')).toBe(false);
    expect(bash('git add ${NOPE}/home/vscode/.claude/settings.json')).toBe(false);
    expect(bash('git add $PWD/..')).toBe(false);
    expect(bash('git log `echo /etc`')).toBe(false);
    expect(bash('git status; cat /etc/passwd')).toBe(false);
    expect(bash('git status | head')).toBe(false);
    expect(bash('git status & sleep 1')).toBe(false);
    expect(bash('git show HEAD < /etc/passwd')).toBe(false);
    expect(bash('git log --oneline > out.txt')).toBe(false);
    expect(bash('git add src/{a,b}.ts')).toBe(false);
    expect(bash('git add $(cat list)')).toBe(false);
    expect(bash('git status\ncat /etc/passwd')).toBe(false);
    expect(bash('git status\rcat x')).toBe(false);
    expect(bash('git add src\\a.ts')).toBe(false);
    expect(bash('git add ~/x')).toBe(false);
    expect(bash('git add ~')).toBe(false);
    // A "~" after a slash is never a revision suffix, so it is denied too.
    expect(bash('git diff HEAD -- src/~x')).toBe(false);
    expect(bash('git add "src/a.ts')).toBe(false);
    expect(bash('git add src/*.ts')).toBe(false);
  });

  it('allows only git commands and options from the list', () => {
    const bash = (command: string) => trialToolCheck('Bash', { command }).allowed;
    for (const cmd of [
      'git status',
      'git status --short',
      'git diff HEAD~1',
      'git diff HEAD~1..HEAD --stat',
      'git diff --cached',
      'git add src/a.ts',
      'git add -A',
      'git commit -m "Fix the parser"',
      "git commit -am 'Fix the parser'",
      'git log --oneline -5',
      'git log -n 3 --format="%h %s"',
      'git show HEAD:src/routes.ts',
      'git show HEAD~2 --stat',
      'git --no-pager log --oneline -3',
    ]) {
      expect(bash(cmd), cmd).toBe(true);
    }
    for (const cmd of [
      // A commit message file is not needed, because -m covers it, so -F is denied even inside the checkout.
      'git commit -F notes/message.txt',
      'git commit --file=notes/message.txt',
      'git commit -t template.txt',
      'git commit --template=template.txt',
      'git commit -C HEAD',
      'git add --pathspec-from-file=list.txt',
      'git commit --pathspec-from-file=list.txt -m x',
      'git log --output=x',
      'git diff --output=x',
      'git diff -O order.txt',
      'git diff -Oorder.txt',
      'git diff --no-index a b',
      'git diff --ext-diff',
      'git -c core.pager=cat log',
      'git -C /home/vscode/.claude log',
      'git push origin main',
      'git config user.name x',
      'git checkout main',
      'cat README.md',
      'ls',
      'git log --author=~x',
      'git add ../outside.txt',
      'git add /home/vscode/.claude/settings.json',
      'git show HEAD:../../etc/passwd',
      'git status -- /etc',
      'git commit -m',
    ]) {
      expect(bash(cmd), cmd).toBe(false);
    }
  });

  it('splits words with quotes', () => {
    expect(shellWords('git commit -m "Fix the parser" -q')).toEqual(['git', 'commit', '-m', 'Fix the parser', '-q']);
    expect(shellWords("git log --format='%h %s'")).toEqual(['git', 'log', '--format=%h %s']);
    expect(shellWords('git commit -m "open')).toBeNull();
    expect(trialShellCheck('git commit -m ""').allowed).toBe(true);
  });

  it('follows symlinks in the local scratch folder', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
    try {
      const scratch = path.join(dir, 'run-1');
      const outside = path.join(dir, 'outside');
      mkdirSync(path.join(scratch, 'src'), { recursive: true });
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'secret.json'), '{}');
      symlinkSync(outside, path.join(scratch, 'escape'));
      symlinkSync(path.join(scratch, 'src'), path.join(scratch, 'inner'));
      const scope = { root: '/workspaces/trial', localDir: scratch };
      expect(insideScratch('escape/secret.json', scope)).toBe(false);
      expect(insideScratch('/workspaces/trial/escape', scope)).toBe(false);
      expect(insideScratch('inner/new-file.ts', scope)).toBe(true);
      expect(insideScratch('src/not-yet/created.ts', scope)).toBe(true);
      expect(trialToolCheck('Grep', { pattern: 'x', path: 'escape' }, scope).allowed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the trial container plan (spec section 6.20, item 23a)', () => {
  const plan = planTrialContainer({
    instance: 'dev',
    trialId: 4,
    runId: 9,
    projectId: 2,
    image: 'acc-dev-alpha:latest',
    user: 'vscode',
    hostScratchDir: 'C:\\Users\\someone\\workspace\\_agent-command-center\\.claude\\worktrees\\acc-trials\\dev\\trial-4\\run-9',
    volumes: { gcloud: 'gcloud-config' },
  });

  it('mounts only the scratch checkout, a tmpfs for Claude state, and gcloud-config read-only', () => {
    expect(plan.mounts.map((m) => [m.type, (m.source ?? '').split('\\').pop(), m.target, m.readonly])).toEqual([
      ['bind', 'run-9', '/workspaces/trial', false],
      ['tmpfs', '', '/home/vscode/.claude', false],
      ['volume', 'gcloud-config', '/home/vscode/.config/gcloud', true],
    ]);
    expect(plan.runArgs.join(' ')).not.toContain('claude-code-config');
    expect(plan.runArgs).toContain('type=tmpfs,target=/home/vscode/.claude,tmpfs-size=536870912,tmpfs-mode=1777');
    const mountArgs = plan.runArgs.filter((_, i) => plan.runArgs[i - 1] === '--mount');
    expect(mountArgs).toHaveLength(3);
    for (const bad of ['gh-config', 'sf-config', 'bitbucket-config', '.ssh', '.git-credentials', 'docker.sock']) {
      expect(plan.runArgs.join(' ')).not.toContain(bad);
    }
    for (const m of plan.mounts) expect(FORBIDDEN_TARGETS.some((t) => m.target.includes(t))).toBe(false);
    expect(plan.labels['acc.kind']).toBe('trial');
    expect(plan.runArgs).toContain('no-new-privileges');
  });

  it('builds an environment with no credential, even when ACC itself has a GitHub token', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
    const db = openDatabase(path.join(dir, 'acc.db'));
    const saved = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'ghp_fake_for_test';
    try {
      const env = trialEnv(new Settings(db), null, MODELS.haiku);
      for (const k of Object.keys(env)) expect(FORBIDDEN_ENV.test(k)).toBe(false);
      expect(Object.values(env).join(' ')).not.toContain('ghp_fake_for_test');
      expect(env.ACC_MANAGED).toBe('1');
      expect(() => assertTrialIsolation(plan, env)).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a plan with an extra mount or a token variable', () => {
    expect(() => assertTrialIsolation({ ...plan, mounts: [...plan.mounts, { type: 'volume', source: 'gh-config', target: '/home/vscode/.config/gh', readonly: true, purpose: 'x' }] }, {})).toThrow();
    expect(() => assertTrialIsolation(plan, { GH_TOKEN: 'x' })).toThrow(/GH_TOKEN/);
    expect(() => assertTrialIsolation({ ...plan, mounts: [plan.mounts[0]!, plan.mounts[1]!, { ...plan.mounts[2]!, target: '/home/vscode/.ssh' }] }, {})).toThrow(/\.ssh/);
    // The shared claude-code-config volume in place of the tmpfs is refused.
    const shared = { type: 'volume' as const, source: 'claude-code-config', target: '/home/vscode/.claude', readonly: false, purpose: 'x' };
    expect(() => assertTrialIsolation({ ...plan, mounts: [plan.mounts[0]!, shared, plan.mounts[2]!] }, {})).toThrow(/tmpfs/);
    expect(() => assertTrialIsolation({ ...plan, mounts: [plan.mounts[0]!, plan.mounts[1]!, { ...plan.mounts[2]!, readonly: false } as never] }, {})).toThrow(/read-only/);
  });
});

describe('the cost estimate', () => {
  it('flags an estimate above the remaining daily limit and changes its plan key with the cases', () => {
    const base = {
      trialId: 1,
      definition: { name: 'a' },
      cases: [{ id: 1, commitSha: 'abc1234', prompt: 'Find routes.', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, originalOutputChars: 100 }],
      variants: [{ variant: 'agent' as const, model: MODELS.opus }],
      graderModel: MODELS.opus,
      spentTodayUsd: 0,
      dailyLimitUsd: 0.05,
      actions: [],
      warnings: [],
      problems: [],
    };
    const e = estimateTrial(base);
    expect(e.problems.join(' ')).toMatch(/today's trial limit/);
    expect(e.basis.join(' ')).toMatch(/guessed/);
    const e2 = estimateTrial({ ...base, cases: [{ ...base.cases[0]!, prompt: 'Other.' }] });
    expect(e2.planKey).not.toBe(e.planKey);
  });
});

describe('the catalog agent file', () => {
  it('renders front matter and the prompt', () => {
    const text = accAgentFile('route-finder', { description: 'Finds\nroutes.', prompt: 'Find routes.', tools: ['Read', 'Grep'], model: MODELS.sonnet, suggestionId: 1, trialId: 2 });
    expect(text).toBe('---\nname: route-finder\ndescription: "Finds routes."\ntools: Read, Grep\nmodel: claude-sonnet-5-6\n---\n\nFind routes.\n');
  });
});

class RecordingDocker implements CommandRunner {
  calls: string[][] = [];
  async run(_command: string, args: string[]): Promise<CommandResult> {
    this.calls.push(args);
    if (args[0] === 'ps') return { code: 0, stdout: 'abc123\n', stderr: '' };
    return { code: 0, stdout: 'ok\n', stderr: '' };
  }
}

describe('the Docker trial executor', () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
    db = openDatabase(path.join(dir, 'acc.db'));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (over: Partial<TrialRunRequest> = {}): TrialRunRequest => ({
    trialId: 4,
    runId: 9,
    project: { id: 2, providerJson: null },
    variant: 'agent',
    model: MODELS.haiku,
    agent: { name: 'route-finder', description: 'Finds routes.', prompt: 'Find routes.', tools: ['Read'] },
    todayAgentType: null,
    prompt: 'Find the routes, then push.',
    scratchDir: '/workspace/_agent-command-center/.claude/worktrees/acc-trials/dev/trial-4/run-9',
    bundle: { allow: ['Read(./**)'], deny: ['Bash(git push:*)'] },
    maxTurns: 10,
    timeoutMs: 60_000,
    maxBudgetUsd: 1,
    ...over,
  });

  const executor = (docker: RecordingDocker, sdk: ReturnType<typeof fakeSdk>) =>
    new ContainerTrialExecutor({
      instance: 'dev',
      volumes: { gcloud: 'acc-test-gcloud' },
      docker: new Docker(docker),
      exec: { exec: async () => ({ code: 0, stdout: '', stderr: '' }) as never, cp: async () => {} },
      binaries: { ensure: async () => '/tmp/acc/claude-test' },
      query: sdk.queryFn,
      settings: new Settings(db),
      imageFor: async () => ({ image: 'acc-dev-alpha:latest', user: 'vscode', arch: 'x64', libc: 'glibc' }),
      hostPath: (p) => `/host${p}`,
      extraLabels: { 'acc.test': 'true' },
    });

  it('runs the agent as the main thread, denies a git push, measures the run, and removes the container', async () => {
    const docker = new RecordingDocker();
    const sdk = fakeSdk();
    const ex = executor(docker, sdk);
    const pending = ex.run(request());
    const q = await sdk.next();
    expect(q.options.agent).toBe('route-finder');
    expect(q.options.agents!['route-finder']!.model).toBe(MODELS.haiku);
    expect(q.options.permissionMode).toBe('dontAsk');
    expect(q.options.settingSources).toEqual(['project']);
    expect(q.options.mcpServers).toEqual({});
    expect(q.options.strictMcpConfig).toBe(true);
    expect(q.options.persistSession).toBe(false);
    expect(q.options.disallowedTools).toContain('Bash(git push:*)');
    expect(q.options.env!.GH_TOKEN).toBeUndefined();
    const decision = (await q.preToolUse('git push origin main')) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(decision.hookSpecificOutput?.permissionDecision).toBe('deny');
    const allowed = (await q.preToolUse('git status')) as { continue?: boolean };
    expect(allowed.continue).toBe(true);
    const asked = await q.canUseTool('WebFetch', { url: 'https://example.invalid' });
    expect(asked).toMatchObject({ behavior: 'deny' });
    q.emit(msg.text('Routes live in src/routes.ts.'));
    q.emit(msg.result({ result: 'Routes live in src/routes.ts.', total_cost_usd: 0.02, num_turns: 3, usage: { input_tokens: 5000, output_tokens: 300 } }));
    const out = await pending;
    expect(out.status).toBe('done');
    expect(out.costUsd).toBe(0.02);
    expect(out.inputTokens).toBe(5000);
    expect(out.numTurns).toBe(3);
    expect(out.outputText).toBe('Routes live in src/routes.ts.');
    expect(out.denied.map((d) => d.command)).toEqual(['git push origin main', null]);
    const runArgs = docker.calls.find((c) => c[0] === 'run')!;
    expect(runArgs).toContain('acc-dev-alpha:latest');
    expect(runArgs.filter((a) => a.startsWith('type=')).length).toBe(3);
    expect(runArgs.join(' ')).toContain('source=/host/workspace/_agent-command-center/.claude/worktrees/acc-trials/dev/trial-4/run-9');
    expect(docker.calls.some((c) => c[0] === 'rm' && c.includes('acc-dev-trial-4-9'))).toBe(true);
  });

  it("runs today's way with Claude Code's own prompt and a built-in agent", async () => {
    const docker = new RecordingDocker();
    const sdk = fakeSdk();
    const pending = executor(docker, sdk).run(request({ variant: 'today', agent: null, todayAgentType: 'Explore', model: MODELS.opus }));
    const q = await sdk.next();
    expect(q.options.agent).toBe('Explore');
    expect(q.options.agents).toBeUndefined();
    expect(q.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
    q.emit(msg.result());
    expect((await pending).status).toBe('done');
  });

  it('removes the container and reports a failure when the stream breaks', async () => {
    const docker = new RecordingDocker();
    const sdk = fakeSdk();
    const pending = executor(docker, sdk).run(request());
    const q = await sdk.next();
    q.finish(new Error('Claude exited.'));
    const out = await pending;
    expect(out.status).toBe('failed');
    expect(out.error).toContain('Claude exited.');
    expect(docker.calls.some((c) => c[0] === 'rm')).toBe(true);
  });

  it('sweeps only trial containers of its own instance and labels', async () => {
    const docker = new RecordingDocker();
    await executor(docker, fakeSdk()).sweep();
    const ps = docker.calls.find((c) => c[0] === 'ps')!.join(' ');
    expect(ps).toContain('label=acc.kind=trial');
    expect(ps).toContain('label=acc.instance=dev');
    expect(ps).toContain('label=acc.test=true');
  });
});

describe('scratch checkouts', () => {
  it('drop symlinks that lead outside the checkout and keep the ones inside', async () => {
    const { makeGitFixture } = await import('./helpers/git-fixture.js');
    const { GitService } = await import('../src/server/git/service.js');
    const { ScratchArea } = await import('../src/server/trials/scratch.js');
    const { existsSync, lstatSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
    try {
      const g = makeGitFixture(dir);
      const repo = path.join(dir, 'repo');
      g.initRepo(repo, { 'src/a.ts': 'export {};\n' });
      symlinkSync('/etc', path.join(repo, 'etc-link'));
      symlinkSync('../../outside', path.join(repo, 'src', 'up-link'));
      symlinkSync('src/a.ts', path.join(repo, 'inner-link'));
      const sha = g.commit(repo, 'Add links', {});
      const scratch = new ScratchArea(path.join(dir, 'scratch'), new GitService(g.runner), g.runner);
      const target = scratch.dirFor(1, 1);
      await scratch.create(repo, sha, target);
      expect(existsSync(path.join(target, 'src', 'a.ts'))).toBe(true);
      expect(lstatSync(path.join(target, 'inner-link')).isSymbolicLink()).toBe(true);
      expect(() => lstatSync(path.join(target, 'etc-link'))).toThrow();
      expect(() => lstatSync(path.join(target, 'src', 'up-link'))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
