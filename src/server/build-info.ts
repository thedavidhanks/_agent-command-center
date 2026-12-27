// The version and commit that the About section shows (spec section 6.16,
// item 7). A built server reads dist/build-info.json, which
// scripts/build-info.mjs writes during `npm run build`. The server under
// `tsx` runs from src/, so it asks git for the checked-out commit instead.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface BuildInfo {
  version: string;
  /** The full commit hash, or null when it is not known. */
  commit: string | null;
  /** The commit's date as ISO 8601, or null when it is not known. */
  commitDate: string | null;
  /** When the build ran, or null for a server that runs from source. */
  builtAt: string | null;
}

function packageRoot(start: string): string {
  let dir = start;
  while (!existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
  return dir;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** Reads the build info. `fromDist` says whether this server is the built one. */
export function loadBuildInfo(opts: { here?: string; fromDist?: boolean } = {}): BuildInfo {
  const here = opts.here ?? import.meta.dirname;
  const root = packageRoot(here);
  let version = 'unknown';
  try {
    version = str((JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown }).version) ?? version;
  } catch {
    // Keep "unknown".
  }

  const fromDist = opts.fromDist ?? here.split(path.sep).includes('dist');
  if (fromDist) {
    try {
      const raw = JSON.parse(readFileSync(path.join(root, 'dist', 'build-info.json'), 'utf8')) as Record<string, unknown>;
      return { version: str(raw.version) ?? version, commit: str(raw.commit), commitDate: str(raw.commitDate), builtAt: str(raw.builtAt) };
    } catch {
      return { version, commit: null, commitDate: null, builtAt: null };
    }
  }

  try {
    const out = execFileSync('git', ['log', '-1', '--format=%H%n%cI'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const [commit, commitDate] = out.trim().split('\n');
    return { version, commit: str(commit), commitDate: str(commitDate), builtAt: null };
  } catch {
    return { version, commit: null, commitDate: null, builtAt: null };
  }
}
