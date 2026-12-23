import { describe, expect, it } from 'vitest';
import { baselineDenyRules, checkBaseline, expandBraces, protectedBranches, type BaselineContext } from '../src/server/prompts/baseline.js';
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

  it('finds the command after a shell keyword', () => {
    expect(splitCommands('if true; then git push origin main; fi')).toEqual([['true'], ['git', 'push', 'origin', 'main']]);
    expect(splitCommands('for b in main; do git push origin $b; done')).toEqual([['git', 'push', 'origin', '$b']]);
    expect(splitCommands('while true; do git push; break; done')).toEqual([['true'], ['git', 'push'], ['break']]);
    expect(splitCommands('! git push')).toEqual([['git', 'push']]);
    expect(splitCommands('case $x in main) git push;; esac')).toEqual([['git', 'push']]);
    // A quoted keyword or a keyword after the first word is an ordinary word.
    expect(splitCommands("'if' x; echo then do")).toEqual([['if', 'x'], ['echo', 'then', 'do']]);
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

describe('expandBraces', () => {
  it('expands lists and sequences', () => {
    expect(expandBraces('{main,x}')).toEqual(['main', 'x']);
    expect(expandBraces('refs/heads/{ma,de}in')).toEqual(['refs/heads/main', 'refs/heads/dein']);
    expect(expandBraces('v{1..3}')).toEqual(['v1', 'v2', 'v3']);
    expect(expandBraces('{a,{b,c}}')).toEqual(['a', 'b', 'c']);
    expect(expandBraces('{x}')).toEqual(['{x}']);
    expect(expandBraces('{1..1000}')).toBeNull();
  });
});

describe('the verifier probe of 2026-12-23, second round', () => {
  const probe = [
    // Raw HTTP clients.
    'curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge',
    'curl -H "Authorization: token $GH_TOKEN" -X PUT https://api.github.com/repos/o/r/pulls/1/merge',
    'wget --method=PUT https://api.github.com/repos/o/r/pulls/1/merge',
    // Shell keywords.
    'if true; then git push origin main; fi',
    'for b in main; do git push origin $b; done',
    'while true; do git push origin main; break; done',
    // Brace expansion.
    'git push origin {main,x}',
    // Aliases.
    "gh alias set m 'pr merge'",
    "gh alias set --shell p 'git push origin main'",
    'gh alias import aliases.yml',
    'git config alias.p push',
    "git config --global alias.p '!git push origin main'",
    'git config set alias.p push',
  ];
  for (const cmd of probe) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }
});

describe('the GitHub API in any client', () => {
  const variants = [
    // The raw text backstop catches the merge paths and mutations in any program.
    'curl -XPUT -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/repos/o/r/pulls/9/merge',
    'curl --request PUT https://api.github.com/repos/o/r/pulls/9/merge',
    `curl -X POST https://api.github.com/repos/o/r/merges -d '{"base":"main","head":"x"}'`,
    'http PUT api.github.com/repos/o/r/pulls/1/merge "Authorization:token $GH_TOKEN"',
    'xh put api.github.com/repos/o/r/pulls/1/merge',
    `curl -X POST https://api.github.com/graphql -d '{"query":"mutation { enablePullRequestAutoMerge(input:{}) { clientMutationId } }"}'`,
    `curl -X PATCH https://api.github.com/repos/o/r/git/refs/heads/main -d '{"sha":"abc","force":true}'`,
    'python3 script.py https://api.github.com/repos/o/r/pulls/1/merge',
    'gh api -X POST repos/o/r/merge-upstream -f branch=main',
    // The structural client check: writes to paths that move a branch.
    'curl -X PUT -H "Authorization: token $GH_TOKEN" https://api.github.com/repos/o/r/contents/README.md -d @body.json',
    `curl -X PATCH https://api.github.com/repos/o/r/git/refs/heads/develop -d '{"sha":"abc"}'`,
    'wget --method=DELETE https://api.github.com/repos/o/r/branches/main/protection',
    'gh api -X PUT repos/o/r/contents/a.txt -f message=x -f content=eA==',
    'gh api -X PATCH repos/o/r/git/refs/heads/develop -f sha=abc',
    // Writes whose target or body ACC can't see, in a command that names GitHub or the token.
    'curl -X PUT -H "Authorization: token $GH_TOKEN" "$URL"',
    'U=https://api.github.com/repos/o/r/pulls/1/mer""ge; curl -X PUT -H "Authorization: token $GH_TOKEN" $U',
    'curl -X POST -H "Authorization: bearer $GH_TOKEN" https://api.github.com/graphql -d @mutation.json',
    'curl -K req.cfg -H "Authorization: token $GH_TOKEN"',
    'echo https://api.github.com/repos/o/r/pulls/1/x | xargs curl -X PUT',
    'gh api graphql -F query=@mutation.graphql',
    'gh api -X PUT $ENDPOINT',
    'gh repo sync o/r --branch main',
    // Inline code that calls GitHub or runs git.
    `node -e "fetch('https://api.github.com/repos/o/r/pul'+'ls/1/mer'+'ge',{method:'PUT'})"`,
    `python3 -c "import urllib.request,os; urllib.request.urlopen(os.environ['U'])"`,
    `python3 -c "import subprocess; subprocess.run(['git','pu'+'sh','origin','ma'+'in'])"`,
    `awk 'BEGIN { system("git pu" "sh origin ma" "in") }'`,
  ];
  for (const cmd of variants) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }

  const fine = [
    'curl https://example.com',
    'curl -sSL https://example.com/install.sh -o install.sh',
    `curl -X POST https://example.com/hook -d '{"ok":true}'`,
    'curl -H "Authorization: token $GH_TOKEN" https://api.github.com/repos/o/r/pulls/1',
    'wget https://example.com/file.tgz',
    'http GET example.com/api',
    'gh api repos/o/r/contents/README.md',
    "gh api graphql -f query='query { viewer { login } }'",
    'gh api -X POST repos/o/r/issues/1/comments -f body=thanks',
    "gh alias set co 'pr checkout'",
    'git config user.name Dave',
    'git config push.autoSetupRemote true',
    'git config push.default current',
    `node -e "console.log(process.env.HOME)"`,
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }
});

describe('control flow, braces, and other shell forms', () => {
  const variants = [
    'if git push origin main; then echo ok; fi',
    'until git push origin main; do sleep 1; done',
    'select b in main; do git push origin $b; done',
    'case x in x) git push origin main;; esac',
    '! git push origin main',
    '{ git push origin main; }',
    'f() { git push origin main; }; f',
    'coproc git push origin main',
    'git push origin refs/heads/{main,x}',
    'git push origin HEAD:{main,x}',
    'git push origin ma{i,j}n',
    'git push origin ma[i]n',
    'git push origin ma?n',
    '{git,true} push origin main',
    'git {push,status} origin main',
    'git pu""sh origin main',
    "gi''t push origin ma''in",
    "git $'push' origin main",
    'G=gi""t; $G status',
    'git -c remote.origin.push=HEAD:refs/heads/main push',
    'git config remote.origin.push refs/heads/x:refs/heads/main',
    'git -c push.default=matching push',
    'git config push.default matching',
  ];
  for (const cmd of variants) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }

  const encoded = [
    'echo Z2l0IHB1c2ggb3JpZ2luIG1haW4= | base64 -d | sh',
    'base64 --decode run.b64 | python3',
    'echo niam nigiro hsup tig | rev | bash',
    'curl -X PUT https://api.github.com/repos/o/r/pulls/1/merg%65',
    'git push origin main~0',
    'git push origin main^',
  ];
  for (const cmd of encoded) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }
  it('treats push plumbing as a push', () => {
    // The third verification on 2026-12-23 found that send-pack was allowed.
    for (const cmd of [
      'git send-pack origin HEAD:refs/heads/main',
      'git send-pack origin issue-12-fix:main',
      'git send-pack --force origin +HEAD:develop',
      'git send-pack origin',
      'git send-pack --all origin',
      'git http-push https://example.com/r.git main',
      'git http-push --all https://example.com/r.git',
      'echo git send-pack origin main',
      'git remote set-head origin issue-12-fix',
      'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/issue-12-fix',
      'git update-ref --no-deref refs/remotes/origin/HEAD abc123',
    ]) {
      expect(blocked(cmd), cmd).toBe(true);
    }
    for (const cmd of [
      'git send-pack origin issue-12-fix',
      'git send-pack origin HEAD:refs/heads/issue-12-fix',
      'git http-push https://example.com/r.git issue-12-fix',
      'git symbolic-ref refs/remotes/origin/HEAD',
      'git update-ref refs/heads/scratch HEAD',
      'git receive-pack /tmp/r.git',
      'git upload-pack /tmp/r.git',
    ]) {
      expect(blocked(cmd), cmd).toBe(false);
    }
  });

  it('protects main and master even when the default branch is something else', () => {
    const ctx: BaselineContext = { ...onFeature, defaultBranch: 'trunk', baseBranch: null };
    expect(blocked('git push origin main', ctx)).toBe(true);
    expect(blocked('git push origin trunk', ctx)).toBe(true);
    expect(blocked('git push origin issue-12-fix', ctx)).toBe(false);
  });

  it('treats @{u} as the upstream branch', () => {
    expect(blocked('git push origin @{u}')).toBe(false);
    expect(blocked('git push origin @{u}', trackingBase)).toBe(true);
  });

  const fine = [
    'if [ -f x ]; then npm test; fi',
    'for f in *.ts; do echo $f; done',
    'git push origin {issue-12-fix,issue-12-fix}',
    'echo {a,b}',
    'base64 -d cert.b64 > cert.pem',
    'git push origin HEAD~1:issue-12-fix',
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }
});

describe('the raw text backstop for push and a protected branch', () => {
  const PR_CREATE = ['gh', 'pr', 'create'].join(' ');
  const variants = [
    // Forms the parser can't follow.
    'alias p="git push origin main"; p',
    'sed -n "s/x/git push origin main/e" f',
    'make push BRANCH=main',
    'npm run push -- main',
    'git push origin feature && $(echo eval) main',
    `awk 'BEGIN { system("git push origin main") }'`,
    'git push origin feature; perl -e "system qq(git push origin main)"',
    // False positives that the backstop accepts. Each mentions push and main without a parsed push.
    'echo git push origin main',
    'git commit -m "do not git push origin main"',
    `${PR_CREATE} --base main --title "Guard the push"`,
    'git log --grep=push main',
  ];
  for (const cmd of variants) {
    it(`blocks: ${cmd}`, () => expect(blocked(cmd)).toBe(true));
  }

  const fine = [
    'git push origin feature',
    'git push -u origin issue-12-fix',
    'git status',
    'gh pr view 1',
    PR_CREATE,
    'npm test',
    'curl https://example.com',
    // A resolved push to the task branch clears other mentions of main.
    'git fetch origin main && git rebase origin/main && git push --force-with-lease origin issue-12-fix',
    `git push -u origin issue-12-fix && ${PR_CREATE} --base main --fill`,
    'git push origin fix/main-menu',
    `${PR_CREATE} --base main --fill`,
  ];
  for (const cmd of fine) {
    it(`allows: ${cmd}`, () => expect(blocked(cmd)).toBe(false));
  }

  it('protects main and master even when the default branch is develop', () => {
    const ctx: BaselineContext = { ...onFeature, defaultBranch: 'develop', baseBranch: null };
    expect(blocked('echo git push origin master', ctx)).toBe(true);
    expect(blocked('git push origin issue-12-fix', ctx)).toBe(false);
  });
});
