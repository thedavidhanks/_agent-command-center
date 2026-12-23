// Synthetic Claude conversation records for the history tests (milestone M11).
// Nothing here comes from a real conversation.
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RuntimeShell } from '../../src/server/history/runtime-storage.js';

export interface SyntheticTurn {
  user: string;
  assistant: string;
}

export interface SyntheticRecordOptions {
  sessionId: string;
  cwd: string;
  turns: SyntheticTurn[];
  entrypoint?: string;
  title?: string;
  /** Prepends an IDE block and a meta line before the first prompt. */
  ideNoise?: boolean;
  /** Adds a tool call and its result after the first prompt. */
  toolCall?: boolean;
  /** Adds a helper (sidechain) line, which imports must skip. */
  sidechain?: boolean;
  startedAt?: Date;
}

/** Builds the lines of a record in Claude Code's .jsonl form. */
export function recordLines(o: SyntheticRecordOptions, parentStart: string | null = null): string[] {
  const lines: object[] = [];
  const base = { sessionId: o.sessionId, cwd: o.cwd, version: '2.1.357', gitBranch: '', entrypoint: o.entrypoint ?? 'cli', userType: 'external', isSidechain: false };
  let t = (o.startedAt ?? new Date('2026-12-01T10:00:00Z')).getTime();
  const ts = () => new Date((t += 1000)).toISOString();
  let parent = parentStart;
  let n = 0;
  const uuid = () => `${o.sessionId.slice(0, 8)}-0000-4000-8000-${String(++n + (parentStart ? 500 : 0)).padStart(12, '0')}`;
  if (!parentStart) lines.push({ type: 'queue-operation', operation: 'enqueue', sessionId: o.sessionId, timestamp: ts() });
  if (o.ideNoise && !parentStart) {
    const u = uuid();
    lines.push({ ...base, type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: local command output follows.' }, uuid: u, parentUuid: parent, timestamp: ts() });
    parent = u;
  }
  o.turns.forEach((turn, i) => {
    const u = uuid();
    const content =
      o.ideNoise && i === 0 && !parentStart
        ? [
            { type: 'text', text: '<ide_opened_file>The user opened src/app.ts in the IDE.</ide_opened_file>' },
            { type: 'text', text: turn.user },
          ]
        : turn.user;
    lines.push({ ...base, type: 'user', message: { role: 'user', content }, uuid: u, parentUuid: parent, timestamp: ts() });
    parent = u;
    if (o.toolCall && i === 0) {
      const a = uuid();
      lines.push({
        ...base,
        type: 'assistant',
        message: { id: `msg_${a}`, role: 'assistant', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'README.md' } }] },
        uuid: a,
        parentUuid: parent,
        timestamp: ts(),
      });
      const r = uuid();
      lines.push({
        ...base,
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '# Readme' }] },
        toolUseResult: { type: 'text', file: { filePath: 'README.md', content: '# Readme' } },
        uuid: r,
        parentUuid: a,
        timestamp: ts(),
      });
      parent = r;
    }
    if (o.sidechain && i === 0) {
      lines.push({ ...base, isSidechain: true, type: 'user', message: { role: 'user', content: 'helper prompt' }, uuid: uuid(), parentUuid: null, timestamp: ts() });
    }
    const a = uuid();
    lines.push({
      ...base,
      type: 'assistant',
      message: { id: `msg_${a}`, role: 'assistant', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: turn.assistant }], usage: { input_tokens: 10, output_tokens: 3 } },
      uuid: a,
      parentUuid: parent,
      timestamp: ts(),
    });
    parent = a;
  });
  if (o.title && !parentStart) lines.push({ type: 'ai-title', aiTitle: o.title, sessionId: o.sessionId });
  return lines.map((l) => JSON.stringify(l));
}

/** Writes a record file into `<root>/<folder>/<sessionId>.jsonl` and sets its time. */
export function writeRecord(root: string, folder: string, o: SyntheticRecordOptions, mtime?: Date): string {
  const dir = path.join(root, folder);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${o.sessionId}.jsonl`);
  writeFileSync(file, recordLines(o).join('\n') + '\n');
  const when = mtime ?? new Date(Date.now() - 3 * 3600_000);
  utimesSync(file, when, when);
  return file;
}

/** Appends turns to a record, as a later `claude --resume` would. */
export function appendTurns(file: string, o: SyntheticRecordOptions, mtime?: Date): void {
  appendFileSync(file, recordLines(o, 'resumed-parent').join('\n') + '\n');
  if (mtime) utimesSync(file, mtime, mtime);
}

export function setMtime(file: string, when: Date): void {
  utimesSync(file, when, when);
}

/**
 * A RuntimeShell that runs the real storage scripts on this machine. The
 * runtime's Claude folder is `<claudeConfigDir>`, so tests never touch a real
 * container or the claude-code-config volume.
 */
export function localShell(claudeConfigDir: string, calls: string[][] = []): RuntimeShell {
  return (argv, opts = {}) =>
    new Promise((resolve) => {
      calls.push(argv);
      const child = execFile(
        argv[0]!,
        argv.slice(1),
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.dirname(claudeConfigDir), CLAUDE_CONFIG_DIR: claudeConfigDir }, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
      if (opts.input !== undefined) child.stdin?.end(opts.input);
      else child.stdin?.end();
    });
}
