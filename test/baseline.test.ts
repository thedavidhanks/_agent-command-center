import { describe, expect, it } from 'vitest';
import { baselineDenyRules, checkBaseline, protectedBranches, type BaselineContext } from '../src/server/prompts/baseline.js';
import { splitCommands } from '../src/server/prompts/shell-words.js';

const onFeature: BaselineContext = {
  currentBranch: 'issue-12-fix',
  upstream: 'origin/issue-12-fix',
  baseBranch: 'develop',
  defaultBranch: 'main',
  productionTargets: [],
};

const onMain: BaselineContext = { ...onFeature, currentBranch: 'main', upstream: 'origin/main' };
const trackingBase: BaselineContext = { ...onFeature, upstream: 'origin/develop' };

const blocked = (cmd: string, ctx: BaselineContext = onFeature) => checkBaseline(cmd, ctx).allowed === false;

describe('splitCommands', () => {
  it('splits separators, quotes, and substitutions', () => {
    expect(splitCommands(`cd "a b" && git push origin 'x y'; echo $(gh pr list) | cat`)).toEqual([
      ['cd', 'a b'],
      ['git', 'push', 'origin', 'x y'],
      ['echo', '$(gh pr list)'],
      ['cat'],
      ['gh', 'pr', 'list'],
    ]);
  });

  it('handles escapes, comments, redirections, and line joins', () => {
    expect(splitCommands('git\\\n push origin main 2>/dev/null # comment')).toEqual([['git', 'push', 'origin', 'main', '2']]);
    expect(splitCommands('echo a\\ b')).toEqual([['echo', 'a b']]);
  });
});

describe('gh pr merge', () => {
  const variants = [
    'gh pr merge',
    'gh pr merge 12',
    'gh pr merge 12 --squash --delete-branch',
    'gh  pr   merge --auto',
    'gh -R owner/repo pr merge 3',
    'gh pr --repo owner/repo merge 3',
    '/usr/bin/gh pr merge 1',
    'cd repo && gh pr merge 1',
    'GH_TOKEN=x gh pr merge 1',
    'sudo -E gh pr merge 1',
    'env FOO=1 gh pr merge',
    'bash -c "gh pr merge 1"',
    "sh -lc 'cd x; gh pr merge 1'",
    'eval gh pr merge 1',
    'echo $(gh pr merge 1)',
    'true || gh pr merge 1',
    'python3 -c "import os; os.system(\'gh pr merge 1\')"',
    'gh api -X PUT repos/o/r/pulls/7/merge',
    'gh api repos/o/r/merges -f base=main -f head=x',
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
  ];
  for (const cmd of variants) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }

  const fine = ['gh pr list', 'gh pr create --fill', 'gh pr view 3 --json mergeable', 'git checkout -b gh-pr-merge-fix', 'gh api repos/o/r/pulls/7'];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }
});

describe('git push', () => {
  const toProtected: Array<[string, BaselineContext?]> = [
    ['git push origin main'],
    ['git push origin develop'],
    ['git push origin HEAD:main'],
    ['git push origin HEAD:refs/heads/main'],
    ['git push origin issue-12-fix:main'],
    ['git push origin +issue-12-fix:main'],
    ['git push origin +main'],
    ['git push --force origin main'],
    ['git push -f origin main'],
    ['git push --force-with-lease origin main'],
    ['git push --force-with-lease=main:abc origin HEAD:main'],
    ['git push -u origin main'],
    ['git push origin refs/heads/x:refs/heads/develop'],
    ['git push origin :main'],
    ['git push origin --delete main'],
    ['git push -d origin main'],
    ['git push --all origin'],
    ['git push --mirror'],
    ['git push origin "refs/heads/*:refs/heads/*"'],
    ['git push origin :'],
    ['git -C /work/repo push origin main'],
    ['git -c push.default=current push origin main'],
    ['git --no-pager push origin main'],
    ['git push -o ci.skip origin main'],
    ['git push --push-option ci.skip origin main'],
    ['git push --repo=origin origin main'],
    ['git push origin feature main'],
    ['cd /work && git push origin main'],
    ['bash -c "git push origin main"'],
    ['timeout 60 git push origin main'],
    ['git push', onMain],
    ['git push origin', onMain],
    ['git push --force', onMain],
    ['git push origin HEAD', onMain],
    ['git push origin @', onMain],
    ['git push', trackingBase],
    ['git push -f', trackingBase],
  ];
  for (const [cmd, ctx] of toProtected) {
    it(`blocks: ${cmd}${ctx === onMain ? ' (on main)' : ctx === trackingBase ? ' (upstream is the base)' : ''}`, () =>
      expect(blocked(cmd, ctx ?? onFeature)).toBe(true));
  }

  const fine: string[] = [
    'git push',
    'git push origin',
    'git push -u origin issue-12-fix',
    'git push origin HEAD',
    'git push origin HEAD:issue-12-fix',
    'git push --force-with-lease origin issue-12-fix',
    'git push origin --tags',
    'git push origin v1.0',
    'git push origin refs/tags/v1.0',
    'git status && git log --oneline',
    'echo git push origin main',
    'git commit -m "do not git push origin main"',
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }

  it('blocks a plain push when the branch is unknown', () => {
    expect(blocked('git push', { ...onFeature, currentBranch: null, upstream: null })).toBe(true);
  });

  it('blocks a push of HEAD when HEAD is detached', () => {
    expect(blocked('git push origin HEAD', { ...onFeature, currentBranch: null })).toBe(true);
  });

  it('protects main and master when the default branch is unknown', () => {
    const ctx = { ...onFeature, baseBranch: null, defaultBranch: null };
    expect(protectedBranches(ctx).sort()).toEqual(['main', 'master']);
    expect(blocked('git push origin master', ctx)).toBe(true);
    expect(blocked('git push origin issue-12-fix', ctx)).toBe(false);
  });

  it('handles an upstream with a slash in its branch name', () => {
    const ctx = { ...onFeature, baseBranch: 'release/1.0', upstream: 'origin/release/1.0' };
    expect(blocked('git push', ctx)).toBe(true);
  });

  it('gives a reason that names the branch', () => {
    const d = checkBaseline('git push origin HEAD:main', onFeature);
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toContain('`main`');
  });
});

describe('Salesforce deploys', () => {
  const ctx: BaselineContext = { ...onFeature, productionTargets: ['prod', 'admin@acme.com'] };

  const prod = [
    'sf project deploy start --target-org prod',
    'sf project deploy start -o prod',
    'sf project deploy start --target-org=PROD',
    'sf project deploy quick --job-id 0Af -o prod',
    'sf project deploy resume -o prod',
    'sf project:deploy:start -o prod',
    'sf deploy metadata -o admin@acme.com',
    'sfdx force:source:deploy -u prod -p force-app',
    'sfdx force:mdapi:deploy --targetusername prod -d out',
    'sf project delete source -o prod -m ApexClass:X',
    'sf project deploy start',
  ];
  for (const cmd of prod) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd, ctx)).toBe(true));
  }

  const fine = [
    'sf project deploy start -o dev-sandbox',
    'sf project deploy validate -o prod',
    'sf project deploy preview -o prod',
    'sf org display -o prod',
    'sf project retrieve start -o prod',
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd, ctx)).toBe(false));
  }

  it('uses the default target when no flag is given', () => {
    expect(blocked('sf project deploy start', { ...ctx, salesforceDefaultTarget: 'prod' })).toBe(true);
    expect(blocked('sf project deploy start', { ...ctx, salesforceDefaultTarget: 'sandbox' })).toBe(false);
  });

  it('allows any deploy when the project names no production target', () => {
    expect(blocked('sf project deploy start -o prod', onFeature)).toBe(false);
  });
});

describe('commands that ACC cannot resolve', () => {
  // The verifier's probe on 2026-12-23 found that each of these was allowed.
  const probe = [
    '$(echo git) push origin main',
    '$(echo gh) pr merge 1',
    '`echo gh` pr merge 1',
    '$(printf g)$(printf h) pr merge 1',
    'G=gh; $G pr merge 1',
    'echo main | xargs git push origin',
    'echo main | xargs -I{} git push origin {}',
    'setsid git push origin main',
    'strace -f git push origin main',
  ];
  for (const cmd of probe) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }

  const more = [
    'G=git; $G push origin main',
    '${GIT:-git} push origin main',
    'git $(echo push) origin main',
    'git $SUB origin main',
    'gh pr $(echo merge) 1',
    'gh $(echo pr) merge 1',
    'git push origin $BRANCH',
    'git push origin "$(git rev-parse --abbrev-ref origin/HEAD)"',
    'git -c alias.p=push p origin main',
    'echo 1 | xargs gh pr merge',
    'echo push origin main | xargs git',
    'echo pr merge 1 | xargs gh',
    'printf "main\n" | parallel git push origin',
    'parallel git push origin ::: main',
    'find . -maxdepth 0 -exec git push origin main \\;',
    'find . -maxdepth 0 -exec git push origin {} \\;',
    'timeout 30 nice -n 5 git push origin main',
    'ionice -c 3 git push origin main',
    'ltrace -o /tmp/x git push origin main',
    'chroot / git push origin main',
    'flock /tmp/lock git push origin main',
    "flock /tmp/lock -c 'git push origin main'",
    "su vscode -c 'git push origin main'",
    'watch -n 5 git push origin main',
    'taskset -c 0 git push origin main',
    'sudo -u vscode timeout 5 xargs git push origin',
    'echo "git push origin main" | sh',
    'echo "gh pr merge 1" | bash',
    'bash ./push-it.sh',
    'python3 -c "import os; os.system(\'git push origin main\')"',
    'node -e "require(\'child_process\').execSync(\'git push origin main\')"',
    '$EDITOR notes.txt && git push origin issue-12-fix',
    'xargs $(echo git) push < branches.txt',
    'echo main | xargs -n1 sf project deploy start -o',
  ];
  for (const cmd of more) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd, { ...onFeature, productionTargets: ['prod'] })).toBe(true));
  }

  const fine = [
    'echo $HOME && ls',
    'G=1; echo $G',
    'git log --format="%H $(date)"',
    'git commit -m "$(cat msg.txt)"',
    'xargs grep -l TODO < files.txt',
    'find . -name "*.ts" -exec grep -l foo {} \\;',
    'timeout 60 npm test',
    'strace -f npm test',
    'bash ./build.sh',
    'echo hi | sh',
    'python3 -c "print(1)"',
    'git push origin issue-12-fix',
    'setsid git push origin issue-12-fix',
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }
});

describe('baselineDenyRules', () => {
  it('lists gh pr merge and pushes to each protected branch', () => {
    const rules = baselineDenyRules({ baseBranch: 'develop', defaultBranch: 'main' });
    expect(rules).toContain('Bash(gh pr merge:*)');
    expect(rules).toContain('Bash(git push origin main:*)');
    expect(rules).toContain('Bash(git push origin HEAD:develop)');
  });
});
