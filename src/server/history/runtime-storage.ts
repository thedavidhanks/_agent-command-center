// Claude's conversation storage inside a runtime container (spec section 6.15,
// items 3, 3a, and 9).
//
// ACC never writes the host's records or the claude-code-config volume from
// its own container. Every read and write here runs inside the runtime as the
// runtime's remote user, through `docker exec`. A repo dev container may keep
// its Claude storage somewhere else, so ACC asks the container for the folder.
//
// Each shell script takes its values as positional arguments ("$1", "$2"), so
// no value is ever pasted into the script text.
import path from 'node:path';
import { encodeRecordFolderName } from '../claude-records.js';
import type { DockerClient, ExecResult } from '../sessions/docker.js';
import type { RuntimeHandle } from '../sessions/runtime-port.js';
import { isSessionId } from './records.js';

/** Runs one command inside the runtime. */
export type RuntimeShell = (argv: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<ExecResult>;

/** A shell that runs in the runtime's container as its remote user, in its project folder. */
export function dockerShell(docker: DockerClient, handle: RuntimeHandle): RuntimeShell {
  return (argv, opts = {}) =>
    docker.exec(handle.container, argv, {
      user: handle.remoteUser,
      workdir: handle.workdir,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
}

export interface RuntimeRecordStat {
  sizeBytes: number;
  /** Seconds since the record last changed, by the container's own clock. */
  ageSeconds: number;
}

export class RuntimeStorageError extends Error {}

function check(r: ExecResult, what: string): string {
  if (r.code !== 0) throw new RuntimeStorageError(`${what} failed in the runtime: ${r.stderr.trim() || `exit code ${r.code}`}`);
  return r.stdout;
}

/** Reads and writes Claude records inside one runtime. */
export class RuntimeClaudeStorage {
  private dir: string | null = null;

  constructor(private readonly sh: RuntimeShell) {}

  /** The runtime's Claude projects folder, such as `/home/vscode/.claude/projects`. */
  async projectsDir(): Promise<string> {
    if (this.dir) return this.dir;
    const out = check(await this.sh(['sh', '-c', 'printf "%s" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"']), 'Finding the Claude folder');
    const dir = path.posix.normalize(out.trim()).replace(/\/+$/, '');
    if (!dir.startsWith('/')) throw new RuntimeStorageError(`The runtime reported an unusable Claude folder: "${dir}"`);
    this.dir = dir;
    return dir;
  }

  /** The record folder for a working folder in the runtime (spec section 6.2, item 4). */
  async folderFor(cwd: string): Promise<string> {
    return path.posix.join(await this.projectsDir(), encodeRecordFolderName(cwd));
  }

  /** Every record file in the runtime with this session ID. Claude names the file after the ID. */
  async findSession(sessionId: string): Promise<string[]> {
    if (!isSessionId(sessionId)) throw new RuntimeStorageError('The session ID has an unexpected form.');
    const dir = await this.projectsDir();
    const out = check(
      await this.sh(['sh', '-c', 'for f in "$1"/*/"$2".jsonl; do if [ -f "$f" ]; then printf "%s\\n" "$f"; fi; done; exit 0', 'sh', dir, sessionId]),
      'Looking for the record',
    );
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  /** The record's size and age, or null when the file is missing. */
  async stat(file: string): Promise<RuntimeRecordStat | null> {
    const out = check(
      await this.sh(['sh', '-c', 'if [ -f "$1" ]; then wc -c < "$1"; stat -c %Y "$1"; date +%s; else echo missing; fi', 'sh', file]),
      'Reading the record size',
    );
    const parts = out.trim().split(/\s+/);
    if (parts[0] === 'missing') return null;
    const [size, mtime, now] = parts.map(Number);
    if (![size, mtime, now].every((n) => Number.isFinite(n))) throw new RuntimeStorageError(`The runtime gave an unexpected answer: "${out.trim()}"`);
    return { sizeBytes: size!, ageSeconds: Math.max(0, now! - mtime!) };
  }

  /** The record's bytes from `offset` to its end. */
  async readFrom(file: string, offset: number): Promise<string> {
    const start = Math.max(0, Math.floor(offset)) + 1;
    return check(await this.sh(['tail', '-c', `+${start}`, '--', file], { timeoutMs: 120_000 }), 'Reading the record');
  }

  /**
   * Writes a record into the runtime's Claude storage and returns its path.
   *
   * 1. The first exec writes a temporary file from stdin.
   * 2. The proxy may drop that exec's exit code, so a second exec checks the
   *    byte count before it renames the file into place.
   * 3. An existing file with the same name is never replaced.
   */
  async writeRecord(folder: string, sessionId: string, content: string): Promise<string> {
    if (!isSessionId(sessionId)) throw new RuntimeStorageError('The session ID has an unexpected form.');
    const root = await this.projectsDir();
    if (path.posix.dirname(folder) !== root) throw new RuntimeStorageError('The record folder is outside the Claude projects folder.');
    const target = path.posix.join(folder, `${sessionId}.jsonl`);
    const tmp = path.posix.join(folder, `.${sessionId}.acc-import-${process.pid}-${Date.now()}`);
    const bytes = Buffer.byteLength(content, 'utf8');
    await this.sh(['sh', '-c', 'mkdir -p "$1" && cat > "$2"', 'sh', folder, tmp], { input: content, timeoutMs: 120_000 });
    const r = await this.sh([
      'sh',
      '-c',
      'n=$(wc -c < "$1" 2>/dev/null || echo -1); if [ "$n" != "$3" ]; then rm -f "$1"; echo "wrote $n of $3 bytes" >&2; exit 3; fi; ' +
        'if [ -e "$2" ]; then rm -f "$1"; echo "exists" >&2; exit 4; fi; mv "$1" "$2"',
      'sh',
      tmp,
      target,
      String(bytes),
    ]);
    if (r.code === 4) throw new RuntimeStorageError(`The runtime already holds a record at ${target}.`);
    check(r, 'Writing the record');
    return target;
  }

  /** True when the runtime has a `claude` command on its PATH. */
  async hasClaudeCommand(): Promise<boolean> {
    const r = await this.sh(['sh', '-c', 'command -v claude >/dev/null 2>&1']);
    return r.code === 0;
  }
}
