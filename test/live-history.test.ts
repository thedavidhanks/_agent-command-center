// The live history test (milestone M11, spec section 6.15).
//
// Opt in with ACC_DOCKER_TESTS=1 ACC_LIVE=1. The test starts a throwaway
// container from mcr.microsoft.com/devcontainers/base:bookworm as user vscode.
// It mounts the gcloud-config volume read-only and nothing else of Dave's.
// The container carries the labels acc.test=true and acc.test.owner=m11-history,
// and the test removes it at the end. It proves these items:
//   1. A synthetic host record is copied into the runtime under the runtime's
//      encoded folder name, and ACC resumes it with the same session ID.
//   2. The agent sees the earlier turn of the copied record.
//   3. A handoff to VS Code ends ACC's process and returns the link and command.
//   4. A `claude --resume -p` run inside the container stands in for VS Code.
//      Bringing the conversation back stores the new messages.
//   5. The next ACC message resumes the same session and sees both parts.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { encodeRecordFolderName } from '../src/server/claude-records.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { saveLiveProvider } from './helpers/live-provider.js';
import { readSdkManifest } from '../src/server/sessions/binary.js';
import { CliDockerClient } from '../src/server/sessions/docker.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import type { VscodeHandoff } from '../src/shared/history.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { until } from './helpers/fake-sdk.js';
import { writeRecord } from './helpers/history-fixture.js';
import { addProjects } from './helpers/add-projects.js';

const LIVE = process.env.ACC_DOCKER_TESTS === '1' && process.env.ACC_LIVE === '1';
const MODEL = process.env.ACC_LIVE_MODEL ?? 'claude-haiku-4-5';
const IMAGE = 'mcr.microsoft.com/devcontainers/base:bookworm';
const SESSION = '9e1f6a52-3c0d-4b7e-9a51-6d2f0c8b7a14';
const HOST_DEMO = `${HOST_ROOT}\\demo`;

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const progress = (text: string) => process.stderr.write(`[live-history] ${text}\n`);

describe.skipIf(!LIVE)('live history in a throwaway container', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let container = '';
  let conversationId = 0;
  let projectId = 0;
  const log: string[] = [];
  const dockerClient = new CliDockerClient();

  const results = () => ctx.sessions.messages(conversationId, 0, 2000).filter((m) => m.type === 'result');
  const waitForResult = async (count: number) => {
    await until(() => results().length >= count && ctx.sessions.get(conversationId)!.state !== 'running', 240_000);
    const r = results().at(-1)!.content as { result?: string; session_id?: string; total_cost_usd?: number };
    log.push(`result: ${JSON.stringify(r.result)} session=${r.session_id} cost=${r.total_cost_usd}`);
    return r;
  };

  beforeAll(async () => {
    container = `acc-test-m11-${Date.now()}`;
    progress(`starting ${container}`);
    docker(
      'run', '-d', '--label', 'acc.test=true', '--label', 'acc.test.owner=m11-history', '--name', container, '-u', 'vscode',
      '-v', 'gcloud-config:/home/vscode/.config/gcloud:ro',
      IMAGE, 'sleep', 'infinity',
    );
    docker('exec', '-u', 'root', container, 'sh', '-c', 'mkdir -p /workspaces/demo && chown vscode:vscode /workspaces/demo');
    const arch = docker('exec', container, 'uname', '-m') === 'aarch64' ? 'arm64' : 'x64';
    const handle: RuntimeHandle = { container, remoteUser: 'vscode', workdir: '/workspaces/demo', arch, libc: 'glibc', kind: 'acc' };

    f = makeFixture();
    f.write('demo/CLAUDE.md', '# Demo\nA scratch project for the live history test.');
    // A synthetic host conversation. Nothing here comes from a real record.
    writeRecord(
      f.records,
      encodeRecordFolderName(HOST_DEMO),
      {
        sessionId: SESSION,
        cwd: HOST_DEMO,
        entrypoint: 'cli',
        turns: [{ user: 'Remember this code word for later: PELICAN-42. Reply with OK.', assistant: 'OK. I will remember the code word PELICAN-42.' }],
      },
      new Date(Date.now() - 3 * 3600_000),
    );
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      log: (m, extra) => {
        if (m !== 'claude stderr') log.push(`${m} ${JSON.stringify(extra ?? {})}`);
        progress(`${m} ${JSON.stringify(extra ?? {}).slice(0, 300)}`);
      },
      sessions: { runtime: new StaticRuntimeProvider(handle), docker: dockerClient, extraOptions: { maxTurns: 3 } },
    });
    saveLiveProvider(ctx);
    app = await buildApp(ctx);
    await addProjects(ctx, ['demo']);
    projectId = ctx.store.getByRelPath('demo')!.id;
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

  it('copies a host record into the runtime and resumes it with the same session ID', async () => {
    const list = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/history` });
    expect((list.json() as { conversations: { sessionId: string }[] }).conversations.map((c) => c.sessionId)).toEqual([SESSION]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/history/continue`,
      payload: { source: 'host', sessionId: SESSION },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { conversation: { id: number }; runtimeRecordPath: string; copied: boolean };
    conversationId = body.conversation.id;
    expect(body.copied).toBe(true);
    expect(body.runtimeRecordPath).toBe(`/home/vscode/.claude/projects/-workspaces-demo/${SESSION}.jsonl`);
    // A cheap model for the live run. ACC reads the model from the row.
    ctx.db.prepare('UPDATE conversations SET model = ? WHERE id = ?').run(MODEL, conversationId);
    const send = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      payload: { text: 'What was the code word I asked you to remember? Reply with the code word only.' },
    });
    expect(send.statusCode).toBe(202);

    const r = await waitForResult(1);
    expect(r.result).toContain('PELICAN-42');
    expect(r.session_id).toBe(SESSION);
    expect(ctx.sessions.get(conversationId)!.sdkSessionId).toBe(SESSION);
    const lines = Number(docker('exec', container, 'sh', '-c', `wc -l < ${body.runtimeRecordPath}`));
    log.push(`record lines after the first ACC turn: ${lines}`);
    expect(lines).toBeGreaterThan(4);
  }, 300_000);

  it('hands off to VS Code and brings back the turn that a resumed CLI run added', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/vscode`, payload: { whenBusy: 'wait' } });
    expect(res.statusCode).toBe(200);
    const h = res.json() as VscodeHandoff;
    log.push(`handoff: ${JSON.stringify(h.vscode)} ${h.resumeCommand} ${h.resumeCommandFallback}`);
    expect(h.conversation.state).toBe('in_vscode');
    expect(h.vscode.kind).toBe('attached-container');
    expect(h.resumeCommand).toBe(`claude --resume ${SESSION}`);
    const bin = `/tmp/acc/claude-${readSdkManifest().version}`;
    expect(h.resumeCommandFallback).toBe(`${bin} --resume ${SESSION}`);

    // Stand in for VS Code: a resumed CLI run in the same container and folder.
    const run = await dockerClient.exec(
      container,
      ['sh', '-c', `"$0" --resume "$1" -p "$2" --model "$3" --output-format json < /dev/null`, bin, SESSION,
        'Also remember a second code word: HERON-7. Reply with OK.', MODEL],
      {
        user: 'vscode',
        workdir: '/workspaces/demo',
        env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'your-gcp-project', CLOUD_ML_REGION: 'global' },
        timeoutMs: 180_000,
      },
    );
    log.push(`cli run: code=${run.code} ${run.stdout.slice(0, 600)} ${run.stderr.slice(0, 300)}`);
    expect(run.code).toBe(0);
    expect((JSON.parse(run.stdout) as { session_id: string }).session_id).toBe(SESSION);

    // The record just changed, so ACC treats the conversation as live in VS Code.
    const live = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/bring-back`, payload: {} });
    expect(live.statusCode).toBe(409);
    const back = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/bring-back`, payload: { confirmLive: true } });
    expect(back.statusCode).toBe(200);
    const imported = (back.json() as { imported: number }).imported;
    expect(imported).toBeGreaterThanOrEqual(2);
    const texts = ctx.sessions.messages(conversationId, 0, 2000).map((m) => JSON.stringify(m.content));
    expect(texts.some((t) => t.includes('HERON-7') && t.includes('"source":"vscode"'))).toBe(true);
  }, 300_000);

  it('resumes the same session after the return and sees both parts', async () => {
    const before = results().length;
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      payload: { text: 'List both code words I asked you to remember, separated by a comma. Reply with the code words only.' },
    });
    expect(res.statusCode).toBe(202);
    const r = await waitForResult(before + 1);
    expect(r.result).toContain('PELICAN-42');
    expect(r.result).toContain('HERON-7');
    expect(r.session_id).toBe(SESSION);
  }, 300_000);
});
