// The baseline deny list (spec section 6.7, items 17 and 18, and section 10,
// item 4).
//
// Permission rules match command prefixes, so they miss variants such as a
// plain `git push` whose target comes from the upstream setting. ACC therefore
// checks every shell command in an SDK PreToolUse hook as well. The decision
// lives here as a pure function so that tests can cover many variants.
import { splitCommands, type SimpleCommand } from './shell-words.js';

export interface BaselineContext {
  /** The branch checked out in the command's folder, or null when unknown or detached. */
  currentBranch: string | null;
  /** The current branch's upstream, such as `origin/main`, or null. */
  upstream: string | null;
  /** The task's base branch, or null when the conversation has no task. */
  baseBranch: string | null;
  /** The repo's default branch, such as `main`, or null when unknown. */
  defaultBranch: string | null;
  /** Salesforce org aliases or user names that the project names as production. */
  productionTargets: string[];
  /** The Salesforce org that a deploy without a target flag goes to, when known. */
  salesforceDefaultTarget?: string | null;
}

export type BaselineDecision = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: BaselineDecision = { allowed: true };

/** The words `gh`, `pr`, and `merge` in that order, each standing alone. */
const GH_PR_MERGE_TEXT = /(?:^|[\s;&|('"`])gh\s+(?:[^\n;&|]*\s)?pr\s+(?:[^\n;&|]*\s)?merge(?=$|[\s;&|)'"`])/;

/**
 * The branches that no push may reach. When the default branch is unknown,
 * `main` and `master` stand in for it, which errs on the side of blocking.
 */
export function protectedBranches(ctx: Pick<BaselineContext, 'baseBranch' | 'defaultBranch'>): string[] {
  const set = new Set<string>();
  if (ctx.baseBranch) set.add(stripHeads(ctx.baseBranch));
  if (ctx.defaultBranch) set.add(stripHeads(ctx.defaultBranch));
  else {
    set.add('main');
    set.add('master');
  }
  return [...set];
}

/** Decides whether a shell command breaks the baseline. */
export function checkBaseline(command: string, ctx: BaselineContext): BaselineDecision {
  // `gh pr merge` in any form. The raw text check also catches the words
  // inside a script handed to another interpreter. It may block a harmless
  // command that only mentions the words, which is the safe side to err on.
  if (GH_PR_MERGE_TEXT.test(command)) {
    return deny('ACC never lets an agent run `gh pr merge`. Dave merges pull requests himself (spec section 10, item 4).');
  }
  // When the text mentions a push, a merge, or a deploy, any part that ACC
  // can't resolve counts against the command (spec section 6.7, item 18).
  const risky = RISKY_TEXT.test(command);
  for (const cmd of expand(splitCommands(command), false, 0)) {
    const decision = checkSimple(cmd, ctx, risky);
    if (!decision.allowed) return decision;
  }
  return ALLOWED;
}

function deny(reason: string): BaselineDecision {
  return { allowed: false, reason };
}

/** Text that could belong to a push, a merge, or a deploy. */
const RISKY_TEXT = /push|merge|deploy/i;

/** True when a word holds a substitution or a variable that ACC can't resolve. */
export function hasExpansion(word: string): boolean {
  return /\$[({A-Za-z_0-9@*#?!-]|`/.test(word);
}

/** One command after wrappers are removed. */
interface Cmd {
  words: string[];
  /** A runner such as xargs adds arguments that ACC can't see. */
  unknownArgs: boolean;
  /** The command name comes from a substitution or a variable. */
  unresolvedName?: boolean;
  /** A shell reads its commands from input or from a script file. */
  hiddenScript?: boolean;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh', 'tcsh', 'csh']);

/** The commands that the baseline judges. */
const TARGETS = new Set(['git', 'gh', 'sf', 'sfdx']);

/**
 * Commands that run another command. ACC doesn't parse each one's options.
 * It looks for the first word that names a judged command, a shell, or eval,
 * and checks the command from there.
 */
const RUNNERS = new Set([
  'sudo', 'doas', 'command', 'exec', 'builtin', 'noglob', 'nohup', 'time', 'stdbuf', 'unbuffer', 'env',
  'timeout', 'nice', 'ionice', 'chronic', 'setsid', 'strace', 'ltrace', 'chroot', 'flock', 'taskset',
  'unshare', 'nsenter', 'xargs', 'parallel', 'find', 'watch', 'script', 'su', 'runuser', 'sg', 'caffeinate',
  'systemd-run', 'firejail', 'fakeroot', 'valgrind', 'gdb', 'rlwrap', 'torsocks', 'proxychains', 'proxychains4',
  'catchsegv', 'cpulimit', 'chrt', 'numactl', 'prlimit', 'setpriv', 'busybox', 'npx', 'pnpm', 'yarn',
]);

/** Runners that add arguments from their input, such as `xargs` and `find -exec {}`. */
const INPUT_RUNNERS = new Set(['xargs', 'parallel', 'find']);

/** Interpreters whose inline code ACC can't follow. */
const INTERPRETERS = new Set(['python', 'python3', 'python2', 'node', 'nodejs', 'perl', 'ruby', 'php', 'deno', 'bun', 'lua', 'Rscript', 'osascript']);
const INLINE_CODE_FLAGS = new Set(['-c', '-e', '-E', '-r', '--eval', '-p', '--print', '-x']);

/**
 * Removes variable assignments and runners, and opens `sh -c` scripts and
 * `eval` arguments, so the real command is checked.
 */
function expand(commands: SimpleCommand[], unknownArgs: boolean, depth: number): Cmd[] {
  const out: Cmd[] = [];
  for (const original of commands) out.push(...expandOne(original, unknownArgs, depth));
  return out;
}

function expandOne(original: string[], unknownArgs: boolean, depth: number): Cmd[] {
  let words = [...original];
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words = words.slice(1);
  if (words.length === 0) return [];
  if (depth > 8) return [{ words, unknownArgs, unresolvedName: true }];
  const first = basename(words[0]!);

  if (hasExpansion(words[0]!)) return [{ words, unknownArgs, unresolvedName: true }];

  if (first === 'eval') return expand(splitCommands(words.slice(1).join(' ')), unknownArgs, depth + 1);

  if (SHELLS.has(first)) {
    const c = words.findIndex((w, idx) => idx > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
    if (c !== -1 && words[c + 1] !== undefined) return expand(splitCommands(words[c + 1]!), unknownArgs, depth + 1);
    // Without -c, the shell runs a script file or reads commands from input.
    return [{ words, unknownArgs, hiddenScript: true }];
  }

  if (RUNNERS.has(first)) {
    const out: Cmd[] = [];
    // Strings run by `flock -c`, `su -c`, `script -c`, and similar.
    words.forEach((w, idx) => {
      if (idx > 0 && (w === '-c' || w === '--command' || w === '--session-command') && words[idx + 1] !== undefined) {
        out.push(...expand(splitCommands(words[idx + 1]!), unknownArgs, depth + 1));
      }
    });
    // watch joins its arguments into one shell command.
    if (first === 'watch') {
      const rest = words.slice(1).filter((w) => !w.startsWith('-') && !/^\d+(\.\d+)?$/.test(w));
      out.push(...expand(splitCommands(rest.join(' ')), unknownArgs, depth + 1));
    }
    let inputArgs = unknownArgs || INPUT_RUNNERS.has(first);
    for (let k = 1; k < words.length; k++) {
      const b = basename(words[k]!);
      if (INPUT_RUNNERS.has(b)) inputArgs = true;
      if (TARGETS.has(b) || SHELLS.has(b) || b === 'eval' || INTERPRETERS.has(b)) {
        out.push(...expandOne(words.slice(k), inputArgs, depth + 1));
        return out;
      }
    }
    // No judged command found. A computed word may still name one.
    if (words.slice(1).some(hasExpansion)) out.push({ words, unknownArgs: inputArgs, unresolvedName: true });
    return out;
  }

  return [{ words, unknownArgs }];
}

function basename(word: string): string {
  const slash = word.lastIndexOf('/');
  return slash === -1 ? word : word.slice(slash + 1);
}

const UNRESOLVED_REASON =
  'ACC could not tell which command this runs, because part of it comes from a substitution, a variable, or input. ' +
  'Write the git, gh, or sf command out in full (spec section 6.7, item 18).';

function checkSimple(cmd: Cmd, ctx: BaselineContext, risky: boolean): BaselineDecision {
  const { words } = cmd;
  if (cmd.unresolvedName && risky) return deny(UNRESOLVED_REASON);
  if (cmd.hiddenScript && risky) {
    return deny(
      'ACC could not check this command, because a shell runs a script file or reads commands from input, and the text mentions a push, merge, or deploy. ' +
        'Run the git, gh, or sf command directly (spec section 6.7, item 18).',
    );
  }
  const name = basename(words[0]!);
  if (INTERPRETERS.has(name)) {
    const idx = words.findIndex((w, i) => i > 0 && INLINE_CODE_FLAGS.has(w));
    const code = idx === -1 ? '' : (words[idx + 1] ?? '');
    if (RISKY_TEXT.test(code) || (idx === -1 && risky && cmd.unknownArgs)) {
      return deny(
        'ACC could not check inline code that mentions a push, merge, or deploy. Run the git, gh, or sf command directly (spec section 6.7, item 18).',
      );
    }
    return ALLOWED;
  }
  if (name === 'git') return checkGit(words.slice(1), ctx, risky, cmd.unknownArgs);
  if (name === 'gh') return checkGh(words.slice(1), risky, cmd.unknownArgs);
  if (name === 'sf' || name === 'sfdx') {
    if (risky && (cmd.unknownArgs || words.slice(1).some(hasExpansion))) return deny(UNRESOLVED_REASON);
    return checkSalesforce(words.slice(1), ctx);
  }
  return ALLOWED;
}

// ---------------------------------------------------------------------------
// git push

/** git options that take a separate value, such as `git -C path push`. */
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);

/** `git push` options that take a separate value. */
const PUSH_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

function checkGit(args: string[], ctx: BaselineContext, risky: boolean, unknownArgs: boolean): BaselineDecision {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    // `git -c alias.p=push p` hides the subcommand behind an alias.
    const value = a === '-c' ? args[i + 1] : a.startsWith('-c') ? a.slice(2) : a.startsWith('--config-env') ? a : undefined;
    if (risky && value !== undefined && /alias\./i.test(value)) return deny(UNRESOLVED_REASON);
    i += GIT_GLOBAL_WITH_VALUE.has(a) ? 2 : 1;
  }
  const sub = args[i];
  if (sub === undefined) return unknownArgs && risky ? deny(UNRESOLVED_REASON) : ALLOWED;
  // A computed subcommand could be push, so it always counts against the command.
  if (hasExpansion(sub)) return deny(UNRESOLVED_REASON);
  if (sub !== 'push') return ALLOWED;
  return checkPush(args.slice(i + 1), ctx, unknownArgs);
}

function checkPush(args: string[], ctx: BaselineContext, unknownArgs = false): BaselineDecision {
  const guarded = protectedBranches(ctx);
  if (unknownArgs) {
    return deny('ACC blocks a `git push` whose arguments come from input, as with `xargs`, because it can\'t see the target branch. Name the branch in the command (spec section 6.7, item 18).');
  }
  if (args.some(hasExpansion)) {
    return deny('ACC blocks a `git push` whose arguments come from a substitution or a variable, because it can\'t see the target branch. Name the branch in the command (spec section 6.7, item 18).');
  }
  const positional: string[] = [];
  let all = false;
  let tagsOnly = false;
  let deleting = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const name = a.split('=')[0]!;
      if (name === '--all' || name === '--mirror' || name === '--branches') all = true;
      if (name === '--tags') tagsOnly = true;
      if (name === '--delete') deleting = true;
      if (PUSH_WITH_VALUE.has(name) && !a.includes('=')) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (a.includes('d')) deleting = true;
      if (PUSH_WITH_VALUE.has(a)) i++;
      continue;
    }
    positional.push(a);
  }

  if (all) {
    return deny(`ACC blocks \`git push --all\` and \`--mirror\`, because they push ${list(guarded)} too (spec section 6.7, item 17).`);
  }

  const refspecs = positional.slice(1);
  let targets: string[];
  if (refspecs.length === 0) {
    if (tagsOnly) return ALLOWED;
    // A push without a refspec goes to the upstream branch, or to a branch of
    // the same name. Both count, so either one being protected blocks it.
    targets = [];
    if (ctx.upstream) targets.push(upstreamBranch(ctx.upstream));
    if (ctx.currentBranch) targets.push(ctx.currentBranch);
    if (targets.length === 0) {
      return deny('ACC could not tell which branch this push targets, so it blocked it. Name the branch, as in `git push origin <branch>` (spec section 6.7, item 18).');
    }
  } else {
    targets = refspecs.map((r) => refspecTarget(r, ctx, deleting));
  }

  for (const t of targets) {
    if (t === '*') {
      return deny(`ACC blocks pushes with a wildcard refspec, because they can reach ${list(guarded)} (spec section 6.7, item 17).`);
    }
    if (t === '?') {
      return deny('ACC could not tell which branch this push targets, because HEAD is detached or unknown. Name the target branch (spec section 6.7, item 18).');
    }
    if (guarded.includes(t)) {
      return deny(
        `ACC blocks pushes to \`${t}\`, because it is the base or default branch. Push to the task branch and open a pull request instead (spec section 6.7, item 17).`,
      );
    }
  }
  return ALLOWED;
}

/** Returns the destination branch of a refspec. `*` means a wildcard and `?` means unknown. */
function refspecTarget(refspec: string, ctx: BaselineContext, deleting: boolean): string {
  const r = refspec.startsWith('+') ? refspec.slice(1) : refspec;
  let dst: string;
  if (deleting) dst = r;
  else {
    const colon = r.lastIndexOf(':');
    dst = colon === -1 ? r : r.slice(colon + 1);
    // `git push origin :` pushes matching branches.
    if (colon !== -1 && dst === '' && r.slice(0, colon) === '') return '*';
    if (colon !== -1 && dst === '') dst = r.slice(0, colon);
  }
  if (dst.includes('*')) return '*';
  if (dst === 'HEAD' || dst === '@') return ctx.currentBranch ?? '?';
  if (dst.startsWith('refs/tags/')) return `tag:${dst}`;
  return stripHeads(dst);
}

function stripHeads(ref: string): string {
  return ref.replace(/^refs\/heads\//, '').replace(/^heads\//, '');
}

/** `origin/release/1.0` becomes `release/1.0`. */
function upstreamBranch(upstream: string): string {
  const u = upstream.replace(/^refs\/remotes\//, '');
  const slash = u.indexOf('/');
  return slash === -1 ? u : u.slice(slash + 1);
}

function list(branches: string[]): string {
  return branches.map((b) => `\`${b}\``).join(' or ');
}

// ---------------------------------------------------------------------------
// gh

const GH_WITH_VALUE = new Set(['-R', '--repo', '--hostname']);

function checkGh(args: string[], risky: boolean, unknownArgs: boolean): BaselineDecision {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      if (GH_WITH_VALUE.has(a)) i++;
      continue;
    }
    positional.push(a);
  }
  // A computed subcommand could be `pr merge`, so it always counts against the command.
  if (hasExpansion(positional[0] ?? '') || (positional[0] === 'pr' && hasExpansion(positional[1] ?? ''))) return deny(UNRESOLVED_REASON);
  if (risky && unknownArgs) return deny(UNRESOLVED_REASON);
  if (positional[0] === 'pr' && positional.includes('merge')) {
    return deny('ACC never lets an agent run `gh pr merge`. Dave merges pull requests himself (spec section 10, item 4).');
  }
  if (positional[0] === 'api') {
    // The REST endpoints that merge a pull request or a branch.
    const endpoint = positional.slice(1).find((p) => /(^|\/)repos\//.test(p) || /^\/?repos/.test(p)) ?? '';
    if (/\/pulls\/[^/]+\/merge\b/.test(endpoint) || /\/merges\/?$/.test(endpoint)) {
      return deny('ACC blocks GitHub API calls that merge a pull request or a branch (spec section 10, item 4).');
    }
    if (/\bmergePullRequest\b/.test(args.join(' '))) {
      return deny('ACC blocks the GraphQL mergePullRequest mutation (spec section 10, item 4).');
    }
  }
  return ALLOWED;
}

// ---------------------------------------------------------------------------
// Salesforce

/** Subcommands that change an org. Each is a list of words after `sf` or `sfdx`. */
const SF_DEPLOYS: string[][] = [
  ['project', 'deploy', 'start'],
  ['project', 'deploy', 'quick'],
  ['project', 'deploy', 'resume'],
  ['project', 'delete', 'source'],
  ['deploy', 'metadata'],
  ['force:source:deploy'],
  ['force:source:push'],
  ['force:source:delete'],
  ['force:mdapi:deploy'],
  ['force:source:legacy:push'],
];

const SF_TARGET_FLAGS = new Set(['-o', '--target-org', '-u', '--targetusername', '--target-username']);

function checkSalesforce(args: string[], ctx: BaselineContext): BaselineDecision {
  if (ctx.productionTargets.length === 0) return ALLOWED;
  const positional: string[] = [];
  let target: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      const [name, value] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
      if (SF_TARGET_FLAGS.has(name)) {
        target = value ?? args[i + 1] ?? null;
        if (value === undefined) i++;
      }
      continue;
    }
    if (target === null || positional.length < 3) positional.push(a);
  }
  // `sf project:deploy:start` is the colon form of the same command.
  const words = positional.flatMap((p) => (p.startsWith('force:') ? [p] : p.split(':')));
  const isDeploy = SF_DEPLOYS.some((d) => d.every((w, idx) => words[idx] === w));
  if (!isDeploy) return ALLOWED;

  const effective = target ?? ctx.salesforceDefaultTarget ?? null;
  const prod = ctx.productionTargets.map((t) => t.toLowerCase());
  if (effective === null) {
    return deny(
      `ACC blocks Salesforce deploys that name no target org in a project with production orgs (${ctx.productionTargets.join(', ')}). Pass \`--target-org\` with a non-production org (spec section 6.7, item 17).`,
    );
  }
  if (prod.includes(effective.toLowerCase())) {
    return deny(`ACC blocks deploys to the production org \`${effective}\` (spec section 6.7, item 17).`);
  }
  return ALLOWED;
}

// ---------------------------------------------------------------------------
// Deny rules

/**
 * Claude Code deny rules for the baseline (spec section 6.7, item 17). They
 * are prefix rules, so they catch only the plain forms. The PreToolUse hook
 * catches the rest.
 */
export function baselineDenyRules(ctx: Pick<BaselineContext, 'baseBranch' | 'defaultBranch'>): string[] {
  const rules = ['Bash(gh pr merge)', 'Bash(gh pr merge:*)'];
  for (const b of protectedBranches(ctx)) {
    rules.push(
      `Bash(git push origin ${b})`,
      `Bash(git push origin ${b}:*)`,
      `Bash(git push origin HEAD:${b})`,
      `Bash(git push origin +${b})`,
      `Bash(git push -f origin ${b})`,
      `Bash(git push --force origin ${b})`,
    );
  }
  return rules;
}
