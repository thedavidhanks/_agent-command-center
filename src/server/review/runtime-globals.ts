// Reads the global CLAUDE.md and style-examples.md that a runtime actually
// holds (spec section 6.19, item 9.2, milestone M18).
//
// A repo dev container may hold other copies than the host's. When the
// conversation's runtime still runs, the judge reads that runtime's copies
// over docker exec. The read is small and read-only: one `sh` that prints at
// most 30,000 bytes of each file. Claude Code reads the files from
// CLAUDE_CONFIG_DIR, or from ~/.claude without it, so the script looks there
// as the runtime's remote user.
import { randomBytes } from 'node:crypto';
import type { RuntimeHandle } from '../../shared/runtime.js';
import type { CommandResult } from '../runtime/command.js';

export interface RuntimeGlobalFiles {
  claudeMd: string | null;
  styleExamples: string | null;
  /** The container's name. */
  container: string;
}

/** Reads a runtime's global files, or returns null when the runtime is not running or is another container. */
export type RuntimeGlobalFilesReader = (projectId: number, container: string) => Promise<RuntimeGlobalFiles | null>;

export const GLOBAL_FILE_LIMIT = 30_000;

export const GLOBALS_SCRIPT = [
  'd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"',
  'for f in CLAUDE.md style-examples.md; do',
  '  if [ -f "$d/$f" ]; then',
  '    printf \'%s %s present %s\\n\' "$1" "$f" "$(wc -c < "$d/$f" | tr -d \' \')"',
  `    head -c ${GLOBAL_FILE_LIMIT} "$d/$f"`,
  "    printf '\\n'",
  "  else printf '%s %s missing 0\\n' \"$1\" \"$f\"; fi",
  'done',
].join('\n');

/** Splits the script's output into the two files. */
export function parseGlobalsOutput(stdout: string, marker: string): { claudeMd: string | null; styleExamples: string | null } {
  const out: Record<string, string | null> = { 'CLAUDE.md': null, 'style-examples.md': null };
  const header = new RegExp(`^${marker} (CLAUDE\\.md|style-examples\\.md) (present|missing) (\\d+)$`, 'm');
  let rest = stdout;
  let m = header.exec(rest);
  while (m) {
    const after = rest.slice(m.index + m[0].length + 1);
    const next = header.exec(after);
    const body = next ? after.slice(0, next.index) : after;
    if (m[2] === 'present') {
      const size = Number(m[3]);
      const text = body.replace(/\n$/, '');
      out[m[1]!] = size > GLOBAL_FILE_LIMIT ? `${text}\n[... ${size - GLOBAL_FILE_LIMIT} more bytes cut ...]` : text;
    }
    rest = after;
    m = next;
  }
  return { claudeMd: out['CLAUDE.md'] ?? null, styleExamples: out['style-examples.md'] ?? null };
}

export interface RuntimeGlobalsPort {
  getHandle(projectId: number): Promise<RuntimeHandle | null>;
  exec(handle: RuntimeHandle, argv: string[], opts?: { timeoutMs?: number }): Promise<CommandResult>;
}

/** The reader that the context gives the review module. It starts no container. */
export function runtimeGlobalFilesReader(runtime: RuntimeGlobalsPort): RuntimeGlobalFilesReader {
  return async (projectId, container) => {
    const handle = await runtime.getHandle(projectId);
    if (!handle) return null;
    if (handle.containerName !== container && handle.containerId !== container) return null;
    const marker = `@@ACC-${randomBytes(6).toString('hex')}@@`;
    const r = await runtime.exec(handle, ['sh', '-c', GLOBALS_SCRIPT, 'acc-globals', marker], { timeoutMs: 15_000 });
    if (r.code !== 0) return null;
    return { ...parseGlobalsOutput(r.stdout, marker), container: handle.containerName };
  };
}
