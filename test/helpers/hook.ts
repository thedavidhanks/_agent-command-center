// Helpers for the outside-session hook tests (milestone M10).
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hookSourcePath } from '../../src/server/hook/install.js';

export const SECRET = 'a'.repeat(64);

/** Copies the hook program into a temp folder and writes its config next to it. */
export function placeHook(config: Record<string, unknown>, dir = mkdtempSync(path.join(os.tmpdir(), 'acc-hook-'))): string {
  mkdirSync(dir, { recursive: true });
  copyFileSync(hookSourcePath(), path.join(dir, 'permission-hook.cjs'));
  writeFileSync(path.join(dir, 'permission-hook.json'), JSON.stringify({ secret: SECRET, location: 'host', instance: 'test', ...config }));
  return dir;
}

export interface HookRun {
  child: ChildProcess;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number }>;
}

/** Runs the hook as Claude Code does: one JSON object on stdin, then stdin closes. */
export function runHook(dir: string, stdin: string, opts: { env?: Record<string, string>; args?: string[] } = {}): HookRun {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', ...opts.env };
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(dir, 'permission-hook.cjs'), ...(opts.args ?? [])], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
  child.stdin!.on('error', () => {});
  child.stdin!.end(stdin);
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - started }));
  });
  return { child, done };
}

export function permissionInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: 'f45ed7c1-0000-4000-8000-000000000001',
    transcript_path: '/nonexistent/transcript.jsonl',
    cwd: '/work',
    prompt_id: '9260ff84-0000-4000-8000-000000000002',
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'touch allowed.txt' },
    permission_suggestions: [{ type: 'addDirectories', directories: ['/work'], destination: 'session' }],
    ...over,
  };
}

export interface StubRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export type StubHandler = (req: StubRequest, res: http.ServerResponse) => void;

/** A tiny HTTP server that stands in for the app. */
export async function stubApp(handler: StubHandler): Promise<{ port: number; requests: StubRequest[]; close(): Promise<void> }> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      let body: unknown = null;
      try {
        body = data ? JSON.parse(data) : null;
      } catch {
        body = data;
      }
      const r = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      requests.push(r);
      handler(r, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A port with nothing listening on it. */
export async function deadPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}
