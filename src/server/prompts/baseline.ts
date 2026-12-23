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
 * The branches that no push may reach: the task's base branch, the repo's
 * default branch, and always `main` and `master`. The default branch comes
 * from `refs/remotes/origin/HEAD`, which an agent could change, so the two
 * usual names stay protected whatever it says.
 */
export function protectedBranches(ctx: Pick<BaselineContext, 'baseBranch' | 'defaultBranch'>): string[] {
  const set = new Set<string>();
  if (ctx.baseBranch) set.add(stripHeads(ctx.baseBranch));
  if (ctx.defaultBranch) set.add(stripHeads(ctx.defaultBranch));
  set.add('main');
  set.add('master');
  return [...set];
}

/** Decides whether a shell command breaks the baseline. */
export function checkBaseline(command: string, ctx: BaselineContext): BaselineDecision {
  // Quotes and backslashes split a word without changing it, as in `pu''sh`.
  // The raw text checks therefore also look at the text without them.
  const plain = command.replace(/['"\\]/g, '');
  // A URL may hide a path behind percent escapes, as in `merg%65`.
  const texts = [command, plain, percentDecode(command), percentDecode(plain)];

  // Raw text checks. They run on the whole command before and apart from the
  // parser, so a gap in the parser still fails closed. They may block a
  // harmless command that only mentions the words, which is the safe side.
  // 1. `gh pr merge` in any form, including inside a script for another program.
  if (texts.some((t) => GH_PR_MERGE_TEXT.test(t))) {
    return deny('ACC never lets an agent run `gh pr merge`. Dave merges pull requests himself (spec section 10, item 4).');
  }
  // 2. GitHub API paths and GraphQL mutations that merge or move a branch.
  const guardedText = [...new Set([...protectedBranches(ctx), 'main', 'master'])];
  if (texts.some((t) => GITHUB_MERGE_TEXT.test(t) || guardedRefPath(guardedText).test(t))) {
    return deny(
      'ACC blocks GitHub API calls that merge a pull request or change a protected branch, in any client. Dave merges pull requests himself (spec section 10, item 4).',
    );
  }

  // The parser. When the text mentions a push, a merge, or a deploy, any part
  // that ACC can't resolve counts against the command (spec section 6.7, item 18).
  const risky = texts.some((t) => RISKY_TEXT.test(t));
  const scan: Scan = { uncertain: false, safePushes: 0 };
  for (const cmd of expand(splitCommands(command), false, 0)) {
    const decision = checkCommand(cmd, ctx, risky, scan, command);
    if (!decision.allowed) return decision;
  }

  // 3. The word `push` next to a protected branch name. Only a parse that
  // found a push and resolved every part of the command clears it.
  if (texts.some((t) => PUSH_WORD.test(t) && guardedToken(guardedText).test(t)) && !(scan.safePushes > 0 && !scan.uncertain)) {
    return deny(
      `ACC blocked this command because it mentions a push and the branch ${list(guardedText)}, and ACC could not prove that the push goes to another branch. ` +
        'Name the task branch in a plain `git push origin <branch>`. If the command does not push, run its parts separately or reword the text (spec section 6.7, items 17 and 18).',
    );
  }
  return ALLOWED;
}

/** Decodes `%XX` escapes and leaves anything else as it is. */
function percentDecode(text: string): string {
  return text.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** What the parser learned about the whole command line. */
interface Scan {
  /** Some part of the command could do something that the parser can't see. */
  uncertain: boolean;
  /** Pushes that the parser resolved fully and found safe. */
  safePushes: number;
}

/** GitHub REST paths and GraphQL mutations that merge a pull request or a branch. */
const GITHUB_MERGE_TEXT =
  /\/pulls\/[^\s/'"]+\/merge(?![\w-])|\/merges(?![\w-])|\/merge-upstream(?![\w-])|\bmergePullRequest\b|\benablePullRequestAutoMerge\b|\bmergeBranch\b|\bcreateCommitOnBranch\b/;

/** The word push or send-pack, standing alone or inside a name such as `force:source:push` or `http-push`. */
const PUSH_WORD = /(?:^|[^A-Za-z0-9_])(?:push|send-pack)(?![A-Za-z0-9_])/i;

/** Characters that may surround a branch name in a ref-like token. */
const REF_EDGE = `\\s'"\`:{},/+=;()|&<>~^@`;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A protected branch name standing alone as a ref, as in `main`, `HEAD:main`, or `refs/heads/main`. */
function guardedToken(branches: string[]): RegExp {
  const names = branches.map(escapeRegExp).join('|');
  return new RegExp(`(?:^|[${REF_EDGE}])(?:${names})(?=$|[${REF_EDGE}])`);
}

/** The REST path of a protected branch's ref, which a PATCH would move. */
function guardedRefPath(branches: string[]): RegExp {
  const names = branches.map(escapeRegExp).join('|');
  return new RegExp(`/git/refs/heads/(?:${names})(?=$|[${REF_EDGE}])`);
}

function deny(reason: string): BaselineDecision {
  return { allowed: false, reason };
}

/** Text that could belong to a push, a merge, or a deploy. */
const RISKY_TEXT = /push|send-pack|merge|deploy/i;

/** True when a word holds a substitution or a variable that ACC can't resolve. */
export function hasExpansion(word: string): boolean {
  return /\$[({A-Za-z_0-9@*#?!'"-]|`/.test(word);
}

/** True when a word holds a brace expansion such as `{a,b}` or `{1..3}`. */
export function hasBraces(word: string): boolean {
  return /\{[^{}]*(,|\.\.)[^{}]*\}/.test(word);
}

/** True when the shell would change the word before the command sees it. */
function isComputed(word: string): boolean {
  return hasExpansion(word) || hasBraces(word);
}

/**
 * Expands the brace patterns in a word the way bash does, as in
 * `{main,x}` to `main` and `x`. Returns null when the result would be too
 * long to check. The tokenizer drops quotes, so a quoted brace also expands,
 * which can only add words to check.
 */
export function expandBraces(word: string, limit = 64): string[] | null {
  for (let i = 0; i < word.length; i++) {
    if (word[i] !== '{') continue;
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let j = i; j < word.length; j++) {
      if (word[j] === '{') depth++;
      else if (word[j] === '}') {
        depth--;
        if (depth === 0) {
          close = j;
          break;
        }
      } else if (word[j] === ',' && depth === 1) commas.push(j);
    }
    if (close === -1) return [word];
    const inner = word.slice(i + 1, close);
    let parts: string[] | null = null;
    if (commas.length > 0) {
      parts = [];
      let start = i + 1;
      for (const c of [...commas, close]) {
        parts.push(word.slice(start, c));
        start = c + 1;
      }
    } else {
      const seq = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.-?\d+)?$/.exec(inner);
      if (seq) {
        const num = /^-?\d+$/.test(seq[1]!);
        const a = num ? Number(seq[1]) : seq[1]!.charCodeAt(0);
        const b = num ? Number(seq[2]) : seq[2]!.charCodeAt(0);
        if (Math.abs(b - a) > limit) return null;
        parts = [];
        for (let k = a; a <= b ? k <= b : k >= b; k += a <= b ? 1 : -1) parts.push(num ? String(k) : String.fromCharCode(k));
      }
    }
    if (!parts) continue;
    const prefix = word.slice(0, i);
    const suffix = word.slice(close + 1);
    const out: string[] = [];
    for (const p of parts) {
      const more = expandBraces(prefix + p + suffix, limit);
      if (more === null) return null;
      out.push(...more);
      if (out.length > limit) return null;
    }
    return out;
  }
  return [word];
}

/** One command after wrappers are removed. */
interface Cmd {
  words: string[];
  /** A runner such as xargs adds arguments that ACC can't see. */
  unknownArgs: boolean;
  /** The command name comes from a substitution or a variable. */
  unresolvedName?: boolean;
  /** The first word itself is computed, so the command is unknown whatever the text says. */
  strict?: boolean;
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
const INTERPRETERS = new Set([
  'python', 'python2', 'python3', 'pypy', 'pypy3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'deno', 'bun', 'lua', 'luajit',
  'Rscript', 'osascript', 'tsx', 'ts-node', 'pwsh', 'powershell', 'tclsh', 'jshell', 'groovy', 'awk', 'gawk', 'mawk', 'nawk',
]);
const INLINE_CODE_FLAGS = new Set(['-c', '-e', '-E', '-r', '--eval', '-p', '--print', '-x', '-Command', '-command', '-EncodedCommand']);

function isInterpreter(name: string): boolean {
  return INTERPRETERS.has(name) || /^(python|pypy)[\d.]*$/.test(name) || /^(perl|ruby|php|node)[\d.]+$/.test(name);
}

/** HTTP clients that ACC judges by their method, URL, and body. */
const NETWORK_CLIENTS = new Set(['curl', 'wget', 'wget2', 'http', 'https', 'httpie', 'xh', 'xhs', 'curlie', 'aria2c', 'lwp-request', 'GET', 'POST', 'PUT', 'HEAD']);

/** Inline code that makes an HTTP request or opens a socket. */
const CODE_HTTP = /\bfetch\s*\(|urllib|\brequests\b|\bhttpx\b|\baiohttp\b|https?\.request|https?\.get|Net::HTTP|LWP::|HTTP::Tiny|\bcurl_|XMLHttpRequest|\baxios\b|\bsocket\b|Invoke-WebRequest|Invoke-RestMethod|\bundici\b|\bgot\s*\(|open-uri/i;
/** Inline code that runs another program. */
const CODE_SUBPROCESS = /child_process|\bexecSync\b|\bspawn|\bexecFile|subprocess|os\.system|os\.popen|\bpopen\b|\bsystem\s*\(|\bexec\s*\(|`|Deno\.(run|Command)|Bun\.spawn|\bqx\b|IO\.popen|Open3|Start-Process|\|\s*getline|print\s*\|/i;
/** Text that reaches GitHub or its token. */
const GITHUB_OR_TOKEN = /github|\bGH_TOKEN\b|\bGITHUB_TOKEN\b|\bGH_ENTERPRISE_TOKEN\b|gh\s+auth\s+token|process\.env|os\.environ|getenv|\bENV\b|\$env:/i;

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

  if (isComputed(words[0]!)) return [{ words, unknownArgs, unresolvedName: true, strict: true }];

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
      if (TARGETS.has(b) || SHELLS.has(b) || b === 'eval' || isInterpreter(b) || NETWORK_CLIENTS.has(b)) {
        out.push(...expandOne(words.slice(k), inputArgs, depth + 1));
        return out;
      }
    }
    // No judged command found. A computed word may still name one.
    if (words.slice(1).some(isComputed)) out.push({ words, unknownArgs: inputArgs, unresolvedName: true });
    return out;
  }

  return [{ words, unknownArgs }];
}

function basename(word: string): string {
  const slash = word.lastIndexOf('/');
  return slash === -1 ? word : word.slice(slash + 1);
}

/** Programs that decode text, which can hide a script from every text check. */
const DECODER = /\bbase(32|64)\s+(-d|--decode|-D)\b|\bxxd\s+(-r|-revert)|\bopenssl\s+(enc|base64)\b[^|]*\s-d\b|\buudecode\b|\bgunzip\b|\bzcat\b|\brev\b/;
const ENCODED_REASON =
  'ACC blocks decoded text that goes to a shell or an interpreter, because it hides the commands from the baseline check (spec section 6.7, item 18).';

const UNRESOLVED_REASON =
  'ACC could not tell which command this runs, because part of it comes from a substitution, a variable, or input. ' +
  'Write the git, gh, or sf command out in full (spec section 6.7, item 18).';

/** Checks one command and records in `scan` what the parser could not see. */
function checkCommand(cmd: Cmd, ctx: BaselineContext, risky: boolean, scan: Scan, line: string): BaselineDecision {
  if (cmd.unresolvedName || cmd.hiddenScript || cmd.unknownArgs || cmd.words.some(isComputed)) scan.uncertain = true;
  const pushesBefore = scan.safePushes;
  const decision = checkSimple(cmd, ctx, risky, scan, line);
  // A word with "push" in a command that the parser did not resolve as a
  // safe push, such as an awk program, leaves the raw text check in force.
  if (decision.allowed && scan.safePushes === pushesBefore && cmd.words.some((w) => /push|send-pack/i.test(w))) scan.uncertain = true;
  return decision;
}

function checkSimple(cmd: Cmd, ctx: BaselineContext, risky: boolean, scan: Scan, line: string): BaselineDecision {
  const { words } = cmd;
  // A command whose name is computed could be anything, so it is never allowed.
  if (cmd.unresolvedName && (risky || cmd.strict)) return deny(UNRESOLVED_REASON);
  if (cmd.hiddenScript && DECODER.test(line)) return deny(ENCODED_REASON);
  if (cmd.hiddenScript && risky) {
    return deny(
      'ACC could not check this command, because a shell runs a script file or reads commands from input, and the text mentions a push, merge, or deploy. ' +
        'Run the git, gh, or sf command directly (spec section 6.7, item 18).',
    );
  }
  const name = basename(words[0]!);
  if (isInterpreter(name)) {
    scan.uncertain = true;
    return checkInterpreter(name, words, risky, cmd.unknownArgs, line);
  }
  if (NETWORK_CLIENTS.has(name)) return checkNetworkClient(name, words.slice(1), line, cmd.unknownArgs, scan);
  if (name === 'git') return checkGit(words.slice(1), ctx, risky, cmd.unknownArgs, scan);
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

function checkGit(args: string[], ctx: BaselineContext, risky: boolean, unknownArgs: boolean, scan: Scan): BaselineDecision {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    // `git -c alias.p=push p` hides the subcommand behind an alias.
    const value = a === '-c' ? args[i + 1] : a.startsWith('-c') ? a.slice(2) : a.startsWith('--config-env') ? a : undefined;
    if (value !== undefined) {
      const eq = value.indexOf('=');
      const reason = riskyGitConfig(eq === -1 ? value : value.slice(0, eq), eq === -1 ? undefined : value.slice(eq + 1), risky);
      if (reason) return deny(reason);
    }
    i += GIT_GLOBAL_WITH_VALUE.has(a) ? 2 : 1;
  }
  const sub = args[i];
  if (sub === undefined) return unknownArgs && risky ? deny(UNRESOLVED_REASON) : ALLOWED;
  // A computed subcommand could be push, so it always counts against the command.
  if (isComputed(sub)) return deny(UNRESOLVED_REASON);
  if (sub === 'config') return checkGitConfig(args.slice(i + 1), risky);
  const rest = args.slice(i + 1);
  if (sub === 'remote' && rest[0] === 'set-head') return deny(DEFAULT_REF_REASON);
  if ((sub === 'symbolic-ref' || sub === 'update-ref') && rest.some((a) => /^refs\/remotes\/[^/]+\/HEAD$/.test(a))) {
    // A read with one argument is fine. A write changes what ACC sees as the default branch.
    const positional = rest.filter((a) => !a.startsWith('-'));
    if (sub === 'update-ref' || positional.length > 1 || rest.includes('-d') || rest.includes('--delete')) return deny(DEFAULT_REF_REASON);
  }
  if (sub === 'send-pack' || sub === 'http-push') {
    // Plumbing that pushes like `git push`. Without refs, send-pack pushes
    // every branch that both sides have, which includes the base branch.
    const refs = rest.filter((a) => !a.startsWith('-')).slice(1);
    if (refs.length === 0 || rest.some((a) => a === '--all' || a === '--mirror')) {
      return deny(`ACC blocks \`git ${sub}\` without named refs, because it can push the base branch (spec section 6.7, item 17).`);
    }
  } else if (sub !== 'push') return ALLOWED;
  const decision = checkPush(rest, ctx, unknownArgs);
  if (decision.allowed) scan.safePushes++;
  return decision;
}

const DEFAULT_REF_REASON =
  'ACC blocks changes to `refs/remotes/<remote>/HEAD`, because ACC reads the default branch from it to protect that branch (spec section 6.7, item 17).';

/** `git config` options that take a separate value. */
const CONFIG_WITH_VALUE = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--file=']);
/** The subcommands of `git config` in git 2.46 and later. */
const CONFIG_SUBCOMMANDS = new Set(['set', 'get', 'unset', 'list', 'edit', 'rename-section', 'remove-section']);

/** Finds the key and value in `git config [set] <key> [<value>]` and judges them. */
function checkGitConfig(args: string[], risky: boolean): BaselineDecision {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      if (CONFIG_WITH_VALUE.has(a)) i++;
      continue;
    }
    positional.push(a);
  }
  if (positional.length > 0 && CONFIG_SUBCOMMANDS.has(positional[0]!)) positional.shift();
  const [key, value] = positional;
  if (key === undefined) return ALLOWED;
  if (isComputed(key)) return risky ? deny(UNRESOLVED_REASON) : ALLOWED;
  const reason = riskyGitConfig(key, value, risky);
  return reason ? deny(reason) : ALLOWED;
}

/**
 * Judges a git setting that could send a later push to a protected branch:
 * an alias, a remote's push refspec, or `push.default=matching`.
 */
function riskyGitConfig(key: string, value: string | undefined, risky: boolean): string | null {
  if (/^alias\./i.test(key) && risky) {
    return 'ACC blocks git aliases that mention a push, a merge, or a deploy, because an alias hides the command from the baseline check (spec section 6.7, item 18).';
  }
  if (/^remote\..+\.push$/i.test(key)) {
    return 'ACC blocks changes to a remote\'s push refspec, because a later plain `git push` would follow it (spec section 6.7, item 17).';
  }
  if (/^push\.default$/i.test(key) && value !== undefined && !/^(current|simple|nothing)$/i.test(value)) {
    return 'ACC allows only `current`, `simple`, or `nothing` for push.default, because other values can push the base branch (spec section 6.7, item 17).';
  }
  return null;
}

function checkPush(args: string[], ctx: BaselineContext, unknownArgs = false): BaselineDecision {
  const guarded = protectedBranches(ctx);
  if (unknownArgs) {
    return deny('ACC blocks a `git push` whose arguments come from input, as with `xargs`, because it can\'t see the target branch. Name the branch in the command (spec section 6.7, item 18).');
  }
  if (args.some(hasExpansion)) {
    return deny('ACC blocks a `git push` whose arguments come from a substitution or a variable, because it can\'t see the target branch. Name the branch in the command (spec section 6.7, item 18).');
  }
  // `git push origin {main,x}` is two refspecs after brace expansion.
  const expanded: string[] = [];
  for (const a of args) {
    const more = expandBraces(a);
    if (more === null) return deny('ACC blocks a `git push` with a brace pattern too long to check. Name each branch (spec section 6.7, item 18).');
    expanded.push(...more);
  }
  args = expanded;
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
    if (/[?[]/.test(t) && t !== '?') {
      return deny('ACC blocks a `git push` whose target has a glob pattern, because the shell may turn it into a protected branch name. Name the branch (spec section 6.7, item 18).');
    }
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
  // `@{u}` and `main@{upstream}` name the upstream branch.
  if (/@\{(u|upstream|push)\}$/i.test(dst)) return ctx.upstream ? upstreamBranch(ctx.upstream) : '?';
  // `main~0` and `main^` name a commit on main. Judge the branch name.
  dst = dst.replace(/[~^][~^0-9]*$/, '');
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
  if (positional[0] === 'alias' && (positional[1] === 'set' || positional[1] === 'import')) {
    // An alias hides its command from the baseline. An import reads a file that ACC can't see.
    if (positional[1] === 'import' || risky || args.some(isComputed)) {
      return deny('ACC blocks gh aliases that could merge or push, because an alias hides the command from the baseline check (spec section 6.7, item 18).');
    }
  }
  if (positional[0] === 'repo' && positional[1] === 'sync') {
    return deny('ACC blocks `gh repo sync`, because it moves a branch on GitHub without a pull request (spec section 6.7, item 17).');
  }
  if (positional[0] === 'api') return checkGhApi(args);
  return ALLOWED;
}

/** `gh api` flags that send a request body, which makes the request a write. */
const GH_API_BODY_FLAGS = new Set(['-f', '--raw-field', '-F', '--field', '--input']);
/** Other `gh` and `gh api` flags that take a separate value. */
const GH_API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '--hostname', '-R', '--repo']);

function checkGhApi(args: string[]): BaselineDecision {
  let method = 'GET';
  let body = false;
  let hiddenBody = false;
  const bodyValues: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (flag === '-X' || flag === '--method') method = (inline ?? args[++i] ?? 'GET').toUpperCase();
    else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
    else if (GH_API_BODY_FLAGS.has(flag)) {
      body = true;
      const v = inline ?? args[++i] ?? '';
      bodyValues.push(v);
      if (flag === '--input' || /^[^=]*=@/.test(v)) hiddenBody = true;
    } else if (GH_API_VALUE_FLAGS.has(flag)) {
      if (inline === undefined) i++;
    } else if (!a.startsWith('-')) positional.push(a);
  }
  const write = body || method !== 'GET';
  // positional[0] is `api`.
  const endpoint = positional[1] ?? '';
  if (!write) return ALLOWED;
  if (isComputed(endpoint) || isComputed(method)) return deny(GITHUB_WRITE_REASON);
  if (BRANCH_WRITE_PATH.test(percentDecode(endpoint))) return deny(GITHUB_WRITE_REASON);
  if (/^\/?graphql$/.test(endpoint) && (hiddenBody || bodyValues.some(isComputed) || GRAPHQL_BRANCH_MUTATION.test(bodyValues.join(' ')))) {
    return deny(GITHUB_WRITE_REASON);
  }
  return ALLOWED;
}

const GITHUB_WRITE_REASON =
  'ACC blocks GitHub API writes that could merge a pull request or move a branch, and writes whose target or body it can\'t see. Push the task branch with git and let Dave merge (spec section 10, item 4).';

/** REST paths whose writes merge or move a branch, or change its protection. */
const BRANCH_WRITE_PATH = /\/git\/refs(?![\w-])|\/git\/commits(?![\w-])|\/contents\/|\/merges(?![\w-])|\/pulls\/[^/\s]+\/merge(?![\w-])|\/merge-upstream(?![\w-])|\/branches\/[^\s]+\/(rename|protection)/;

/** GraphQL mutations that merge or move a branch. */
const GRAPHQL_BRANCH_MUTATION = /mergePullRequest|enablePullRequestAutoMerge|mergeBranch|updateRefs?\b|createCommitOnBranch|createRef|deleteRef|updatePullRequestBranch/;

// ---------------------------------------------------------------------------
// HTTP clients and inline code

/** curl flags that send a body. Each makes the request a POST unless a method is set. */
const CURL_BODY_FLAGS = new Set(['-d', '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode', '-F', '--form', '--form-string', '-T', '--upload-file', '--json']);
/** wget flags that send a body. */
const WGET_BODY_FLAGS = new Set(['--post-data', '--post-file', '--body-data', '--body-file']);
/** Flags whose value is a header, a credential, or a file name rather than the URL. */
const CLIENT_VALUE_FLAGS = new Set([
  '-H', '--header', '-u', '--user', '--oauth2-bearer', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar',
  '-o', '--output', '-O', '-w', '--write-out', '-a', '--auth', '--auth-type', '-A', '--proxy-user', '--http-user', '--http-password',
  '--password', '-m', '--max-time', '--connect-timeout', '--retry', '-x', '--proxy', '--cacert', '--cert', '--key', '-r', '--range',
]);

/**
 * Judges curl, wget, httpie, xh, and similar clients. A read is always
 * allowed. A write is blocked when it goes to a GitHub path that merges or
 * moves a branch, or when ACC can't see its target or body while the command
 * names GitHub or the token.
 */
function checkNetworkClient(name: string, args: string[], line: string, unknownArgs: boolean, scan: Scan): BaselineDecision {
  let method: string | null = name === 'POST' || name === 'PUT' ? name : null;
  let body = false;
  let hiddenBody = false;
  let config = false;
  const bodyValues: string[] = [];
  const targets: string[] = [];
  const httpieStyle = name === 'http' || name === 'https' || name === 'httpie' || name === 'xh' || name === 'xhs' || name === 'curlie';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (flag === '-X' || flag === '--request' || flag === '--method') {
      method = (inline ?? args[++i] ?? '').toUpperCase();
    } else if (/^-X./.test(a)) {
      method = a.slice(2).toUpperCase();
    } else if (CURL_BODY_FLAGS.has(flag) || WGET_BODY_FLAGS.has(flag)) {
      body = true;
      const v = inline ?? args[++i] ?? '';
      bodyValues.push(v);
      if (/^@/.test(v) || flag === '-T' || flag === '--upload-file' || flag.endsWith('-file')) hiddenBody = true;
    } else if (/^-d./.test(a)) {
      body = true;
      bodyValues.push(a.slice(2));
    } else if (flag === '-K' || flag === '--config' || flag === '-:' || flag === '--next' || flag === '-i' || flag === '--input-file') {
      // A config file or URL list holds options that ACC can't see.
      config = true;
      if (flag !== '-:' && flag !== '--next' && inline === undefined) i++;
    } else if (CLIENT_VALUE_FLAGS.has(flag)) {
      if (inline === undefined) i++;
    } else if (a.startsWith('-')) {
      // Another flag. Its value, if any, is judged with the targets, which errs toward blocking.
    } else if (httpieStyle && targets.length === 0 && method === null && /^[A-Z]+$/.test(a)) {
      method = a;
    } else if (httpieStyle && /^[^\s=:/]+(:=@?|=@|@|=)(?!=)/.test(a) && targets.length > 0) {
      // An httpie data item such as `title=x` or `data:=@file.json`.
      body = true;
      bodyValues.push(a);
      if (/(:=@|=@|@)/.test(a)) hiddenBody = true;
    } else if (httpieStyle && /^[A-Za-z0-9-]+:(?!\/\/)/.test(a)) {
      // An httpie header item such as `Authorization:token`.
    } else {
      targets.push(a);
    }
  }
  const write = config || unknownArgs || body || (method !== null && method !== 'GET' && method !== 'HEAD');
  if (!write) return ALLOWED;
  scan.uncertain = true;
  const all = [...targets, ...bodyValues].join(' ');
  const githubish = /github|\/repos\/|\/graphql\b|\/api\/v3\//i.test(all);
  const tokenOrGithub = githubish || GITHUB_OR_TOKEN.test(line);
  if (githubish && BRANCH_WRITE_PATH.test(percentDecode(targets.join(' ')))) return deny(GITHUB_WRITE_REASON);
  if (GRAPHQL_BRANCH_MUTATION.test(bodyValues.join(' ')) && /graphql/i.test(all)) return deny(GITHUB_WRITE_REASON);
  const hidden =
    config || unknownArgs || targets.some(isComputed) || (method !== null && isComputed(method)) || ((hiddenBody || bodyValues.some(isComputed)) && /graphql/i.test(all));
  if (hidden && tokenOrGithub) return deny(GITHUB_WRITE_REASON);
  return ALLOWED;
}

/** Judges inline code for python, node, awk, and other interpreters. */
function checkInterpreter(name: string, words: string[], risky: boolean, unknownArgs: boolean, line: string): BaselineDecision {
  const idx = words.findIndex((w, i) => i > 0 && INLINE_CODE_FLAGS.has(w));
  let code = idx === -1 ? '' : (words[idx + 1] ?? '');
  // awk's program is its first word that is not an option. `deno eval` and `bun -e` take code too.
  if (/awk$/.test(name) && idx === -1) code = words.slice(1).find((w) => !w.startsWith('-')) ?? '';
  if ((name === 'deno' || name === 'bun') && words[1] === 'eval') code = words[2] ?? '';
  const reason =
    'ACC could not check inline code that could push, merge, deploy, or call GitHub. Run the git, gh, or sf command directly (spec section 6.7, item 18).';
  if (RISKY_TEXT.test(code) || RISKY_TEXT.test(code.replace(/['"+.\s]/g, ''))) return deny(reason);
  if (CODE_HTTP.test(code) && GITHUB_OR_TOKEN.test(code)) return deny(reason);
  if (CODE_SUBPROCESS.test(code) && /\b(git|gh|sf|sfdx|sh|bash|zsh|curl|wget)\b/.test(code)) return deny(reason);
  if (idx === -1 && code === '' && risky && unknownArgs) return deny(reason);
  if (idx === -1 && code === '' && DECODER.test(line)) return deny(ENCODED_REASON);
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
