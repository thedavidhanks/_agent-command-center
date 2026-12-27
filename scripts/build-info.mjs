// Writes dist/build-info.json, which the About section on the settings page
// reads (spec section 6.16, item 7). It records the app version from
// package.json and the commit that the build came from.
//
// The commit comes from ACC_BUILD_COMMIT and ACC_BUILD_COMMIT_DATE when they
// are set. The daily image sets them, because its build context holds no git
// repo (deploy/Dockerfile). Otherwise it asks git. When neither gives an
// answer, the commit fields stay null, and the build still succeeds.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));

function fromGit() {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%H%n%cI'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [commit, commitDate] = out.trim().split('\n');
    return { commit: commit || null, commitDate: commitDate || null };
  } catch {
    return { commit: null, commitDate: null };
  }
}

const envCommit = process.env.ACC_BUILD_COMMIT?.trim();
const { commit, commitDate } = envCommit
  ? { commit: envCommit, commitDate: process.env.ACC_BUILD_COMMIT_DATE?.trim() || null }
  : fromGit();

const info = { version: pkg.version, commit, commitDate, builtAt: new Date().toISOString() };
mkdirSync(new URL('dist/', root), { recursive: true });
writeFileSync(new URL('dist/build-info.json', root), `${JSON.stringify(info, null, 2)}\n`);
console.log(`build-info: ${info.version} ${commit ?? '(no commit)'}`);
