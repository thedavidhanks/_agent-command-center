// Helpers for the alert and sign-in tests (milestone M4).
import type { Db } from '../../src/server/db/index.js';
import type { ExecOptions, ExecResult, MonitoredRuntime, RuntimeExec, RuntimeSource } from '../../src/server/auth/runtime-exec.js';

let seq = 0;

/** Inserts a bare project row and returns its ID. */
export function insertProject(db: Db, relPath = `p${++seq}`, extra: { gitRemote?: string; containerPath?: string } = {}): number {
  const now = new Date().toISOString();
  const slug = relPath.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + `-${++seq}`;
  const info = db
    .prepare(
      `INSERT INTO projects (slug, name, rel_path, kind, container_path, git_remote, discovered_at, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, 'repo', ?, ?, ?, ?, ?, ?)`,
    )
    .run(slug, relPath, relPath, extra.containerPath ?? `/workspace/${relPath}`, extra.gitRemote ?? null, now, now, now, now);
  return Number(info.lastInsertRowid);
}

export function insertConversation(db: Db, projectId: number): number {
  const now = new Date().toISOString();
  const info = db
    .prepare('INSERT INTO conversations (project_id, created_at, updated_at) VALUES (?, ?, ?)')
    .run(projectId, now, now);
  return Number(info.lastInsertRowid);
}

export function insertPrompt(db: Db, conversationId: number | null, projectId: number | null, kind: 'permission' | 'question'): number {
  const info = db
    .prepare(`INSERT INTO prompts (source, kind, project_id, conversation_id, created_at) VALUES ('acc', ?, ?, ?, ?)`)
    .run(kind, projectId, conversationId, new Date().toISOString());
  return Number(info.lastInsertRowid);
}

export interface ExecCall {
  runtime: string;
  argv: string[];
  opts?: ExecOptions;
}

type Responder = (runtime: MonitoredRuntime, argv: string[]) => ExecResult | Error;

/** A fake RuntimeExec. The responder decides each result. Every call is recorded. */
export class FakeExec implements RuntimeExec {
  calls: ExecCall[] = [];
  constructor(public respond: Responder = () => ok()) {}

  async exec(runtime: MonitoredRuntime, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ runtime: runtime.id, argv, opts });
    const r = this.respond(runtime, argv);
    if (r instanceof Error) throw r;
    return r;
  }

  callsFor(tool: string): ExecCall[] {
    return this.calls.filter((c) => c.argv[0] === tool);
  }
}

export const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
export const fail = (stderr: string, exitCode = 1): ExecResult => ({ exitCode, stdout: '', stderr });
export const missing = (): ExecResult => ({ exitCode: 127, stdout: '', stderr: 'executable file not found in $PATH' });

export class FakeRuntimes implements RuntimeSource {
  constructor(public runtimes: MonitoredRuntime[] = []) {}
  async list(): Promise<MonitoredRuntime[]> {
    return this.runtimes;
  }
}
