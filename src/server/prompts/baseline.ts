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
  // inside a script handed to another interpreter, such as `python -c`. It may
  // block a harmless command that only mentions the words, which is the safe
  // side to err on.
  if (GH_PR_MERGE_TEXT.test(command)) {
    return deny('ACC never lets an agent run `gh pr merge`. Dave merges pull requests himself (spec section 10, item 4).');
  }
  for (const words of expand(splitCommands(command), 0)) {
    const decision = checkSimple(words, ctx);
    if (!decision.allowed) return decision;
  }
  return ALLOWED;
}

function deny(reason: string): BaselineDecision {
  return { allowed: false, reason };
}

/** Prefix words that run the rest of the line as a command. */
const WRAPPERS = new Set(['sudo', 'command', 'exec', 'nohup', 'time', 'builtin', 'noglob', 'doas', 'stdbuf', 'unbuffer']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish']);

/**
 * Removes wrappers and variable assignments from each simple command and
 * opens `sh -c` scripts and `eval` arguments, so the real command is checked.
 */
function expand(commands: SimpleCommand[], depth: number): SimpleCommand[] {
  if (depth > 5) return commands;
  const out: SimpleCommand[] = [];
  for (const original of commands) {
    let words = [...original];
    for (let guard = 0; guard < 20 && words.length > 0; guard++) {
      const first = basename(words[0]!);
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) {
        words = words.slice(1);
      } else if (WRAPPERS.has(first)) {
        words = words.slice(1);
        while (words[0]?.startsWith('-')) words = words.slice(1);
      } else if (first === 'env') {
        words = words.slice(1);
        while (words.length > 0 && (words[0]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!))) {
          const w = words[0]!;
          words = words.slice(1);
          if ((w === '-u' || w === '-C' || w === '--chdir' || w === '--unset') && words.length > 0) words = words.slice(1);
        }
      } else if (first === 'timeout' || first === 'nice' || first === 'ionice' || first === 'chronic') {
        words = words.slice(1);
        while (words[0]?.startsWith('-')) {
          const w = words[0]!;
          words = words.slice(1);
          if ((w === '-n' || w === '-s' || w === '-k' || w === '-c') && words.length > 0) words = words.slice(1);
        }
        if (first === 'timeout' && words.length > 0) words = words.slice(1);
      } else if (first === 'xargs' || first === 'watch') {
        words = words.slice(1);
        while (words[0]?.startsWith('-')) {
          const w = words[0]!;
          words = words.slice(1);
          if (/^-[IiLnPsdEn]$/.test(w) && words.length > 0) words = words.slice(1);
        }
      } else if (first === 'eval') {
        out.push(...expand(splitCommands(words.slice(1).join(' ')), depth + 1));
        words = [];
      } else if (SHELLS.has(first)) {
        const c = words.findIndex((w, idx) => idx > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
        if (c !== -1 && words[c + 1] !== undefined) {
          out.push(...expand(splitCommands(words[c + 1]!), depth + 1));
        }
        words = [];
      } else {
        break;
      }
    }
    if (words.length > 0) out.push(words);
  }
  return out;
}

function basename(word: string): string {
  const slash = word.lastIndexOf('/');
  return slash === -1 ? word : word.slice(slash + 1);
}

function checkSimple(words: SimpleCommand, ctx: BaselineContext): BaselineDecision {
  const cmd = basename(words[0]!);
  if (cmd === 'git') return checkGit(words.slice(1), ctx);
  if (cmd === 'gh') return checkGh(words.slice(1));
  if (cmd === 'sf' || cmd === 'sfdx') return checkSalesforce(words.slice(1), ctx);
  return ALLOWED;
}

// ---------------------------------------------------------------------------
// git push

/** git options that take a separate value, such as `git -C path push`. */
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);

/** `git push` options that take a separate value. */
const PUSH_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

function checkGit(args: string[], ctx: BaselineContext): BaselineDecision {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    i += GIT_GLOBAL_WITH_VALUE.has(a) ? 2 : 1;
  }
  if (args[i] !== 'push') return ALLOWED;
  return checkPush(args.slice(i + 1), ctx);
}

function checkPush(args: string[], ctx: BaselineContext): BaselineDecision {
  const guarded = protectedBranches(ctx);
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

function checkGh(args: string[]): BaselineDecision {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      if (GH_WITH_VALUE.has(a)) i++;
      continue;
    }
    positional.push(a);
  }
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
