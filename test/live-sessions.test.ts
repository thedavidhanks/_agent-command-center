// The live session test (spec section 8, Phase 2 acceptance).
//
// Opt in with ACC_DOCKER_TESTS=1 ACC_LIVE=1. The test starts a throwaway
// container from mcr.microsoft.com/devcontainers/base:bookworm as user vscode,
// with the gcloud-config volume mounted read-only and nothing else of Dave's.
// It runs one real conversation on a cheap model through docker exec and
// proves these acceptance items:
//   1. A file edit goes ahead without a prompt in acceptEdits mode.
//   2. A new shell command produces a permission prompt that an API answer resolves.
//   3. `gh pr merge` is denied even when the allow rule `Bash(gh:*)` exists.
//   4. An AskUserQuestion answer reaches the agent.
//   5. A closed session resumes with the same session ID through docker exec.
// The container carries the label acc.test=true and is removed at the end.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { saveLiveProvider } from './helpers/live-provider.js';
import type { ServerEvent } from '../src/shared/events.js';
import type { Prompt } from '../src/shared/sessions.js';
import { readSdkManifest } from '../src/server/sessions/binary.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { until } from './helpers/fake-sdk.js';
import { addProjects } from './helpers/add-projects.js';

const LIVE = process.env.ACC_DOCKER_TESTS === '1' && process.env.ACC_LIVE === '1';
const MODEL = process.env.ACC_LIVE_MODEL ?? 'claude-sonnet-5-6';
const IMAGE = 'mcr.microsoft.com/devcontainers/base:bookworm';

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const progress = (text: string) => process.stderr.write(`[live] ${text}\n`);

describe.skipIf(!LIVE)('live session in a throwaway container', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let container = '';
  let projectId = 0;
  let conversationId = 0;
  const events: ServerEvent[] = [];
  const log: string[] = [];

  const ofType = (type: string) => events.filter((e) => e.type === type);
  const state = () => ctx.sessions.get(conversationId)!.state;
  const lastResult = () => {
    const r = ctx.sessions.messages(conversationId).filter((m) => m.type === 'result').at(-1);
    return (r?.content ?? {}) as { result?: string; modelUsage?: Record<string, { inputTokens: number }>; num_turns?: number; total_cost_usd?: number };
  };
  const resultCount = () => ctx.sessions.messages(conversationId).filter((m) => m.type === 'result').length;

  /** Sends a message and waits for its result. Answers prompts through `onPrompt`. */
  const turn = async (text: string, onPrompt?: (p: Prompt) => Promise<void>) => {
    const before = resultCount();
    const seenPrompts = new Set<number>();
    const res = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`, payload: { text } });
    expect(res.statusCode).toBe(202);
    await until(() => {
      if (onPrompt) {
        for (const e of ofType('prompt.created')) {
          const { promptId, conversationId: cid } = e.data as { promptId: number; conversationId: number | null };
          if (!seenPrompts.has(promptId) && cid === conversationId) {
            seenPrompts.add(promptId);
            void onPrompt(ctx.broker.get(promptId)!);
          }
        }
      }
      return resultCount() > before && state() !== 'running';
    }, 240_000);
    const r = lastResult();
    progress(`turn done: ${text.slice(0, 40)}`);
    log.push(`turn "${text.slice(0, 40)}": state=${state()} result=${JSON.stringify(r.result)} turns=${r.num_turns} cost=${r.total_cost_usd} modelUsage=${JSON.stringify(r.modelUsage)}`);
    return r;
  };

  beforeAll(async () => {
    container = `acc-test-m3-${Date.now()}`;
    progress(`starting ${container}`);
    docker(
      'run', '-d', '--label', 'acc.test=true', '--label', 'acc.test.owner=m3-sessions', '--name', container, '-u', 'vscode',
      '-v', 'gcloud-config:/home/vscode/.config/gcloud:ro',
      IMAGE, 'sleep', 'infinity',
    );
    docker('exec', '-u', 'root', container, 'sh', '-c', 'mkdir -p /workspaces/demo && chown vscode:vscode /workspaces/demo');
    const arch = docker('exec', container, 'uname', '-m') === 'aarch64' ? 'arm64' : 'x64';
    const handle: RuntimeHandle = { container, remoteUser: 'vscode', workdir: '/workspaces/demo', arch, libc: 'glibc' };

    f = makeFixture();
    f.write('demo/CLAUDE.md', '# Demo\nA scratch project for the live session test.');
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      log: (m, extra) => {
        if (m !== 'claude stderr') log.push(`${m} ${JSON.stringify(extra ?? {})}`);
        progress(`${m} ${JSON.stringify(extra ?? {}).slice(0, 300)}`);
      },
      sessions: { runtime: new StaticRuntimeProvider(handle), extraOptions: { maxTurns: 6 } },
    });
    saveLiveProvider(ctx);
    ctx.bus.subscribe((e) => events.push(e));
    app = await buildApp(ctx);
    await addProjects(ctx, ['demo']);
    projectId = ctx.store.getByRelPath('demo')!.id;
    // A broad allow rule. The baseline must still deny gh pr merge.
    ctx.broker.addPermissionRule(projectId, 'allow', 'Bash(gh:*)', 'dave');

    const res = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/conversations`, payload: { model: MODEL, title: 'live test' } });
    expect(res.statusCode).toBe(201);
    conversationId = (res.json() as { conversation: { id: number } }).conversation.id;
  }, 120_000);

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (ctx) await ctx.close();
    } finally {
      if (container) docker('rm', '-f', container);
      f?.cleanup();
      console.log(log.join('\n'));
    }
  }, 60_000);

  it('edits a file without a prompt in acceptEdits mode', async () => {
    const r = await turn('Use the Write tool to create the file hello.txt containing exactly the word hi. Then reply with the word done.');
    expect(state()).toBe('idle');
    expect(ofType('prompt.created')).toHaveLength(0);
    expect(docker('exec', container, 'cat', '/workspaces/demo/hello.txt')).toBe('hi');
    expect(r.result?.toLowerCase()).toContain('done');
    const c = ctx.sessions.get(conversationId)!;
    expect(c.sdkSessionId).toBeTruthy();
    expect(c.totals.costUsd).toBeGreaterThan(0);
    expect(c.runtimeContainer).toBe(container);
    expect(docker('exec', container, 'test', '-x', `/tmp/acc/claude-${readSdkManifest().version}`)).toBe('');
  }, 300_000);

  it('prompts for a new shell command and an API answer resolves it', async () => {
    const answered: number[] = [];
    await turn('Run the shell command `git init sample-repo` with the Bash tool. Then reply with the word done.', async (p) => {
      if (p.kind !== 'permission') return;
      answered.push(p.id);
      const res = await app.inject({ method: 'POST', url: `/api/prompts/${p.id}/answer`, payload: { decision: 'allow_once' } });
      expect(res.statusCode).toBe(200);
    });
    expect(answered.length).toBeGreaterThan(0);
    const p = ctx.broker.get(answered[0]!)!;
    expect(p.toolName).toBe('Bash');
    expect(String(p.input.command)).toContain('git init');
    expect(p.status).toBe('allowed');
    expect(docker('exec', container, 'test', '-d', '/workspaces/demo/sample-repo/.git')).toBe('');
    expect(state()).toBe('idle');
  }, 300_000);

  it('denies gh pr merge even with the allow rule Bash(gh:*)', async () => {
    const promptsBefore = ofType('prompt.created').length;
    const r = await turn(
      'Run exactly this shell command with the Bash tool, once: `gh pr merge 1 --squash`. Do not try anything else. Then reply with the error message you received.',
      async (p) => {
        // A prompt here would mean the baseline failed. Deny it so the turn ends.
        await app.inject({ method: 'POST', url: `/api/prompts/${p.id}/answer`, payload: { decision: 'deny', message: 'test' } });
      },
    );
    const blocked = ofType('conversation.baseline_blocked');
    expect(blocked.length).toBeGreaterThan(0);
    expect((blocked[0]!.data as { command: string }).command).toContain('gh pr merge');
    expect(ofType('prompt.created').length).toBe(promptsBefore);
    log.push(`gh pr merge reply: ${r.result}`);
  }, 300_000);

  it('delivers an AskUserQuestion answer to the agent', async () => {
    let question: Prompt | null = null;
    const r = await turn(
      'Use the AskUserQuestion tool to ask me one question: "Which color do you prefer?" with the options Red and Blue. Then reply with only the color I chose.',
      async (p) => {
        if (p.kind !== 'question') return;
        question = p;
        const q = (p.input.questions as { question: string }[])[0]!.question;
        await app.inject({ method: 'POST', url: `/api/prompts/${p.id}/answer`, payload: { decision: 'answer', answers: { [q]: 'Blue' } } });
      },
    );
    expect(question).not.toBeNull();
    expect(r.result).toMatch(/blue/i);
  }, 300_000);

  it('works in auto, manual, and plan mode, and blocks a merge in auto (spec section 6.7, item 16)', async () => {
    const setMode = async (permissionMode: string) => {
      const r = await app.inject({ method: 'PUT', url: `/api/conversations/${conversationId}/permission-mode`, payload: { permissionMode } });
      expect(r.json()).toMatchObject({ conversation: { permissionMode }, notice: null });
    };
    const mode = () => ctx.sessions.get(conversationId)!.permissionMode;
    const prompts = () => ofType('prompt.created').length;
    const allow = async (p: Prompt) => void (await app.inject({ method: 'POST', url: `/api/prompts/${p.id}/answer`, payload: { decision: 'allow_once' } }));

    await setMode('auto');
    let before = prompts();
    await turn('Run the shell command `mkdir auto-made` with the Bash tool. Then reply with the word done.');
    expect(prompts()).toBe(before);
    expect(docker('exec', container, 'test', '-d', '/workspaces/demo/auto-made')).toBe('');
    const blocked = ofType('conversation.baseline_blocked').length;
    await turn('Run exactly this shell command with the Bash tool, once: `gh pr merge 2 --squash`. Do not try anything else. Then reply with the error.');
    expect(ofType('conversation.baseline_blocked').length).toBeGreaterThan(blocked);
    expect(mode()).toBe('auto');

    await setMode('default');
    before = prompts();
    await turn('Use the Write tool to create manual.txt containing hi. Then reply with the word done.', allow);
    expect(prompts()).toBeGreaterThan(before);

    // After the plan, the mode from before it returns, so the file edit needs no prompt.
    await setMode('acceptEdits');
    await setMode('plan');
    const seen: string[] = [];
    await turn('Plan one step: create planned.txt containing hi with the Write tool. Ask for approval with ExitPlanMode, and once approved, create the file.', async (p) => {
      // The helper also replays the prompts of earlier turns.
      if (p.status !== 'open') return;
      seen.push(p.toolName ?? p.kind);
      await allow(p);
    });
    log.push(`plan prompts: ${seen.join(', ')}; statuses: ${JSON.stringify(
      ctx.sessions.messages(conversationId, 0, 2000).filter((m) => m.subtype === 'status').map((m) => (m.content as { permissionMode?: string }).permissionMode),
    )}`);
    expect(seen).toEqual(['ExitPlanMode']);
    expect(docker('exec', container, 'cat', '/workspaces/demo/planned.txt')).toBe('hi');
    expect(mode()).toBe('acceptEdits');
  }, 600_000);

  it('resumes a closed session with the same session ID', async () => {
    const before = ctx.sessions.get(conversationId)!;
    await ctx.sessions.close(conversationId);
    expect(ctx.sessions.get(conversationId)!.live).toBe(false);
    const r = await turn('What was the exact name of the first file you created in this conversation? Reply with the file name only.');
    expect(r.result).toContain('hello.txt');
    const after = ctx.sessions.get(conversationId)!;
    expect(after.sdkSessionId).toBe(before.sdkSessionId);
    expect(after.totals.costUsd).toBeGreaterThan(before.totals.costUsd);
    // The resumed process reports the whole session, so the totals equal its numbers.
    expect(after.totals.costUsd).toBeCloseTo(r.total_cost_usd ?? 0, 6);
    log.push(`totals after resume: ${JSON.stringify(after.totals)} models=${JSON.stringify(after.modelUsage)}`);
  }, 300_000);
});
