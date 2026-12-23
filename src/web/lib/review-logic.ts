// Pure logic for the M15 pages: the Review page (spec sections 6.19 and 6.20,
// items 1 and 3), the hook settings (section 6.7, items 6 to 15), and the host
// conversations and VS Code handoff (section 6.15). Every sentence that names
// an effect lives here, so Vitest checks the wording without a browser.
import type { HistoryEntry } from '../../shared/history.js';
import type { AppliedChange, ApplyPreview, Finding, FindingCause, FindingGroup, FindingSource, ProposalKind, SignKind } from '../../shared/review.js';
import { joinAnd } from './phase3-logic.js';

// ---- Labels ------------------------------------------------------------------

export const SIGN_LABEL: Record<SignKind, string> = {
  interrupted: 'Interrupted',
  corrected: 'Corrected',
  denied: 'Denied',
  needless_question: 'Needless question',
  repeated_failure: 'Repeated failure',
  outlier: 'Outlier',
  restarted: 'Restarted',
  compacted: 'Compacted mid-task',
};

export const CAUSE_SENTENCE: Record<FindingCause, string> = {
  missing_instruction: 'The likely cause is a missing instruction.',
  wrong_instruction: 'The likely cause is a wrong instruction.',
  missing_tool_or_permission: 'The likely cause is a missing tool or permission.',
  ignored_rule: 'The likely cause is an agent that ignored a rule.',
  unclear_request: 'The likely cause is an unclear request.',
};

export const TARGET_LABEL: Record<ProposalKind, string> = {
  project_rule: 'ACC project rule',
  project_permission_rule: 'ACC permission rule',
  project_agent: 'ACC project agent',
  project_skill: 'ACC project skill',
  permission_bundle: 'Permission bundle',
  global_claude_md: 'Global CLAUDE.md',
  global_style_examples: 'Global style-examples.md',
  plugin_skill: 'Plugin skill',
  plugin_agent: 'Plugin agent',
};

/** True for a change that Dave makes by hand in his global files (spec section 6.19, item 16). */
export function isGlobalKind(kind: ProposalKind | null | undefined): boolean {
  return kind === 'global_claude_md' || kind === 'global_style_examples';
}

/** The words and tint of a finding's strip holder. The holder always names the state in words (the Holder Rule). */
export function findingHolder(f: Finding): { label: string; tone: 'question' | 'failure' | 'permission' | 'neutral' } {
  if (f.status === 'awaiting_check') return { label: 'Check', tone: 'question' };
  if (f.source === 'always_allow') return { label: 'Allow', tone: 'permission' };
  // An adopted agent whose live pass rate fell below its trial (spec section 6.20, item 32).
  if (f.source === 'adoption' && !f.proposal) return { label: 'Below trial', tone: 'failure' };
  if (f.source === 'dave' && !f.proposal) return { label: 'Flagged', tone: 'failure' };
  if (!f.proposal) return { label: 'No change', tone: 'neutral' };
  return { label: 'Proposed', tone: 'question' };
}

// ---- Grouping ----------------------------------------------------------------

/** Where a finding came from, as the strip says it. Each source has its own words (spec sections 6.19 and 6.20, items 3 and 32). */
export function findingSourceLabel(source: FindingSource): string {
  switch (source) {
    case 'dave':
      return 'from your flag';
    case 'always_allow':
      return 'from repeated approvals';
    case 'adoption':
      return 'from an adopted agent\u2019s live numbers';
    case 'judge':
      return 'from the judge';
  }
}

/** Splits the open findings into the main list and the "always allow" proposals (spec section 6.20, item 3). */
export function splitFindings(groups: FindingGroup[]): { groups: FindingGroup[]; alwaysAllow: Finding[] } {
  const alwaysAllow: Finding[] = [];
  const rest: FindingGroup[] = [];
  for (const g of groups) {
    const main = g.findings.filter((f) => f.source !== 'always_allow');
    alwaysAllow.push(...g.findings.filter((f) => f.source === 'always_allow'));
    if (main.length > 0) rest.push({ ...g, findings: main });
  }
  alwaysAllow.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { groups: rest, alwaysAllow };
}

/** Splits a group's findings into the current rack and the Later rack. Each keeps the newest first. */
export function racks(findings: Finding[]): { now: Finding[]; later: Finding[] } {
  const byNewest = (a: Finding, b: Finding) => b.createdAt.localeCompare(a.createdAt);
  return {
    now: findings.filter((f) => !f.laterAt).sort(byNewest),
    later: findings.filter((f) => f.laterAt).sort(byNewest),
  };
}

/** Replaces one finding in the groups, or removes it when it is no longer open. */
export function replaceFinding(groups: FindingGroup[], f: Finding): FindingGroup[] {
  const open = f.status === 'open' || f.status === 'awaiting_check';
  return groups
    .map((g) => ({ ...g, findings: g.findings.filter((x) => x.id !== f.id).concat(open && g.projectId === f.projectId ? [f] : []) }))
    .filter((g) => g.findings.length > 0);
}

// ---- Sentences for findings ----------------------------------------------------------

/** A short title for one message link, such as "Message 14 in Add grade filters". */
export function evidenceLabel(seq: number | null, messageId: number, conversationTitle: string | null): string {
  const what = seq !== null ? `Message ${seq}` : `Message ${messageId}`;
  return conversationTitle ? `${what} in ${conversationTitle}` : what;
}

/** What the strip says about the finding's state, in full sentences. */
export function findingStateSentence(f: Finding, now = Date.now()): string | null {
  if (f.status === 'awaiting_check') return 'ACC waits for you to make the change by hand. Press Check when you have made it.';
  if (f.source === 'dave' && !f.proposal) {
    if (f.judgeDueAt) {
      const due = Date.parse(f.judgeDueAt);
      return due > now ? 'The judge looks at this conversation soon. Its findings replace this flag.' : 'The judge is due to look at this conversation. Its findings replace this flag.';
    }
    return 'The judge has not scheduled this conversation yet.';
  }
  if (f.source === 'adoption' && !f.proposal) {
    return 'ACC proposes no change for this agent. Compare its live calls with its trial under Adopted agents, then change the agent or dismiss the finding.';
  }
  if (f.source === 'adoption') return 'ACC proposes the next stronger model for this agent. The preview shows the change before anything happens.';
  if (!f.proposal) return 'The judge proposes no change, because the cause looks like a one-time mistake. Dismiss it when you have read it.';
  return null;
}

/**
 * The label of the button that confirms a proposed change. It names what ACC
 * writes, as anti-goal 2 asks.
 */
export function applyLabel(p: ApplyPreview, f: Finding): string {
  const c = f.proposal;
  switch (p.kind) {
    case 'project_rule':
      return 'Apply: add the rule to ACC\u2019s project rules';
    case 'project_permission_rule':
      return `Apply: add the ACC ${c?.behavior ?? 'allow'} rule ${c?.rule ?? ''}`.trim();
    case 'project_agent':
      return `Apply: save the ACC project agent ${c?.name ?? ''}`.trim();
    case 'project_skill':
      return `Apply: save the ACC project skill ${c?.name ?? ''}`.trim();
    case 'permission_bundle':
      return `Apply: add ${c?.rule ?? 'the rule'} to the bundle ${c?.name ?? ''}`.trim();
    case 'global_claude_md':
      return 'Confirm: I will edit CLAUDE.md myself';
    case 'global_style_examples':
      return 'Confirm: I will edit style-examples.md myself';
    case 'plugin_skill':
    case 'plugin_agent':
      return p.taskOffer ? `Apply: start the task \u201c${p.taskOffer.task.name}\u201d in ${p.taskOffer.projectName}` : 'Apply';
  }
}

/** True when the preview may be confirmed. */
export function canApply(p: ApplyPreview): boolean {
  if (p.problems.length > 0) return false;
  if (p.kind === 'plugin_skill' || p.kind === 'plugin_agent') return p.taskOffer !== null;
  return true;
}

// ---- Rates and interactions ----------------------------------------------------------

/** A rate of signs per conversation, such as "0.25". */
export function formatRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return 'none';
  return rate.toFixed(2);
}

/** One side of a comparison, such as "0.40 per conversation (8 signs in 20 conversations)". */
export function sideText(side: { conversations: number; signs: number; rate: number | null }): string {
  const convs = `${side.conversations} ${side.conversations === 1 ? 'conversation' : 'conversations'}`;
  if (side.conversations === 0) return 'no conversations yet';
  return `${formatRate(side.rate)} per conversation (${side.signs} ${side.signs === 1 ? 'sign' : 'signs'} in ${convs})`;
}

/** The result of an applied change in one phrase (spec section 6.19, items 20 and 21). */
export function effectVerdict(c: AppliedChange): { text: string; tone: 'ok' | 'warn' | 'neutral' } {
  const e = c.effect;
  if (!e.signKind) return { text: 'nothing to compare', tone: 'neutral' };
  if (e.tooFew) return { text: 'too few conversations to tell', tone: 'neutral' };
  const b = e.before.rate ?? 0;
  const a = e.after.rate ?? 0;
  if (a < b) return { text: 'fewer signs after', tone: 'ok' };
  if (a > b) return { text: 'more signs after', tone: 'warn' };
  return { text: 'no change in the rate', tone: 'neutral' };
}

/** Interactions per finished task, such as "3.5", or "none yet". */
export function formatPerTask(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return 'none yet';
  return n >= 10 ? n.toFixed(0) : n.toFixed(1);
}

/** A week start as "Dec 21". */
export function weekLabel(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// ---- Hook install ----------------------------------------------------------------------

export interface ContainerStatusLike {
  available: boolean;
  target?: string;
  settingsEntry?: 'current' | 'different' | 'missing';
  hookFile?: 'current' | 'outdated' | 'missing';
  configFile?: 'missing' | { url: string | null; instance: string | null; thisInstance: boolean };
}

/** The install's state as a tag and full sentences. */
export function containerInstallState(s: ContainerStatusLike): { tag: string; tone: 'ok' | 'warn' | 'neutral'; sentences: string[] } {
  if (!s.available) {
    return { tag: 'not available', tone: 'neutral', sentences: ['ACC has no Claude settings folder for the dev container install, so it can neither read nor write the install.'] };
  }
  const missing = s.settingsEntry === 'missing' && s.hookFile === 'missing' && s.configFile === 'missing';
  if (missing) return { tag: 'not installed', tone: 'neutral', sentences: ['The hook is not installed in the shared Claude settings folder.'] };
  const out: string[] = [];
  if (s.settingsEntry === 'current') out.push('The settings entry is in place.');
  else if (s.settingsEntry === 'different') out.push('settings.json holds a different ACC hook entry. Install again to replace it.');
  else out.push('settings.json has no ACC hook entry.');
  if (s.hookFile === 'current') out.push('The hook program is current.');
  else if (s.hookFile === 'outdated') out.push('The hook program is older than this version of ACC. Install again to update it.');
  else out.push('The hook program is missing.');
  const cfg = s.configFile;
  if (!cfg || cfg === 'missing') out.push('The hook config file is missing.');
  else if (!cfg.thisInstance) out.push(`The hook config file belongs to another ACC instance${cfg.instance ? ` (${cfg.instance})` : ''}.`);
  else out.push(`The hook calls ${cfg.url ?? 'this instance'}.`);
  const ok = s.settingsEntry === 'current' && s.hookFile === 'current' && cfg !== undefined && cfg !== 'missing' && cfg.thisInstance;
  return { tag: ok ? 'installed' : 'needs attention', tone: ok ? 'ok' : 'warn', sentences: out };
}

/** When ACC last heard from a hook, in one sentence. */
export function seenSentence(what: 'test request' | 'prompt', seen: { at: string; hostname?: string | null; node?: string | null; platform?: string | null } | null, time: (iso: string) => string): string {
  if (!seen) return what === 'test request' ? 'No test request has arrived yet.' : 'No prompt has arrived from this install yet.';
  const from = seen.hostname ? ` from ${seen.hostname}` : '';
  const node = seen.node ? ` on Node ${seen.node.replace(/^v/, '')}` : '';
  return `The last ${what} arrived ${time(seen.at)}${from}${node}.`;
}

/** One sentence per file that the install changes. */
export function installChangeSentence(c: { path: string; action: 'create' | 'update' | 'delete' | 'unchanged' }): string {
  switch (c.action) {
    case 'create':
      return `ACC creates ${c.path}.`;
    case 'update':
      return `ACC changes ${c.path}.`;
    case 'delete':
      return `ACC removes ${c.path}.`;
    case 'unchanged':
      return `${c.path} stays as it is.`;
  }
}

function base(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

/** The apply button's label. It names every file that ACC writes or removes. */
export function installApplyLabel(changes: { path: string; action: string }[]): string {
  const write = changes.filter((c) => c.action === 'create' || c.action === 'update').map((c) => base(c.path));
  const remove = changes.filter((c) => c.action === 'delete').map((c) => base(c.path));
  const parts: string[] = [];
  if (write.length) parts.push(`write ${joinAnd(write)}`);
  if (remove.length) parts.push(`remove ${joinAnd(remove)}`);
  return parts.length ? `Apply: ${parts.join(' and ')}` : 'Nothing to apply';
}

// ---- Host conversations and the handoff --------------------------------------------------

/** A record size, such as "940 bytes", "12 KB", or "3.4 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(n || 0))} bytes`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** The title of a listed conversation. */
export function historyTitle(e: Pick<HistoryEntry, 'title' | 'firstPrompt'>): string {
  const t = e.title?.trim() || e.firstPrompt?.split('\n')[0]?.trim();
  if (!t) return 'A conversation without a typed prompt';
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** Where a conversation started, from Claude Code's entrypoint. */
export function entrypointLabel(entrypoint: string | null): string | null {
  if (!entrypoint) return null;
  if (entrypoint.includes('vscode')) return 'VS Code';
  if (entrypoint === 'cli') return 'terminal';
  if (entrypoint.startsWith('sdk')) return 'an SDK';
  return entrypoint;
}

/** What "Continue in ACC" does, in full sentences (spec section 6.15, items 3, 3a, and 4). */
export function continueSentences(e: Pick<HistoryEntry, 'source' | 'live'>, projectName: string): string[] {
  const out =
    e.source === 'host'
      ? [
          `ACC copies this conversation record from the host into the ${projectName} runtime and resumes it there.`,
          'The copy on the host stays unchanged.',
        ]
      : [`ACC resumes this conversation in the ${projectName} dev container, where its record already lives.`, 'ACC copies nothing.'];
  out.push('ACC imports the earlier messages, so the chat shows the whole conversation.');
  if (e.live) out.push('The conversation looks live, so continuing it now would split it into two copies.');
  return out;
}

/** What "Continue in VS Code" does (spec section 6.15, item 6). */
export function handoffSentences(state: string, whenBusy: 'wait' | 'stop'): string[] {
  const out: string[] = [];
  if (state === 'running') {
    out.push(whenBusy === 'stop' ? 'ACC first stops the reply in progress.' : 'ACC first waits up to 10 minutes for the reply in progress to finish.');
  }
  if (state === 'waiting') out.push('ACC first stops the reply, because the agent waits for an answer.');
  out.push('ACC ends its own Claude process for this conversation.');
  out.push('ACC then gives you a link that opens VS Code inside the same container, and the command that resumes the conversation there.');
  out.push('ACC refuses new messages until you bring the conversation back.');
  return out;
}

/** What "Bring back to ACC" does (spec section 6.15, item 9). */
export function bringBackSentences(): string[] {
  return [
    'ACC reads the part of the conversation that VS Code added and stores it in this chat.',
    'Your next message here resumes the same session, so ACC measures the conversation as one.',
  ];
}
