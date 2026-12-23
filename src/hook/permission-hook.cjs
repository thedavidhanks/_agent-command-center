#!/usr/bin/env node
// Agent Command Center (ACC) outside-session hook (spec section 6.7, items 6 to 15).
//
// Claude Code runs this file for the PermissionRequest event in sessions that
// ACC did not start, such as a session in VS Code. The dialog stays open in VS
// Code while the hook runs. The hook sends the prompt to the ACC app and waits
// for Dave's answer. When Dave answers in the browser, the hook prints the
// decision, and Claude Code closes the dialog.
//
// Rules this file keeps:
//   1. It exits at once with code 0 and no output when ACC_MANAGED=1 is set.
//      ACC answers its own sessions through canUseTool (spec 6.7, item 13).
//   2. Any fault ends it with code 0 and no output. A fault never stops,
//      changes, or answers a dialog (spec 6.7, item 12, and anti-goal 6).
//   3. It prints to stdout only the final decision JSON.
//   4. It ends without an answer when the app is down or does not respond,
//      when Dave answered in VS Code, and near its time limit (spec 6.7,
//      item 11). At the time limit it tells the app, so the app marks the
//      alert "answer in VS Code".
//
// The file has no dependencies and runs on Node 20 or later. ACC copies it,
// with its config file permission-hook.json, into the shared Claude settings
// folder or the host's ~/.claude folder (spec 6.7, item 14). The config file
// holds the app's URL, the shared secret, and where the hook runs. The install
// writes those values, so the hook never guesses them (spec 6.7, item 15).
//
// Running `node permission-hook.cjs --check` by hand sends a test request to
// the app and prints the result. The settings page uses it to confirm the host
// install.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const VERSION = 1;
const SECRET_HEADER = 'x-acc-hook-secret';
const API = '/api/hook/v1';

// Claude Code ends the hook at its "timeout" setting of 259200 seconds (spike
// 7). The hook ends itself one minute earlier, so it can tell the app first.
const DEFAULTS = {
  limitSeconds: 259200 - 60,
  tickMs: 2000,
  findMs: 10000,
  connectMs: 5000,
  requestMs: 10000,
  holdSlackMs: 15000,
  reconnectSeconds: 60,
  retryMs: 5000,
  stdinMs: 10000,
};

const MAX_INPUT = 64 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024 * 1024;
const TAIL = 4 * 1024 * 1024;
const MAX_READ = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Fault handling. Nothing may reach stdout or change the exit code.

function quietExit() {
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Config

function readConfig(dir) {
  const file = path.join(dir, 'permission-hook.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.secret !== 'string' || raw.secret.length < 32) return null;
  if (raw.location !== 'container' && raw.location !== 'host') return null;
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !url.hostname) return null;
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  return {
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 80),
    secret: raw.secret,
    location: raw.location,
    limitSeconds: num(raw.limitSeconds, DEFAULTS.limitSeconds),
    tickMs: num(raw.tickMs, DEFAULTS.tickMs),
    findMs: num(raw.findMs, DEFAULTS.findMs),
    connectMs: num(raw.connectMs, DEFAULTS.connectMs),
    requestMs: num(raw.requestMs, DEFAULTS.requestMs),
    holdSlackMs: num(raw.holdSlackMs, DEFAULTS.holdSlackMs),
    reconnectSeconds: num(raw.reconnectSeconds, DEFAULTS.reconnectSeconds),
    retryMs: num(raw.retryMs, DEFAULTS.retryMs),
    stdinMs: num(raw.stdinMs, DEFAULTS.stdinMs),
  };
}

// ---------------------------------------------------------------------------
// HTTP

/**
 * Sends one JSON request to the app. Resolves with { status, body } or null
 * when the app can't be reached, times out, or sends something that is not
 * JSON. It never rejects.
 */
function call(cfg, method, urlPath, body, timeoutMs, signal) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const data = body === undefined ? '' : JSON.stringify(body);
    let req;
    try {
      req = http.request({
        host: cfg.hostname,
        port: cfg.port,
        method,
        path: urlPath,
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
          [SECRET_HEADER]: cfg.secret,
        },
      });
    } catch {
      finish(null);
      return;
    }
    const onAbort = () => {
      req.destroy();
      finish(null);
    };
    const timer = setTimeout(onAbort, timeoutMs);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort);
    }
    req.on('socket', (socket) => {
      // A connection that does not open in time counts as "the app is down".
      const connectTimer = setTimeout(() => {
        if (socket.connecting) onAbort();
      }, cfg.connectMs);
      socket.once('connect', () => clearTimeout(connectTimer));
      socket.once('close', () => clearTimeout(connectTimer));
    });
    req.on('error', () => finish(null));
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_RESPONSE) {
          req.destroy();
          finish(null);
          return;
        }
        chunks.push(c);
      });
      res.on('error', () => finish(null));
      res.on('end', () => {
        try {
          finish({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          finish(null);
        }
      });
    });
    req.end(data);
  });
}

// ---------------------------------------------------------------------------
// Stdin

function readStdin(limitMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => resolve(null), limitMs);
    process.stdin.on('data', (c) => {
      size += c.length;
      if (size > MAX_INPUT) {
        clearTimeout(timer);
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

// ---------------------------------------------------------------------------
// Transcript watch (spec 6.7, item 11.2)
//
// Claude Code does not stop the hook when Dave answers the dialog in VS Code
// (spike 7, item 9). The hook therefore reads the session's transcript. It
// finds the tool call that the dialog is about: the newest tool_use block with
// the event's tool name and input that has no tool_result yet. The dialog has
// closed when a tool_result for that call appears, or when Dave sends a new
// prompt. When no such call turns up within findMs, the hook falls back to a
// looser rule: any new tool_result or prompt after the hook started.

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function isPrompt(entry) {
  if (entry.isMeta || entry.isCompactSummary) return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') return content.trim() !== '';
  if (!Array.isArray(content)) return false;
  return content.some((b) => b && b.type === 'text') && !content.some((b) => b && b.type === 'tool_result');
}

class TranscriptWatch {
  constructor(files, toolName, toolInput, findMs) {
    this.files = files.filter(Boolean).map((p) => ({ path: p, offset: null, rest: '' }));
    this.toolName = toolName;
    this.wanted = canonical(toolInput);
    this.findMs = findMs;
    this.began = Date.now();
    this.open = new Map();
    this.target = null;
    this.mode = this.files.length ? 'finding' : 'none';
    this.closed = false;
    this.initial = true;
  }

  poll() {
    if (this.closed || this.mode === 'none') return this.closed;
    for (const f of this.files) {
      try {
        this.readFile(f);
      } catch {
        // A transcript that can't be read changes nothing.
      }
    }
    this.initial = false;
    if (this.mode === 'finding' && !this.closed) {
      const found = this.findTarget();
      if (found) {
        this.target = found;
        this.mode = 'target';
      } else if (Date.now() - this.began >= this.findMs) {
        this.mode = 'fallback';
      }
    }
    return this.closed;
  }

  readFile(f) {
    const fd = fs.openSync(f.path, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      let start = f.offset;
      let skipFirst = false;
      if (start === null || size < start || size - start > MAX_READ) {
        // The first read, a rewritten file, or a jump too large to read whole.
        start = Math.max(0, size - TAIL);
        skipFirst = start > 0;
        f.rest = '';
      }
      if (size === start) {
        f.offset = start;
        return;
      }
      const buf = Buffer.alloc(size - start);
      let read = 0;
      while (read < buf.length) {
        const n = fs.readSync(fd, buf, read, buf.length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      f.offset = start + read;
      let text = f.rest + buf.subarray(0, read).toString('utf8');
      if (skipFirst) {
        const nl = text.indexOf('\n');
        text = nl === -1 ? '' : text.slice(nl + 1);
      }
      const lines = text.split('\n');
      // A last line without a line end is still being written.
      f.rest = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry && typeof entry === 'object') this.take(entry, !this.initial);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  take(entry, isNew) {
    const content = entry.message && entry.message.content;
    if (entry.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b && b.type === 'tool_use' && typeof b.id === 'string') {
          this.open.set(b.id, { name: b.name, input: canonical(b.input), seq: this.open.size });
        }
      }
      return;
    }
    if (entry.type !== 'user') return;
    if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result')) {
      for (const b of content) {
        if (!b || b.type !== 'tool_result') continue;
        const call = this.open.get(b.tool_use_id);
        // The dialog's call got its result before the hook picked it out.
        if (this.mode === 'finding' && isNew && call && call.name === this.toolName && call.input === this.wanted) this.closed = true;
        this.open.delete(b.tool_use_id);
        if (this.mode === 'target' && b.tool_use_id === this.target) this.closed = true;
        if (this.mode === 'fallback' && isNew) this.closed = true;
      }
      return;
    }
    if (isPrompt(entry)) {
      // A prompt from Dave means no earlier dialog is still open.
      this.open.clear();
      if (this.mode === 'target' || (this.mode === 'fallback' && isNew)) this.closed = true;
    }
  }

  findTarget() {
    let exact = null;
    let byName = null;
    for (const [id, c] of this.open) {
      if (c.name !== this.toolName) continue;
      byName = id;
      if (c.input === this.wanted) exact = id;
    }
    return exact || byName;
  }
}

/** The session transcript, plus the helper's own transcript inside a helper. */
function transcriptFiles(input) {
  const main = typeof input.transcript_path === 'string' && input.transcript_path ? input.transcript_path : null;
  if (!main) return [];
  const files = [main];
  if (typeof input.agent_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(input.agent_id) && typeof input.session_id === 'string') {
    const dir = path.dirname(main);
    files.push(path.join(dir, path.basename(main, '.jsonl'), 'subagents', `agent-${input.agent_id}.jsonl`));
  }
  return files;
}

// ---------------------------------------------------------------------------
// Output

/**
 * Builds the PermissionRequest output from the app's decision (spike 7, item
 * 6). It copies only the fields that Claude Code reads. It never sets
 * onFailure, and it drops any permission update that would write a settings
 * file, because the hook must not change a project's files.
 */
function hookOutput(decision) {
  if (!decision || typeof decision !== 'object') return null;
  let out;
  if (decision.behavior === 'allow') {
    out = { behavior: 'allow' };
    const ui = decision.updatedInput;
    if (ui && typeof ui === 'object' && !Array.isArray(ui)) out.updatedInput = ui;
    if (Array.isArray(decision.updatedPermissions)) {
      const ups = decision.updatedPermissions.filter((u) => u && typeof u === 'object' && u.destination === 'session');
      if (ups.length) out.updatedPermissions = ups;
    }
  } else if (decision.behavior === 'deny') {
    if (typeof decision.message !== 'string' || !decision.message.trim()) return null;
    out = { behavior: 'deny', message: decision.message };
  } else {
    return null;
  }
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: out } };
}

// ---------------------------------------------------------------------------
// Main flow

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function parentAlive(ppid) {
  if (!ppid || ppid <= 1) return true;
  try {
    process.kill(ppid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return Boolean(err && err.code === 'EPERM');
  }
}

let activePrompt = null;

async function release(cfg, promptId, reason) {
  await call(cfg, 'POST', `${API}/prompts/${promptId}/release`, { reason }, Math.min(cfg.requestMs, 3000));
}

async function waitForAnswer(cfg, input) {
  const started = Date.now();
  const startedMono = process.hrtime.bigint();
  const limitMs = cfg.limitSeconds * 1000;
  // The wall clock keeps counting while a laptop sleeps. The monotonic clock
  // keeps counting if the wall clock is set back. The hook ends on whichever
  // reaches the limit first.
  const expired = () => Date.now() - started >= limitMs || Number(process.hrtime.bigint() - startedMono) / 1e6 >= limitMs;
  const ppid = process.ppid;

  const watch = new TranscriptWatch(transcriptFiles(input), input.tool_name, input.tool_input, cfg.findMs);
  watch.poll();

  const opened = await call(
    cfg,
    'POST',
    `${API}/prompts`,
    {
      hookVersion: VERSION,
      location: cfg.location,
      hostname: os.hostname(),
      sessionId: input.session_id,
      cwd: typeof input.cwd === 'string' ? input.cwd : null,
      transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : null,
      toolName: input.tool_name,
      toolInput: input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {},
      permissionSuggestions: Array.isArray(input.permission_suggestions) ? input.permission_suggestions : [],
      permissionMode: typeof input.permission_mode === 'string' ? input.permission_mode : null,
      agentId: typeof input.agent_id === 'string' ? input.agent_id : null,
      agentType: typeof input.agent_type === 'string' ? input.agent_type : null,
    },
    cfg.requestMs,
  );
  if (!opened || opened.status !== 201 || !opened.body || !Number.isInteger(opened.body.promptId)) return null;
  const promptId = opened.body.promptId;
  activePrompt = promptId;
  const holdMs = Number.isFinite(opened.body.holdMs) && opened.body.holdMs > 0 ? opened.body.holdMs : 25000;

  let failingSince = null;
  for (;;) {
    if (watch.poll()) {
      activePrompt = null;
      await release(cfg, promptId, 'closed_elsewhere');
      return null;
    }
    if (expired()) {
      activePrompt = null;
      await release(cfg, promptId, 'time_limit');
      return null;
    }
    if (!parentAlive(ppid)) {
      activePrompt = null;
      await release(cfg, promptId, 'session_ended');
      return null;
    }

    const ac = new AbortController();
    const ticker = setInterval(() => {
      if (watch.poll() || expired() || !parentAlive(ppid)) ac.abort();
    }, cfg.tickMs);
    let res;
    const askedAt = Date.now();
    try {
      res = await call(cfg, 'POST', `${API}/prompts/${promptId}/wait`, {}, holdMs + cfg.holdSlackMs, ac.signal);
    } finally {
      clearInterval(ticker);
    }
    if (ac.signal.aborted) continue;

    if (!res || res.status >= 500) {
      // The app went away or failed. Try again for a short while, so a
      // restart of the app does not lose the prompt, then give up.
      if (failingSince === null) failingSince = Date.now();
      if (Date.now() - failingSince >= cfg.reconnectSeconds * 1000) return null;
      const pause = new AbortController();
      const t2 = setInterval(() => {
        if (watch.poll() || expired() || !parentAlive(ppid)) pause.abort();
      }, cfg.tickMs);
      await sleep(cfg.retryMs, pause.signal);
      clearInterval(t2);
      continue;
    }
    failingSince = null;
    if (res.status !== 200 || !res.body) return null;
    if (res.body.status === 'open') {
      // A server that answers at once with no answer is not asked in a tight loop.
      if (Date.now() - askedAt < 500) await sleep(cfg.tickMs);
      continue;
    }
    if (res.body.status === 'answered') {
      activePrompt = null;
      return hookOutput(res.body.decision);
    }
    // The app closed the prompt some other way.
    activePrompt = null;
    return null;
  }
}

async function runCheck(cfg) {
  const res = await call(
    cfg,
    'POST',
    `${API}/ping`,
    { hookVersion: VERSION, location: cfg.location, hostname: os.hostname(), platform: process.platform, node: process.version },
    cfg.requestMs,
  );
  if (res && res.status === 200 && res.body && res.body.ok) {
    process.stdout.write(`ACC hook check passed. The ${res.body.instance || 'ACC'} instance received the test request.\n`);
    return 0;
  }
  if (res && (res.status === 401 || res.status === 403)) {
    process.stdout.write('ACC hook check failed. The app rejected the secret. Copy permission-hook.json again from the settings page.\n');
    return 1;
  }
  process.stdout.write(`ACC hook check failed. No answer from http://${cfg.hostname}:${cfg.port}. Start ACC and try again.\n`);
  return 1;
}

async function main() {
  if (process.env.ACC_MANAGED === '1') return quietExit();
  const cfg = readConfig(__dirname);
  if (!cfg) return quietExit();

  if (process.argv.includes('--check')) {
    process.exit(await runCheck(cfg));
  }

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      const id = activePrompt;
      if (id === null) return quietExit();
      activePrompt = null;
      const stop = setTimeout(quietExit, 1500);
      release(cfg, id, 'hook_stopped').then(() => {
        clearTimeout(stop);
        quietExit();
      });
    });
  }

  const text = await readStdin(cfg.stdinMs);
  if (text === null) return quietExit();
  const input = JSON.parse(text);
  if (!input || typeof input !== 'object') return quietExit();
  if (input.hook_event_name !== 'PermissionRequest') return quietExit();
  if (typeof input.tool_name !== 'string' || !input.tool_name) return quietExit();
  if (typeof input.session_id !== 'string' || !input.session_id) return quietExit();

  const out = await waitForAnswer(cfg, input);
  if (!out) return quietExit();
  const line = `${JSON.stringify(out)}\n`;
  process.stdout.write(line, () => process.exit(0));
  // Exit even if the write callback never runs.
  setTimeout(() => process.exit(0), 2000).unref();
}

if (require.main === module) {
  process.on('uncaughtException', quietExit);
  process.on('unhandledRejection', quietExit);
  // A broken stdout pipe must not surface as an error either.
  process.stdout.on('error', quietExit);
  main().catch(quietExit);
}

module.exports = { hookOutput, TranscriptWatch, canonical, readConfig, VERSION };
