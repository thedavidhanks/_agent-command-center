// Checks and combines Claude Code permission rules for permission bundles
// (spec section 5, item 8, and section 6.12, item 3).
//
// A rule is "Tool" or "Tool(specifier)". An MCP rule is "mcp__<server>" or
// "mcp__<server>__<tool>". The checks here catch typing mistakes before a
// bundle reaches a settings file. Claude Code adds tools over time, so an
// unknown tool name that is well formed only earns a warning.
import type { RuleProblem } from '../../shared/catalog.js';
import { InvalidInputError } from '../git/errors.js';

/** The longest rule that ACC accepts. */
export const MAX_RULE_LENGTH = 500;

/** Tool names that Claude Code knows today. Other capitalized names earn a warning. */
export const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'Skill',
  'TodoWrite',
  'KillShell',
  'BashOutput',
  'ExitPlanMode',
  'SlashCommand',
]);

const TOOL_NAME = /^[A-Z][A-Za-z0-9]*$/;
const MCP_SERVER = /^[A-Za-z0-9-][A-Za-z0-9_-]*$/;
const MCP_TOOL = /^(?:[A-Za-z0-9_-]+\*?|\*)$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface RuleCheck {
  error: string | null;
  warning: string | null;
}

/** A bad bundle. The route sends `problems` with the 400 response. */
export class RuleValidationError extends InvalidInputError {
  constructor(readonly problems: RuleProblem[]) {
    super(
      `Some permission rules are not valid. ${problems
        .map((p) => `The ${p.list} rule "${p.rule}" has a problem: ${p.message}`)
        .join(' ')}`,
    );
    this.name = 'RuleValidationError';
  }
}

function ok(warning: string | null = null): RuleCheck {
  return { error: null, warning };
}

function fail(error: string): RuleCheck {
  return { error, warning: null };
}

/** Returns true when every parenthesis in the text has a partner in the right order. */
function balanced(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function checkMcp(name: string, hasSpecifier: boolean): RuleCheck {
  if (hasSpecifier) return fail('An MCP rule can\'t have a specifier in parentheses.');
  const rest = name.slice('mcp__'.length);
  const split = rest.indexOf('__');
  const server = split === -1 ? rest : rest.slice(0, split);
  const tool = split === -1 ? null : rest.slice(split + 2);
  if (!server || !MCP_SERVER.test(server)) {
    return fail('The MCP server name may use only letters, digits, underscores, and hyphens.');
  }
  if (tool !== null && !MCP_TOOL.test(tool)) {
    return fail('The MCP tool name may use only letters, digits, underscores, and hyphens, with an optional "*" at the end.');
  }
  return ok();
}

/** Checks one rule. The rule is trimmed first. */
export function validateRule(raw: string): RuleCheck {
  const rule = typeof raw === 'string' ? raw.trim() : '';
  if (!rule) return fail('The rule is empty.');
  if (rule.length > MAX_RULE_LENGTH) return fail(`The rule is longer than ${MAX_RULE_LENGTH} characters.`);
  if (CONTROL.test(rule)) return fail('The rule contains a line break or another control character.');

  const open = rule.indexOf('(');
  let name = rule;
  let specifier: string | null = null;
  if (open === -1) {
    if (rule.includes(')')) return fail('The rule has a closing parenthesis without an opening one.');
  } else {
    if (!rule.endsWith(')')) return fail('The rule opens a parenthesis but does not end with a closing one.');
    name = rule.slice(0, open);
    specifier = rule.slice(open + 1, -1);
    if (!balanced(specifier)) return fail('The parentheses in the rule do not balance.');
  }

  if (name.startsWith('mcp__')) return checkMcp(name, specifier !== null);

  if (!TOOL_NAME.test(name)) {
    return fail('The tool name must start with a capital letter and use only letters and digits, such as "Bash" or "Read".');
  }
  if (specifier !== null) {
    if (!specifier.trim()) return fail(`The specifier in parentheses is empty. Write "${name}" alone to match every use.`);
    if (name === 'Bash') {
      const at = specifier.indexOf(':*');
      if (at !== -1 && at !== specifier.length - 2) {
        return fail('A Bash rule may use ":*" only at the very end, such as "Bash(git status:*)".');
      }
    }
  }
  if (!KNOWN_TOOLS.has(name)) {
    return ok(`Claude Code has no tool named "${name}" that ACC knows of. Check the spelling.`);
  }
  return ok();
}

/** Trims each rule, drops empty ones, and drops repeats while keeping the first order. */
export function normalizeRules(list: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const rule = raw.trim();
    if (!rule || seen.has(rule)) continue;
    seen.add(rule);
    out.push(rule);
  }
  return out;
}

/**
 * Checks both lists after normalizing them. Blank lines are therefore ignored,
 * which suits a text box where Dave types one rule per line.
 */
export function validateRules(allow: string[], deny: string[]): { problems: RuleProblem[]; warnings: RuleProblem[] } {
  const problems: RuleProblem[] = [];
  const warnings: RuleProblem[] = [];
  const lists: [RuleProblem['list'], string[]][] = [
    ['allow', allow],
    ['deny', deny],
  ];
  for (const [list, rules] of lists) {
    for (const rule of normalizeRules(rules)) {
      const check = validateRule(rule);
      if (check.error) problems.push({ rule, list, message: check.error });
      if (check.warning) warnings.push({ rule, list, message: check.warning });
    }
  }
  return { problems, warnings };
}

/**
 * Joins bundles in order and drops repeats. A rule that appears in any deny
 * list leaves the allow list. Claude Code lets deny win anyway, and the
 * written settings file stays clearer this way.
 */
export function mergeBundles(bundles: { allow: string[]; deny: string[] }[]): { allow: string[]; deny: string[] } {
  const deny = normalizeRules(bundles.flatMap((b) => b.deny));
  const denied = new Set(deny);
  const allow = normalizeRules(bundles.flatMap((b) => b.allow)).filter((r) => !denied.has(r));
  return { allow, deny };
}
