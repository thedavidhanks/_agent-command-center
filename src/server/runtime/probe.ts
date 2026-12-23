// Probes a running container for the facts that the runtime handle and the
// capability check need (spec sections 6.4 and 6.6, item 3).
//
// One `docker exec` runs a fixed script as the remote user. Values that vary,
// such as GitHub logins, pass as positional arguments, never inside the
// script text. A GitHub token never leaves the container: the script runs
// `gh auth token` with its output sent to /dev/null and prints only yes or no.
import type { RuntimeArch, RuntimeLibc } from '../../shared/runtime.js';
import type { Docker } from './docker.js';

export const PROBE_SCRIPT = `
echo "arch=$(uname -m 2>/dev/null)"
if ls /lib/ld-musl-* >/dev/null 2>&1; then echo "libc=musl"; else echo "libc=glibc"; fi
echo "home=$HOME"
echo "git=$(git --version 2>/dev/null)"
for t in git gh node python3 sf gcloud npx; do
  if command -v "$t" >/dev/null 2>&1; then echo "tool.$t=1"; else echo "tool.$t=0"; fi
done
if python3 -c 'import json, urllib.request' >/dev/null 2>&1; then echo "python.full=1"; else echo "python.full=0"; fi
b="\${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
if ls -d "$b"/chromium* >/dev/null 2>&1; then echo "playwright=1"; else echo "playwright=0"; fi
for u in "$@"; do
  if command -v gh >/dev/null 2>&1 && gh auth token --hostname github.com --user "$u" >/dev/null 2>&1; then
    echo "ghlogin.$u=1"
  else
    echo "ghlogin.$u=0"
  fi
done
echo "probe=done"
`;

export interface ProbeFacts {
  /** The raw `uname -m` value. */
  machine: string;
  arch: RuntimeArch | null;
  libc: RuntimeLibc;
  home: string;
  /** "2.56.1", or null when git is missing. */
  gitVersion: string | null;
  tools: Record<string, boolean>;
  pythonFull: boolean;
  playwrightBrowser: boolean;
  /** GitHub logins that `gh auth token --user` confirms. */
  ghLogins: Record<string, boolean>;
}

export function archFromMachine(machine: string): RuntimeArch | null {
  if (machine === 'x86_64' || machine === 'amd64') return 'x64';
  if (machine === 'aarch64' || machine === 'arm64') return 'arm64';
  return null;
}

export function parseProbe(stdout: string): ProbeFacts {
  const kv = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  if (kv.get('probe') !== 'done') throw new Error('The container probe did not finish.');
  const machine = kv.get('arch') ?? '';
  const gitRaw = kv.get('git') ?? '';
  const gitMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(gitRaw);
  const tools: Record<string, boolean> = {};
  const ghLogins: Record<string, boolean> = {};
  for (const [k, v] of kv) {
    if (k.startsWith('tool.')) tools[k.slice(5)] = v === '1';
    if (k.startsWith('ghlogin.')) ghLogins[k.slice(8)] = v === '1';
  }
  return {
    machine,
    arch: archFromMachine(machine),
    libc: kv.get('libc') === 'musl' ? 'musl' : 'glibc',
    home: kv.get('home') ?? '',
    gitVersion: gitMatch ? gitMatch[1]! : null,
    tools,
    pythonFull: kv.get('python.full') === '1',
    playwrightBrowser: kv.get('playwright') === '1',
    ghLogins,
  };
}

/** Runs the probe as `user` in a running container. */
export async function probeContainer(docker: Docker, container: string, user: string, ghLogins: string[]): Promise<ProbeFacts> {
  const r = await docker.exec(container, ['sh', '-c', PROBE_SCRIPT, 'acc-probe', ...ghLogins], { user, timeoutMs: 60_000 });
  if (r.code !== 0 && !r.stdout.includes('probe=done')) {
    throw new Error(`The container probe failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  }
  return parseProbe(r.stdout);
}

/** Reads the global CLAUDE.md that Claude in the container would read, or null when it has none. */
export async function readContainerClaudeMd(docker: Docker, container: string, user: string): Promise<string | null> {
  const r = await docker.exec(container, ['sh', '-c', 'cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/CLAUDE.md"'], { user, timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout : null;
}

/**
 * Whether VS Code is attached to a container. VS Code runs its server inside
 * the container, so its processes show up in /proc. Any error counts as
 * attached, because stopping an attached container would cut Dave off.
 */
export async function isVsCodeAttached(docker: Docker, container: string): Promise<boolean> {
  // The brackets keep the pattern from matching this script's own command line.
  const script = `for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < "$f" 2>/dev/null; echo; done | grep -E -q 'vscode[-]server|[.]vscode[-]remote|vscode[-]remote[-]containers' && echo attached || echo free`;
  const r = await docker.exec(container, ['sh', '-c', script], { timeoutMs: 20_000 });
  if (r.code !== 0) return true;
  return !r.stdout.includes('free');
}

/**
 * Makes git trust the workspace folder when ownership blocks it (spec 6.4,
 * item 5). Returns true when ACC added a safe.directory entry.
 */
export async function ensureGitSafeDirectory(docker: Docker, container: string, user: string, folder: string): Promise<boolean> {
  const check = await docker.exec(container, ['git', '-C', folder, 'rev-parse', '--git-dir'], { user, timeoutMs: 30_000 });
  if (check.code === 0) return false;
  if (!/dubious ownership|safe\.directory/i.test(check.stderr)) return false;
  const add = await docker.exec(container, ['git', 'config', '--global', '--add', 'safe.directory', folder], { user, timeoutMs: 30_000 });
  return add.code === 0;
}
