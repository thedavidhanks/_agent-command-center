// Reads the git state that the baseline check needs (spec section 6.7, item
// 18). The check runs inside the project's container, where the agent's
// command would run.
import type { DockerClient } from './docker.js';
import type { RuntimeHandle } from './runtime-port.js';

export interface RepoState {
  currentBranch: string | null;
  /** Such as `origin/main`. */
  upstream: string | null;
  /** Such as `main`. */
  defaultBranch: string | null;
  /** The `target-org` in `.sf/config.json`, when the folder has one. */
  salesforceDefaultTarget: string | null;
}

export type RepoStateReader = (handle: RuntimeHandle, cwd: string) => Promise<RepoState>;

export const EMPTY_REPO_STATE: RepoState = { currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null };

// `safe.directory` avoids git's ownership check on bind mounts. Every value
// prints as `key=value` on its own line, empty when unknown.
const SCRIPT = [
  'cd "$1" 2>/dev/null || exit 0',
  "g() { git -c safe.directory='*' \"$@\" 2>/dev/null; }",
  'echo "branch=$(g symbolic-ref --short -q HEAD)"',
  `echo "upstream=$(g rev-parse --abbrev-ref --symbolic-full-name '@{u}')"`,
  'echo "default=$(g symbolic-ref --short -q refs/remotes/origin/HEAD)"',
  'if [ -f .sf/config.json ]; then echo "sf=$(sed -n \'s/.*"target-org"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' .sf/config.json | head -n 1)"; fi',
].join('\n');

export function parseRepoState(stdout: string): RepoState {
  const values = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const v = (k: string) => {
    const x = values.get(k);
    return x ? x : null;
  };
  const def = v('default');
  return {
    currentBranch: v('branch'),
    upstream: v('upstream'),
    defaultBranch: def ? def.slice(def.indexOf('/') + 1) : null,
    salesforceDefaultTarget: v('sf'),
  };
}

export function dockerRepoStateReader(docker: DockerClient): RepoStateReader {
  return async (handle, cwd) => {
    try {
      const r = await docker.exec(handle.container, ['sh', '-c', SCRIPT, 'acc-repo-state', cwd], {
        user: handle.remoteUser,
        timeoutMs: 15_000,
      });
      return parseRepoState(r.stdout);
    } catch {
      return EMPTY_REPO_STATE;
    }
  };
}
