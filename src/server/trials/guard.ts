// The trial run's own command check (spec section 6.20, items 23a and 24).
//
// A trial run already has no credentials (item 23a), and the "trial-safe"
// bundle denies pushes, gh writes, Salesforce changes, and network tools by
// rule. Permission rules match command prefixes, so they can miss variants.
// The trial's PreToolUse hook therefore runs this check on every command as
// well. It is broader than the baseline check in prompts/baseline.ts, because
// a trial must never push anything, to any branch.
import { checkBaseline } from '../prompts/baseline.js';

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

/** Decides whether a trial run may use a tool. MCP tools are always denied, because Dave enables no MCP server for a trial (item 24.5). */
export function trialToolCheck(toolName: string, input: unknown): GuardDecision {
  if (toolName.startsWith('mcp__')) return { allowed: false, reason: 'Trial runs use no MCP server that Dave did not enable for the trial (spec section 6.20, item 24.5).' };
  const command = (input as { command?: unknown } | null)?.command;
  if (typeof command === 'string') return trialCommandCheck(command);
  return ALLOW;
}
