// The outside-session hook program, run as Claude Code runs it: a child
// process with one JSON object on stdin (spec section 6.7, items 6 to 15, and
// spike 7). A small stub server stands in for the app.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { SECRET, deadPort, json, permissionInput, placeHook, runHook, sleep, stubApp, until, type StubHandler } from './helpers/hook.js';

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function hookDir(config: Record<string, unknown>): string {
  const d = placeHook(config);
  dirs.push(d);
  return d;
}

/** A stub app that opens prompt 7 and answers each wait with the next item. */
type Reply = (res: ServerResponse) => void;

async function app(waits: Array<unknown | Reply>, extra?: StubHandler) {
  let i = 0;
  const stub = await stubApp((req, res) => {
    if (extra && (extra(req, res), res.headersSent)) return;
    if (req.url === '/api/hook/v1/prompts') return json(res, 201, { promptId: 7, holdMs: 200 });
    if (req.url === '/api/hook/v1/prompts/7/wait') {
      const next = waits[Math.min(i++, waits.length - 1)];
      if (typeof next === 'function') return (next as Reply)(res);
      return json(res, 200, next);
    }
    if (req.url === '/api/hook/v1/prompts/7/release') return json(res, 200, { ok: true });
    return json(res, 404, { error: 'no' });
  });
  closers.push(stub.close);
  return stub;
}

const fast = { tickMs: 50, findMs: 300, retryMs: 50, holdSlackMs: 2000 };

describe('outside-session hook program', () => {
  it('exits at once with no output when ACC_MANAGED=1 (spec 6.7, item 13)', async () => {
    const stub = await app([{ status: 'open' }]);
    const dir = hookDir({ url: `http://127.0.0.1:${stub.port}` });
    const r = await runHook(dir, JSON.stringify(permissionInput()), { env: { ACC_MANAGED: '1' } }).done;
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(stub.requests).toEqual([]);
  });

  it('exits 0 silently when the app is down (spec 6.7, item 11.1)', async () => {
    const dir = hookDir({ url: `http://127.0.0.1:${await deadPort()}` });
    const r = await runHook(dir, JSON.stringify(permissionInput())).done;
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(r.ms).toBeLessThan(5000);
  });

  it('exits 0 silently on malformed input, a missing config, or another event (spec 6.7, item 12)', async () => {
    const stub = await app([{ status: 'open' }]);
    const dir = hookDir({ url: `http://127.0.0.1:${stub.port}` });
    for (const input of ['{not json', '', '[]', 'null', JSON.stringify(permissionInput({ hook_event_name: 'PreToolUse' })), JSON.stringify(permissionInput({ tool_name: 7 }))]) {
      const r = await runHook(dir, input).done;
      expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
    expect(stub.requests).toEqual([]);

    const empty = mkdtempSync(path.join(os.tmpdir(), 'acc-hook-'));
    dirs.push(empty);
    const bare = placeHook({ url: `http://127.0.0.1:${stub.port}` }, empty);
    rmSync(path.join(bare, 'permission-hook.json'));
    expect(await runHook(bare, JSON.stringify(permissionInput())).done).toMatchObject({ code: 0, stdout: '', stderr: '' });
    writeFileSync(path.join(bare, 'permission-hook.json'), '{"url": "http://127.0.0.1:1", "secret": "short", "location": "host"}');
    expect(await runHook(bare, JSON.stringify(permissionInput())).done).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(stub.requests).toEqual([]);
  });

  it('sends the session, folder, transcript, tool call, and suggestions with the secret (spec 6.7, item 7)', async () => {
    const stub = await app([{ status: 'answered', decision: { behavior: 'allow' } }]);
    const dir = hookDir({ url: `http://127.0.0.1:${stub.port}`, location: 'container' });
    await runHook(dir, JSON.stringify(permissionInput({ agent_id: 'a1', agent_type: 'Explore' }))).done;
    const open = stub.requests[0]!;
    expect(open.method).toBe('POST');
    expect(open.headers['x-acc-hook-secret']).toBe(SECRET);
    expect(open.body).toMatchObject({
      hookVersion: 1,
      location: 'container',
      sessionId: 'f45ed7c1-0000-4000-8000-000000000001',
      cwd: '/work',
      transcriptPath: '/nonexistent/transcript.jsonl',
      toolName: 'Bash',
      toolInput: { command: 'touch allowed.txt' },
      permissionSuggestions: [{ type: 'addDirectories', directories: ['/work'], destination: 'session' }],
      agentId: 'a1',
      agentType: 'Explore',
    });
    expect(typeof (open.body as { hostname: unknown }).hostname).toBe('string');
  });

  it('prints the exact allow JSON (spike 7, item 6.1)', async () => {
    const stub = await app([{ status: 'open' }, { status: 'answered', decision: { behavior: 'allow' } }]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast }), JSON.stringify(permissionInput())).done;
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\n');
  });

  it('prints the exact deny JSON with the message (spike 7, item 6.2)', async () => {
    const stub = await app([{ status: 'answered', decision: { behavior: 'deny', message: 'Not on main, please.' } }]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}` }), JSON.stringify(permissionInput())).done;
    expect(r.stdout).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Not on main, please."}}}\n',
    );
  });

  it('prints AskUserQuestion answers through updatedInput (spec 6.7, items 4 and 10)', async () => {
    const input = {
      questions: [
        {
          question: 'Which color do you prefer?',
          header: 'Color',
          options: [
            { label: 'Red', description: 'The color red' },
            { label: 'Blue', description: 'The color blue' },
          ],
          multiSelect: false,
        },
      ],
    };
    const updatedInput = { ...input, answers: { 'Which color do you prefer?': 'Blue' } };
    const stub = await app([{ status: 'answered', decision: { behavior: 'allow', updatedInput } }]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}` }), JSON.stringify(permissionInput({ tool_name: 'AskUserQuestion', tool_input: input }))).done;
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput } },
    });
    expect(r.stdout.endsWith('\n')).toBe(true);
  });

  it('keeps only session permission updates and never sets onFailure', async () => {
    const session = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch:*' }], behavior: 'allow', destination: 'session' };
    const local = { ...session, destination: 'localSettings' };
    const stub = await app([{ status: 'answered', decision: { behavior: 'allow', updatedPermissions: [session, local], onFailure: 'block' } }]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}` }), JSON.stringify(permissionInput())).done;
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [session] } },
    });
    expect(r.stdout).not.toContain('onFailure');
  });

  it('prints nothing for a decision it does not understand', async () => {
    for (const decision of [{ behavior: 'maybe' }, { behavior: 'deny' }, { behavior: 'deny', message: '  ' }, null, 'allow']) {
      const stub = await app([{ status: 'answered', decision }]);
      const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}` }), JSON.stringify(permissionInput())).done;
      expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
  });

  it('exits silently when the app rejects the secret or closes the prompt', async () => {
    const reject = await stubApp((_req, res) => json(res, 401, { error: 'bad secret' }));
    closers.push(reject.close);
    expect(await runHook(hookDir({ url: `http://127.0.0.1:${reject.port}` }), JSON.stringify(permissionInput())).done).toMatchObject({ code: 0, stdout: '' });

    const closed = await app([{ status: 'closed', promptStatus: 'cancelled' }]);
    expect(await runHook(hookDir({ url: `http://127.0.0.1:${closed.port}` }), JSON.stringify(permissionInput())).done).toMatchObject({ code: 0, stdout: '' });

    const garbage = await stubApp((_req, res) => {
      res.writeHead(201);
      res.end('<html>not json</html>');
    });
    closers.push(garbage.close);
    expect(await runHook(hookDir({ url: `http://127.0.0.1:${garbage.port}` }), JSON.stringify(permissionInput())).done).toMatchObject({ code: 0, stdout: '' });
  });

  it('ends without an answer and tells the app when Dave answered in VS Code (spec 6.7, item 11.2)', async () => {
    const tdir = mkdtempSync(path.join(os.tmpdir(), 'acc-transcript-'));
    dirs.push(tdir);
    const transcript = path.join(tdir, 'f45ed7c1.jsonl');
    const toolUse = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'touch allowed.txt' } }] },
    };
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'please touch the file' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'Read', input: { file_path: '/x' } }] } }),
        JSON.stringify(toolUse),
        '',
      ].join('\n'),
    );
    const stub = await app([(res: ServerResponse) => setTimeout(() => json(res, 200, { status: 'open' }), 5000)]);
    const run = runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast }), JSON.stringify(permissionInput({ transcript_path: transcript })));
    await until(() => stub.requests.some((r) => r.url.endsWith('/wait')));
    await sleep(150);
    // Unrelated entries and another call's result do not close the dialog.
    appendFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: {} })}\n`);
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'x' }] } })}\n`);
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta note' } })}\n`);
    await sleep(300);
    expect(stub.requests.some((r) => r.url.endsWith('/release'))).toBe(false);
    // Dave allowed it in VS Code: the call's result appears.
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '' }] } })}\n`);
    const r = await run.done;
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(r.ms).toBeLessThan(4000);
    const release = stub.requests.find((x) => x.url.endsWith('/release'))!;
    expect(release.body).toEqual({ reason: 'closed_elsewhere' });
  });

  it('falls back to any new result when it cannot find the call in the transcript', async () => {
    const tdir = mkdtempSync(path.join(os.tmpdir(), 'acc-transcript-'));
    dirs.push(tdir);
    const transcript = path.join(tdir, 's.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
    const stub = await app([(res: ServerResponse) => setTimeout(() => json(res, 200, { status: 'open' }), 5000)]);
    const run = runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast }), JSON.stringify(permissionInput({ transcript_path: transcript })));
    await until(() => stub.requests.some((r) => r.url.endsWith('/wait')));
    await sleep(500);
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'never mind, do something else' } })}\n`);
    const r = await run.done;
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(stub.requests.find((x) => x.url.endsWith('/release'))!.body).toEqual({ reason: 'closed_elsewhere' });
  });

  it('notices a call that was written and answered before the hook picked it out', async () => {
    const tdir = mkdtempSync(path.join(os.tmpdir(), 'acc-transcript-'));
    dirs.push(tdir);
    const transcript = path.join(tdir, 's.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
    const stub = await app([(res: ServerResponse) => setTimeout(() => json(res, 200, { status: 'open' }), 5000)]);
    const run = runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast, findMs: 3000 }), JSON.stringify(permissionInput({ transcript_path: transcript })));
    await until(() => stub.requests.some((r) => r.url.endsWith('/wait')));
    appendFileSync(
      transcript,
      [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'touch allowed.txt' } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: '' }] } }),
        '',
      ].join('\n'),
    );
    const r = await run.done;
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(2500);
    expect(stub.requests.find((x) => x.url.endsWith('/release'))!.body).toEqual({ reason: 'closed_elsewhere' });
  });

  it('ends near its time limit and tells the app to label the alert (spec 6.7, item 11.3)', async () => {
    const stub = await app([(res: ServerResponse) => setTimeout(() => json(res, 200, { status: 'open' }), 10_000)]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast, limitSeconds: 1 }), JSON.stringify(permissionInput())).done;
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(r.ms).toBeLessThan(4000);
    expect(stub.requests.find((x) => x.url.endsWith('/release'))!.body).toEqual({ reason: 'time_limit' });
  });

  it('leaves the dialog unchanged when the app stops while it waits (Phase 2 acceptance)', async () => {
    let stop: (() => void) | null = null;
    const stub = await app([
      (res: ServerResponse) => {
        stop = () => res.socket?.destroy();
      },
    ]);
    const run = runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast, reconnectSeconds: 1 }), JSON.stringify(permissionInput()));
    await until(() => stop !== null);
    await stub.close();
    stop!();
    const r = await run.done;
    // No output and exit 0: Claude Code keeps its dialog open and unchanged.
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(r.ms).toBeLessThan(6000);
  });

  it('reconnects when the app restarts and still delivers the answer', async () => {
    let calls = 0;
    const stub = await app([
      (res: ServerResponse) => {
        calls++;
        res.socket?.destroy();
      },
      { status: 'answered', decision: { behavior: 'allow' } },
    ]);
    const r = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}`, ...fast, reconnectSeconds: 5 }), JSON.stringify(permissionInput())).done;
    expect(calls).toBe(1);
    expect(JSON.parse(r.stdout).hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
  });

  it('runs a check by hand and reports the result', async () => {
    const stub = await stubApp((req, res) => (req.url === '/api/hook/v1/ping' ? json(res, 200, { ok: true, instance: 'daily' }) : json(res, 404, {})));
    closers.push(stub.close);
    const ok = await runHook(hookDir({ url: `http://127.0.0.1:${stub.port}` }), '', { args: ['--check'] }).done;
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('check passed');
    expect(stub.requests[0]!.body).toMatchObject({ location: 'host', hookVersion: 1 });

    const down = await runHook(hookDir({ url: `http://127.0.0.1:${await deadPort()}` }), '', { args: ['--check'] }).done;
    expect(down.code).toBe(1);
    expect(down.stdout).toContain('check failed');
  });
});
