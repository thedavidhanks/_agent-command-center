// Shared setup for the review tests (milestone M12). Every message here is
// synthetic. No test reads a real conversation or calls Vertex.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { FakeClock } from '../../src/server/alerts/clock.js';
import { createContext, type AppContext } from '../../src/server/context.js';
import type { ClassifyInput, ClassifyOutput, CorrectionClassifier } from '../../src/server/review/classifier.js';
import type { ConversationJudge, JudgeFinding, JudgeInput, JudgeOutput } from '../../src/server/review/judge.js';
import type { RuntimeGlobalFilesReader } from '../../src/server/review/runtime-globals.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../../src/server/sessions/runtime-port.js';
import type { ServerEvent } from '../../src/shared/events.js';
import { FakeDescriber } from './fake-describer.js';
import { fakeSdk, msg, type FakeSdk } from './fake-sdk.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './fixture.js';
import { addProjects, STANDARD_PROJECTS } from './add-projects.js';

export const HANDLE: RuntimeHandle = { container: 'acc-test-alpha', remoteUser: 'vscode', workdir: '/workspaces/alpha', arch: 'x64', libc: 'glibc' };

/** Calls a message a correction when it starts with "No" or says "wrong". */
export class FakeClassifier implements CorrectionClassifier {
  calls: ClassifyInput[] = [];
  async classify(input: ClassifyInput): Promise<ClassifyOutput> {
    this.calls.push(input);
    const isCorrection = /^no\b/i.test(input.daveText.trim()) || /wrong/i.test(input.daveText);
    return { isCorrection, reason: isCorrection ? 'Dave says the agent was wrong.' : 'A new request.', model: 'claude-haiku-4-5', inputTokens: 50, outputTokens: 10 };
  }
}

/** Returns the findings that a test sets, and records each input. */
export class FakeJudge implements ConversationJudge {
  inputs: JudgeInput[] = [];
  next: (input: JudgeInput) => JudgeFinding[] = () => [];
  async judge(input: JudgeInput): Promise<JudgeOutput> {
    this.inputs.push(input);
    return { findings: this.next(input), model: 'claude-opus-5-5', inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreationTokens: 0 };
  }
}

export interface ReviewFixture {
  f: Fixture;
  ctx: AppContext;
  app: FastifyInstance;
  sdk: FakeSdk;
  clock: FakeClock;
  classifier: FakeClassifier;
  judge: FakeJudge;
  events: ServerEvent[];
  alphaId: number;
  globalDir: string;
  reopen(): Promise<void>;
  close(): Promise<void>;
}

export async function reviewFixture(extra: { runtimeGlobalFiles?: RuntimeGlobalFilesReader } = {}): Promise<ReviewFixture> {
  const f = makeFixture();
  buildStandardWorkspace(f);
  const globalDir = path.join(f.root, 'host-claude');
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(path.join(globalDir, 'CLAUDE.md'), '# Communication style\n\n1. Write one idea per sentence.\n');
  writeFileSync(path.join(globalDir, 'style-examples.md'), '# Examples\n');
  const out = {
    f,
    sdk: fakeSdk(),
    clock: new FakeClock(new Date()),
    classifier: new FakeClassifier(),
    judge: new FakeJudge(),
    events: [] as ServerEvent[],
    globalDir,
  } as ReviewFixture;
  const open = async () => {
    out.ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      clock: out.clock,
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: out.sdk.queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: 'main', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null, problem: 'no token in tests' }),
        worktreeRepair: async () => {},
      },
      review: {
        classifier: out.classifier,
        judge: out.judge,
        globalFiles: { claudeMd: path.join(globalDir, 'CLAUDE.md'), styleExamples: path.join(globalDir, 'style-examples.md'), hostHome: 'C:\\Users\\example' },
        ...(extra.runtimeGlobalFiles ? { runtimeGlobalFiles: extra.runtimeGlobalFiles } : {}),
      },
    });
    out.app = await buildApp(out.ctx);
    out.ctx.bus.subscribe((e) => out.events.push(e));
  };
  await open();
  await addProjects(out.ctx, STANDARD_PROJECTS);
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

/** Builders for synthetic stored messages. */
export function messages(ctx: AppContext) {
  const add = (cid: number, origin: 'sdk' | 'dave' | 'acc', type: string, content: unknown, subtype: string | null = null, parent: string | null = null) =>
    ctx.sessions.store.appendMessage({ conversationId: cid, origin, type, subtype, parentToolUseId: parent, content });
  return {
    add,
    dave: (cid: number, text: string) => add(cid, 'dave', 'user', { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }),
    /** A typed message from the VS Code part, as M11 imports it. */
    vscodeDave: (cid: number, text: string) => add(cid, 'sdk', 'user', { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }),
    agent: (cid: number, text: string, parent: string | null = null) => add(cid, 'sdk', 'assistant', msg.text(text, 'sess-1', parent), null, parent),
    toolUse: (cid: number, id: string, name: string, input: Record<string, unknown>, parent: string | null = null) =>
      add(cid, 'sdk', 'assistant', msg.toolUse(id, name, input, parent), null, parent),
    toolResult: (cid: number, id: string, text: string, isError = false, parent: string | null = null) =>
      add(
        cid,
        'sdk',
        'user',
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] }, parent_tool_use_id: parent },
        null,
        parent,
      ),
    stop: (cid: number) => add(cid, 'acc', 'acc_note', { text: 'Dave stopped the reply.' }, 'stop'),
    interruptedByUser: (cid: number) => add(cid, 'sdk', 'user', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    compact: (cid: number, trigger: 'auto' | 'manual') =>
      add(cid, 'sdk', 'system', { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 180000 } }, 'compact_boundary'),
    result: (cid: number) => add(cid, 'sdk', 'result', msg.result(), 'success'),
  };
}

export function insertPrompt(
  ctx: AppContext,
  p: {
    conversationId: number | null;
    projectId: number;
    kind?: 'permission' | 'question';
    tool?: string;
    toolUseId?: string | null;
    input?: Record<string, unknown>;
    status: string;
    answer?: unknown;
    suggestions?: unknown[];
  },
): number {
  return Number(
    ctx.db
      .prepare(
        `INSERT INTO prompts (source, kind, project_id, conversation_id, tool_name, tool_use_id, input_json, suggestions_json, status, answer_json, created_at, answered_at)
         VALUES ('acc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.kind ?? 'permission',
        p.projectId,
        p.conversationId,
        p.tool ?? 'Bash',
        p.toolUseId ?? null,
        JSON.stringify(p.input ?? {}),
        JSON.stringify(p.suggestions ?? []),
        p.status,
        p.answer === undefined ? null : JSON.stringify(p.answer),
        new Date().toISOString(),
        new Date().toISOString(),
      ).lastInsertRowid,
  );
}

export function insertTask(ctx: AppContext, projectId: number, extra: { status?: string; doneAt?: string | null } = {}): number {
  return Number(
    ctx.db
      .prepare(
        `INSERT INTO tasks (project_id, title, description, status, work_mode, issue_url, created_at, updated_at, done_at)
         VALUES (?, 'Fix the login page', 'The login button does nothing.', ?, 'project_folder', 'https://github.com/octo-personal/alpha/issues/3', ?, ?, ?)`,
      )
      .run(projectId, extra.status ?? 'active', new Date().toISOString(), new Date().toISOString(), extra.doneAt ?? null).lastInsertRowid,
  );
}
