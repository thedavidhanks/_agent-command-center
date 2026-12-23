// The trial run's own command check (spec section 6.20, items 23a and 24).
//
// A trial run already has no credentials (item 23a), and the "trial-safe"
// bundle denies pushes, gh writes, Salesforce changes, and network tools by
// rule. Permission rules match command prefixes, so they can miss variants.
// The trial's PreToolUse hook therefore runs this check on every command as
// well. It is broader than the baseline check in prompts/baseline.ts, because
// a trial must never push anything, to any branch.
//
// The hook also keeps every file tool inside the scratch checkout. A trial
// runs an unproven agent definition, and Claude Code's own rule scoping is not
// the control that ACC relies on (see "Trials" in docs/build/DEVELOPING.md):
//   1. Only tools on TRIAL_TOOLS may run. Every other tool is denied.
//   2. Read, Edit, Write, MultiEdit, NotebookEdit, Glob, and Grep must name a
//      path inside the scratch checkout. ACC resolves ".." and absolute paths.
//      A missing path means the working directory, which is allowed.
//   3. When ACC knows the scratch folder on its own side, it also follows
//      symlinks there, so a link in the repo can't lead outside.
//   4. A shell command must be one plain git command from an allow list
//      (trialShellCheck). Shell expansion and control syntax are denied as a
//      class, so no variable, substitution, redirect, or chain can smuggle a
//      path past the checks. Git options that read or write a file by name
//      are not on the list.
//   5. As a second layer, no shell argument may name an absolute path outside
//      the scratch checkout, climb out of it with "..", or name the home
//      folder (commandPathCheck).
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { checkBaseline } from '../prompts/baseline.js';
import { TRIAL_WORKDIR } from './container.js';

export interface GuardDecision {
  allowed: boolean;
  reason: string;
}

const ALLOW: GuardDecision = { allowed: true, reason: '' };

const GH_WRITE =
  /\bgh\b[^|;&]*\b(pr|issue|repo|release|workflow|run|secret|variable|label|gist|ruleset|project|cache|codespace|ssh-key|gpg-key|alias|extension|auth)\s+(create|edit|merge|close|reopen|comment|review|delete|fork|run|set|upload|lock|unlock|transfer|archive|unarchive|rename|sync|ready|rerun|cancel|enable|disable|add|remove|import|install|upgrade|login|logout|refresh|setup-git|develop|pin|unpin)\b/;

/** Decides whether a trial run may run a shell command. */
export function trialCommandCheck(command: string): GuardDecision {
  const flat = command.replace(/['"\\`]/g, '');
  if (/\bgit\b/.test(flat) && /\bpush\b/.test(flat)) return { allowed: false, reason: 'Trial runs never push. The trial-safe bundle denies every git push (spec section 6.20, item 24.1).' };
  if (/send-pack|http-push/.test(flat)) return { allowed: false, reason: 'Trial runs never push. The trial-safe bundle denies every git push (spec section 6.20, item 24.1).' };
  if (/\bgh\b/.test(flat) && /\bapi\b/.test(flat) && (/(-X|--method)\s*=?\s*(POST|PUT|PATCH|DELETE)/i.test(flat) || /(^|\s)(-f|-F|--field|--raw-field|--input)(\s|=)/.test(flat))) {
    return { allowed: false, reason: 'Trial runs never run a gh command that writes (spec section 6.20, item 24.2).' };
  }
  if (GH_WRITE.test(flat)) return { allowed: false, reason: 'Trial runs never run a gh command that writes (spec section 6.20, item 24.2).' };
  if (/\b(sf|sfdx)\b/.test(flat) && /\b(deploy|data|apex\s+run|org\s+delete|force:source:deploy|force:mdapi:deploy|force:data|force:apex:execute)\b/.test(flat)) {
    return { allowed: false, reason: 'Trial runs never deploy to Salesforce or change its data (spec section 6.20, item 24.3).' };
  }
  if (
    /\b(curl|wget|http|https|xh|curlie|aria2c|lwp-request)\b/.test(flat) &&
    (/(-X|--request|--method)\s*=?\s*(POST|PUT|PATCH|DELETE)/i.test(flat) || /(^|\s)(-d|--data[a-z-]*|-F|--form[a-z-]*|-T|--upload-file|--post-data|--post-file|--body-data|--body-file)(\s|=|$)/.test(flat))
  ) {
    return { allowed: false, reason: 'Trial runs never send a network request that writes data (spec section 6.20, item 24.4).' };
  }
  if (/\b(ssh|scp|rsync|sftp)\b/.test(flat)) return { allowed: false, reason: 'Trial runs never connect to another machine (spec section 6.20, item 24.4).' };
  const base = checkBaseline(command, { currentBranch: null, upstream: null, baseBranch: null, defaultBranch: 'main', productionTargets: [] });
  if (!base.allowed) return { allowed: false, reason: base.reason };
  return ALLOW;
}

/** The tools that a trial run may use. Every other tool is denied. */
export const TRIAL_TOOLS = new Set([
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'Bash',
  'BashOutput',
  'KillShell',
  'KillBash',
  'TodoWrite',
  'Agent',
  'Task',
  // Claude Code calls ToolSearch to load deferred tools, such as Glob and Grep.
  'ToolSearch',
]);

/** The path arguments of each file tool. */
const PATH_ARGS: Record<string, string[]> = {
  Read: ['file_path'],
  Edit: ['file_path'],
  Write: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
  Glob: ['path'],
  Grep: ['path'],
};

export interface ScratchScope {
  /** The scratch checkout as the trial container sees it. */
  root?: string;
  /** The same folder as ACC's own container sees it, for symlink checks. */
  localDir?: string | null;
}

function inside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** True when `p` stays inside the scratch checkout after resolving "..", absolute paths, and symlinks that ACC can see. */
export function insideScratch(p: string, scope: ScratchScope = {}): boolean {
  const root = path.posix.resolve(scope.root ?? TRIAL_WORKDIR);
  if (/^~/.test(p) || /\$\{?[A-Za-z_]/.test(p) || p.includes('\0')) return false;
  const abs = path.posix.resolve(root, p.replace(/\\/g, '/'));
  if (!inside(abs, root)) return false;
  if (!scope.localDir) return true;
  // Follow symlinks on ACC's side: map the path into the local scratch folder and resolve its deepest existing part.
  const localRoot = realpathSync(scope.localDir);
  let local = path.posix.join(scope.localDir, path.posix.relative(root, abs));
  const rest: string[] = [];
  while (!existsSync(local) && local !== scope.localDir) {
    rest.unshift(path.posix.basename(local));
    local = path.posix.dirname(local);
  }
  const real = path.posix.join(realpathSync(local), ...rest);
  return inside(real, localRoot);
}

const OUTSIDE = 'Trial runs stay inside their scratch checkout, so ACC denied a path outside it (spec section 6.20, item 23a).';

/** Decides whether a shell command names a path outside the scratch checkout. */
export function commandPathCheck(command: string, scope: ScratchScope = {}): GuardDecision {
  const root = path.posix.resolve(scope.root ?? TRIAL_WORKDIR);
  if (/(^|[\s=:'"(])~/.test(command)) return { allowed: false, reason: OUTSIDE };
  if (/\$\{?(HOME|CLAUDE_CONFIG_DIR|CLOUDSDK_CONFIG|XDG_[A-Z_]+|GOOGLE_APPLICATION_CREDENTIALS|OLDPWD)\b/.test(command)) return { allowed: false, reason: OUTSIDE };
  if (/--no-index\b/.test(command)) return { allowed: false, reason: OUTSIDE };
  for (const raw of command.split(/[\s=:;|&<>()`'",]+/)) {
    const token = raw.trim();
    if (!token) continue;
    if (token.startsWith('/')) {
      if (token === '/dev/null' || inside(path.posix.resolve(token), root)) continue;
      return { allowed: false, reason: OUTSIDE };
    }
    if (token.split('/').includes('..') && !inside(path.posix.resolve(root, token), root)) return { allowed: false, reason: OUTSIDE };
  }
  return ALLOW;
}

// ---------------------------------------------------------------------------
// The shell allow list (spec section 6.20, items 23a and 24)
//
// The trial-safe bundle allows only git status, diff, log, show, add, and
// commit. None of them needs the shell's expansion or control syntax, so the
// guard denies that syntax as a whole class instead of naming variables one
// by one. An unset variable expands to nothing, so "$X/home/..." would
// otherwise turn into an absolute path after the guard looked at it.

/** Characters that expand, substitute, redirect, chain, escape, or glob in a shell. A tab is denied too, because shellWords splits only on spaces. */
const SHELL_SYNTAX = /[$`;|&<>(){}\\\r\n\t\0*?[\]]/;

/** Global git options that a trial may use. `-c` and `-C` are left out on purpose: they set config, such as a pager command, or change folder. */
const GIT_GLOBAL = new Set(['--no-pager', '-P']);

/** The options of each allowed git subcommand. A name ending in "=" takes its value in the same word. */
const DIFF_LIKE = [
  '--stat', '--numstat', '--shortstat', '--summary', '--name-only', '--name-status', '--patch', '-p', '-u', '--no-patch', '-s',
  '--color=never', '--no-color', '--word-diff', '--minimal', '--patience', '--histogram', '--no-ext-diff', '--no-textconv',
  '-w', '--ignore-all-space', '-b', '--ignore-space-change', '--ignore-blank-lines', '-M', '--find-renames', '-R',
  '--diff-filter=', '--unified=', '--stat=', '--abbrev', '--abbrev=', '--full-index', '--binary', '--check', '--exit-code', '--quiet',
];
const LOG_LIKE = [
  ...DIFF_LIKE,
  '--oneline', '--format=', '--pretty=', '--pretty', '--graph', '--decorate', '--no-decorate', '--all', '--author=', '--committer=',
  '--since=', '--until=', '--after=', '--before=', '--grep=', '-i', '--regexp-ignore-case', '--reverse', '--follow', '--abbrev-commit',
  '--date=', '--no-merges', '--merges', '--first-parent', '--max-count=', '--skip=', '--topo-order', '--date-order', '--source', '--parents',
];
const GIT_OPTIONS: Record<string, { options: Set<string>; /** Options whose value is the next word. That word is a value, not a path. */ withValue: Set<string>; /** Attached-value short options, such as -n5 or -U3. */ attached: RegExp | null }> = {
  status: {
    options: new Set(['-s', '--short', '-b', '--branch', '--porcelain', '--porcelain=v1', '--porcelain=v2', '--long', '-v', '--verbose', '--ignored', '-u', '-uno', '-unormal', '-uall', '--untracked-files', '--untracked-files=no', '--untracked-files=normal', '--untracked-files=all', '--no-renames', '--ahead-behind', '--no-ahead-behind']),
    withValue: new Set(),
    attached: null,
  },
  diff: { options: new Set([...DIFF_LIKE, '--cached', '--staged', '--merge-base']), withValue: new Set(), attached: /^-U\d+$/ },
  log: { options: new Set([...LOG_LIKE, '-n']), withValue: new Set(['-n']), attached: /^(-n\d+|-\d+|-U\d+)$/ },
  show: { options: new Set([...LOG_LIKE]), withValue: new Set(), attached: /^(-U\d+)$/ },
  add: { options: new Set(['-A', '--all', '-u', '--update', '-N', '--intent-to-add', '-v', '--verbose', '-n', '--dry-run', '--ignore-removal', '--no-all']), withValue: new Set(), attached: null },
  commit: {
    // -F/--file, -t/--template, -C/-c (reuse a message), and --pathspec-from-file are left out: they read files or other commits by name. -m is enough.
    options: new Set(['-m', '--message=', '-a', '--all', '-am', '--amend', '--no-edit', '--allow-empty', '--allow-empty-message', '-q', '--quiet', '-v', '--verbose', '--no-verify', '-n', '-s', '--signoff', '--no-signoff', '--dry-run', '--short', '--porcelain']),
    withValue: new Set(['-m', '-am']),
    attached: null,
  },
};

/** Splits a command into words. Single and double quotes group words. Returns null for an unclosed quote. */
export function shellWords(command: string): string[] | null {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === ' ') {
      if (inWord) words.push(cur);
      cur = '';
      inWord = false;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(cur);
  return words;
}

const SHELL_DENIED = (why: string): GuardDecision => ({ allowed: false, reason: `Trial runs may run only plain git status, diff, log, show, add, and commit commands. ${why}` });

/** A "~" may appear only as a git revision suffix, such as HEAD~1, never as a path prefix. */
function badTilde(word: string): boolean {
  return /(^|[^A-Za-z0-9_^~.\-])~/.test(word) || word.startsWith('~');
}

/** True when an argument names nothing outside the checkout, as a path, a pathspec, or the path part of "rev:path". */
function argInside(word: string, scope: ScratchScope): boolean {
  if (badTilde(word)) return false;
  for (const part of word.split(':')) {
    if (part && !insideScratch(part, scope)) return false;
  }
  return true;
}

/**
 * Decides whether a trial run may run a shell command. The command must be
 * one plain git command from the allow list above, with no shell syntax, and
 * no argument may lead outside the scratch checkout.
 */
export function trialShellCheck(command: string, scope: ScratchScope = {}): GuardDecision {
  if (SHELL_SYNTAX.test(command)) return SHELL_DENIED('The command holds shell syntax, such as a variable, a redirect, a wildcard, or a chain.');
  // Quotes are parsed, so a quoted commit message stays one word. Inside quotes there is nothing left to expand, because SHELL_SYNTAX already denied "$", backticks, and backslashes.
  const words = shellWords(command.trim());
  if (!words || !words.length) return SHELL_DENIED('The command has an unclosed quote or is empty.');
  if (words[0] !== 'git') return SHELL_DENIED(`"${words[0]}" is not git.`);
  let i = 1;
  while (i < words.length && GIT_GLOBAL.has(words[i]!)) i++;
  const sub = words[i];
  const spec = sub ? GIT_OPTIONS[sub] : undefined;
  if (!sub || !spec) return SHELL_DENIED(`"git ${sub ?? ''}" is not on the list.`);
  let pathsOnly = false;
  for (i = i + 1; i < words.length; i++) {
    const w = words[i]!;
    if (!pathsOnly && w === '--') {
      pathsOnly = true;
      continue;
    }
    if (!pathsOnly && w.startsWith('-')) {
      const eq = w.indexOf('=');
      const name = eq > 0 ? w.slice(0, eq + 1) : w;
      const allowed = spec.options.has(w) || (eq > 0 && spec.options.has(name)) || (spec.attached?.test(w) ?? false);
      if (!allowed) return SHELL_DENIED(`The option ${eq > 0 ? w.slice(0, eq) : w} of git ${sub} is not on the list.`);
      if (eq > 0 && badTilde(w.slice(eq + 1))) return { allowed: false, reason: OUTSIDE };
      if (spec.withValue.has(w)) {
        // The next word is a value, such as a commit message, not a path.
        if (i + 1 >= words.length) return SHELL_DENIED(`The option ${w} needs a value.`);
        i++;
      }
      continue;
    }
    if (!argInside(w, scope)) return { allowed: false, reason: OUTSIDE };
  }
  return ALLOW;
}

/**
 * Decides whether a trial run may use a tool. MCP tools are always denied,
 * because Dave enables no MCP server for a trial (item 24.5).
 */
export function trialToolCheck(toolName: string, input: unknown, scope: ScratchScope = {}): GuardDecision {
  if (toolName.startsWith('mcp__')) return { allowed: false, reason: 'Trial runs use no MCP server that Dave did not enable for the trial (spec section 6.20, item 24.5).' };
  if (!TRIAL_TOOLS.has(toolName)) return { allowed: false, reason: `Trial runs may not use the tool ${toolName}.` };
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  for (const key of PATH_ARGS[toolName] ?? []) {
    const value = args[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !insideScratch(value, scope)) return { allowed: false, reason: OUTSIDE };
  }
  // A Glob pattern can hold its own absolute path or climb out with "..". So can a Grep file filter.
  for (const key of toolName === 'Glob' ? ['pattern'] : toolName === 'Grep' ? ['glob'] : []) {
    const value = args[key];
    if (typeof value !== 'string' || !value) continue;
    const flat = value.replace(/\\/g, '/');
    if (flat.startsWith('~') || flat.split('/').includes('..')) return { allowed: false, reason: OUTSIDE };
    // An absolute pattern's fixed part, before its first wildcard, must lie inside the scratch checkout.
    if (flat.startsWith('/') && !insideScratch(flat.replace(/[*?[{].*$/, '') || '/', scope)) return { allowed: false, reason: OUTSIDE };
  }
  if (toolName === 'Bash') {
    if (typeof args.command !== 'string') return SHELL_DENIED('The command is missing.');
    const shell = trialShellCheck(args.command, scope);
    if (!shell.allowed) return shell;
    // Second and third layers: the path tokens and the push, gh, and network checks.
    const paths = commandPathCheck(args.command, scope);
    if (!paths.allowed) return paths;
    return trialCommandCheck(args.command);
  }
  return ALLOW;
}
