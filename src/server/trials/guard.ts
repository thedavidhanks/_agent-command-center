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
//   4. A shell command may not name an absolute path outside the scratch
//      checkout, a path that climbs out of it with "..", the home folder, or
//      a variable that points at Claude's or gcloud's state.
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
  if (toolName === 'Bash' && typeof args.command === 'string') {
    const paths = commandPathCheck(args.command, scope);
    if (!paths.allowed) return paths;
    return trialCommandCheck(args.command);
  }
  return ALLOW;
}
