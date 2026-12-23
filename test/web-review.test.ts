// Unit tests for the M15 pages' pure logic: the Review page's grouping, the
// labels that name a change, the before and after results, the hook install
// sentences, the host conversation and handoff sentences, and the chat's
// message links. Every name and text here is invented.
import { describe, expect, it } from 'vitest';
import type { AppliedChange, ApplyPreview, Finding, FindingGroup } from '../src/shared/review.js';
import type { ConversationMessage } from '../src/shared/sessions.js';
import { entryKeyForMessage, toEntries } from '../src/web/lib/chat-logic.js';
import {
  applyLabel,
  bringBackSentences,
  canApply,
  containerInstallState,
  continueSentences,
  effectVerdict,
  entrypointLabel,
  evidenceLabel,
  findingHolder,
  findingStateSentence,
  formatBytes,
  formatPerTask,
  formatRate,
  handoffSentences,
  historyTitle,
  installApplyLabel,
  installChangeSentence,
  isGlobalKind,
  racks,
  replaceFinding,
  seenSentence,
  sideText,
  splitFindings,
  weekLabel,
} from '../src/web/lib/review-logic.js';

function finding(id: number, extra: Partial<Finding> = {}): Finding {
  return {
    id,
    projectId: 1,
    projectName: 'garden-planner',
    conversationId: 10,
    conversationTitle: 'Add a frost calendar',
    taskId: 4,
    source: 'judge',
    messageId: null,
    reason: null,
    summary: `Finding ${id}`,
    evidence: [],
    cause: 'missing_instruction',
    signKind: 'corrected',
    proposal: { kind: 'project_rule', summary: 'Adds a rule.', text: 'Run the tests first.' },
    status: 'open',
    dismissReason: null,
    answeredBy: null,
    laterAt: null,
    createdAt: `2026-12-2${id % 10}T10:00:00Z`,
    updatedAt: '2026-12-23T10:00:00Z',
    closedAt: null,
    judgeDueAt: null,
    ...extra,
  };
}

function preview(kind: ApplyPreview['kind'], extra: Partial<ApplyPreview> = {}): ApplyPreview {
  return { findingId: 1, kind, description: ['ACC adds the rule.'], before: null, after: null, acc: true, manualChange: null, taskOffer: null, warnings: [], problems: [], planKey: 'k', ...extra };
}

describe('Review grouping', () => {
  it('moves "always allow" proposals out of the project groups', () => {
    const groups: FindingGroup[] = [
      { projectId: 1, projectName: 'garden-planner', findings: [finding(1), finding(2, { source: 'always_allow' })] },
      { projectId: 2, projectName: 'tide-tables', findings: [finding(3, { projectId: 2, source: 'always_allow' })] },
    ];
    const out = splitFindings(groups);
    expect(out.groups.map((g) => g.findings.map((f) => f.id))).toEqual([[1]]);
    expect(out.alwaysAllow.map((f) => f.id)).toEqual([3, 2]);
  });

  it('puts Later findings in their own rack, newest first', () => {
    const r = racks([finding(1), finding(3), finding(2, { laterAt: '2026-12-23T11:00:00Z' })]);
    expect(r.now.map((f) => f.id)).toEqual([3, 1]);
    expect(r.later.map((f) => f.id)).toEqual([2]);
  });

  it('replaces an open finding and drops a closed one', () => {
    const groups: FindingGroup[] = [{ projectId: 1, projectName: 'garden-planner', findings: [finding(1), finding(2)] }];
    expect(replaceFinding(groups, finding(1, { status: 'awaiting_check' }))[0]!.findings.find((f) => f.id === 1)!.status).toBe('awaiting_check');
    expect(replaceFinding(groups, finding(1, { status: 'applied' }))[0]!.findings.map((f) => f.id)).toEqual([2]);
    expect(replaceFinding([{ projectId: 1, projectName: null, findings: [finding(1)] }], finding(1, { status: 'dismissed' }))).toEqual([]);
  });
});

describe('Finding labels', () => {
  it('names the state in the holder', () => {
    expect(findingHolder(finding(1))).toEqual({ label: 'Proposed', tone: 'question' });
    expect(findingHolder(finding(1, { status: 'awaiting_check' })).label).toBe('Check');
    expect(findingHolder(finding(1, { source: 'always_allow' })).label).toBe('Allow');
    expect(findingHolder(finding(1, { source: 'dave', proposal: null })).label).toBe('Flagged');
    expect(findingHolder(finding(1, { proposal: null })).label).toBe('No change');
  });

  it('says what a flag and a "no change" finding wait for', () => {
    const now = Date.parse('2026-12-23T10:00:00Z');
    expect(findingStateSentence(finding(1, { source: 'dave', proposal: null, judgeDueAt: '2026-12-23T10:30:00Z' }), now)).toMatch(/soon/);
    expect(findingStateSentence(finding(1, { source: 'dave', proposal: null }), now)).toMatch(/not scheduled/);
    expect(findingStateSentence(finding(1, { proposal: null }), now)).toMatch(/one-time mistake/);
    expect(findingStateSentence(finding(1, { status: 'awaiting_check' }), now)).toMatch(/Press Check/);
    expect(findingStateSentence(finding(1), now)).toBeNull();
  });

  it('names the message that a link opens', () => {
    expect(evidenceLabel(14, 99, 'Add a frost calendar')).toBe('Message 14 in Add a frost calendar');
    expect(evidenceLabel(null, 99, null)).toBe('Message 99');
  });

  it('names the change on the apply button', () => {
    expect(applyLabel(preview('project_rule'), finding(1))).toBe('Apply: add the rule to ACC\u2019s project rules');
    const perm = finding(1, { proposal: { kind: 'project_permission_rule', summary: 's', behavior: 'allow', rule: 'Bash(npm test:*)' } });
    expect(applyLabel(preview('project_permission_rule'), perm)).toBe('Apply: add the ACC allow rule Bash(npm test:*)');
    const bundle = finding(1, { proposal: { kind: 'permission_bundle', summary: 's', name: 'docs-writer', behavior: 'allow', rule: 'Read' } });
    expect(applyLabel(preview('permission_bundle'), bundle)).toBe('Apply: add Read to the bundle docs-writer');
    expect(applyLabel(preview('global_claude_md'), finding(1))).toBe('Confirm: I will edit CLAUDE.md myself');
    expect(applyLabel(preview('global_style_examples'), finding(1))).toBe('Confirm: I will edit style-examples.md myself');
    const offer = { pluginKey: 'p', projectId: 3, projectName: 'plugin-repo', task: { name: 'Tighten the skill', description: 'd' }, taskPreview: null, taskPreviewError: null };
    expect(applyLabel(preview('plugin_skill', { taskOffer: offer }), finding(1))).toBe('Apply: start the task \u201cTighten the skill\u201d in plugin-repo');
  });

  it('refuses a preview with problems or a plugin change without a task offer', () => {
    expect(canApply(preview('project_rule'))).toBe(true);
    expect(canApply(preview('project_rule', { problems: ['The deny list blocks it.'] }))).toBe(false);
    expect(canApply(preview('plugin_agent'))).toBe(false);
    expect(isGlobalKind('global_claude_md')).toBe(true);
    expect(isGlobalKind('project_rule')).toBe(false);
  });
});

describe('Before and after', () => {
  const change = (effect: Partial<AppliedChange['effect']>): AppliedChange => ({
    id: 1,
    findingId: 1,
    projectId: 1,
    projectName: 'garden-planner',
    targetKind: 'project_rule',
    targetRef: null,
    signKind: 'corrected',
    description: 'Added a rule.',
    before: null,
    after: null,
    appliedAt: '2026-12-20T10:00:00Z',
    effect: {
      signKind: 'corrected',
      before: { conversations: 20, signs: 8, rate: 0.4 },
      after: { conversations: 12, signs: 2, rate: 2 / 12 },
      tooFew: false,
      message: 'm',
      ...effect,
    },
  });

  it('says whether the sign became rarer', () => {
    expect(effectVerdict(change({}))).toEqual({ text: 'fewer signs after', tone: 'ok' });
    expect(effectVerdict(change({ after: { conversations: 12, signs: 9, rate: 0.75 } })).text).toBe('more signs after');
    expect(effectVerdict(change({ tooFew: true })).text).toBe('too few conversations to tell');
    expect(effectVerdict(change({ signKind: null })).text).toBe('nothing to compare');
  });

  it('formats rates and per-task numbers', () => {
    expect(formatRate(0.4)).toBe('0.40');
    expect(formatRate(null)).toBe('none');
    expect(sideText({ conversations: 20, signs: 8, rate: 0.4 })).toBe('0.40 per conversation (8 signs in 20 conversations)');
    expect(sideText({ conversations: 0, signs: 0, rate: null })).toBe('no conversations yet');
    expect(formatPerTask(3.456)).toBe('3.5');
    expect(formatPerTask(12.4)).toBe('12');
    expect(formatPerTask(null)).toBe('none yet');
    expect(weekLabel('2026-12-21')).toMatch(/21/);
  });
});

describe('Hook install', () => {
  it('reads the container install state', () => {
    expect(containerInstallState({ available: false }).tag).toBe('not available');
    expect(containerInstallState({ available: true, settingsEntry: 'missing', hookFile: 'missing', configFile: 'missing' }).tag).toBe('not installed');
    const ok = containerInstallState({
      available: true,
      settingsEntry: 'current',
      hookFile: 'current',
      configFile: { url: 'http://host.docker.internal:4317', instance: 'daily', thisInstance: true },
    });
    expect(ok.tag).toBe('installed');
    expect(ok.sentences).toContain('The hook calls http://host.docker.internal:4317.');
    const old = containerInstallState({ available: true, settingsEntry: 'current', hookFile: 'outdated', configFile: { url: null, instance: 'dev', thisInstance: false } });
    expect(old.tag).toBe('needs attention');
    expect(old.sentences.join(' ')).toMatch(/older than this version/);
    expect(old.sentences.join(' ')).toMatch(/another ACC instance \(dev\)/);
  });

  it('says when a hook last called', () => {
    expect(seenSentence('test request', null, (x) => x)).toBe('No test request has arrived yet.');
    expect(seenSentence('test request', { at: 'T', hostname: 'desk', node: 'v22.1.0' }, (x) => `at ${x}`)).toBe('The last test request arrived at T from desk on Node 22.1.0.');
  });

  it('names every file on the apply button', () => {
    const changes = [
      { path: '/c/acc-hook/permission-hook.cjs', action: 'create' as const },
      { path: '/c/acc-hook/permission-hook.json', action: 'create' as const },
      { path: '/c/settings.json', action: 'update' as const },
    ];
    expect(installApplyLabel(changes)).toBe('Apply: write permission-hook.cjs, permission-hook.json, and settings.json');
    expect(installApplyLabel([{ path: '/c/acc-hook/permission-hook.cjs', action: 'delete' }, { path: '/c/settings.json', action: 'update' }])).toBe(
      'Apply: write settings.json and remove permission-hook.cjs',
    );
    expect(installApplyLabel([{ path: '/c/settings.json', action: 'unchanged' }])).toBe('Nothing to apply');
    expect(installChangeSentence({ path: '/c/settings.json', action: 'update' })).toBe('ACC changes /c/settings.json.');
  });
});

describe('Host conversations and the handoff', () => {
  it('titles a conversation and names where it started', () => {
    expect(historyTitle({ title: null, firstPrompt: 'Plan the beds\nand more' })).toBe('Plan the beds');
    expect(historyTitle({ title: 'Seed order', firstPrompt: 'x' })).toBe('Seed order');
    expect(historyTitle({ title: null, firstPrompt: null })).toBe('A conversation without a typed prompt');
    expect(entrypointLabel('claude-vscode')).toBe('VS Code');
    expect(entrypointLabel('cli')).toBe('terminal');
    expect(formatBytes(900)).toBe('900 bytes');
    expect(formatBytes(12_800)).toBe('13 KB');
  });

  it('says what continuing does, and warns for a live one', () => {
    expect(continueSentences({ source: 'host', live: false }, 'garden-planner')[0]).toMatch(/copies this conversation record from the host into the garden-planner runtime/);
    expect(continueSentences({ source: 'container', live: false }, 'garden-planner')).toContain('ACC copies nothing.');
    expect(continueSentences({ source: 'host', live: true }, 'g').at(-1)).toMatch(/split it into two copies/);
  });

  it('says what the handoff and the return do', () => {
    expect(handoffSentences('idle', 'wait')[0]).toBe('ACC ends its own Claude process for this conversation.');
    expect(handoffSentences('running', 'wait')[0]).toMatch(/waits up to 10 minutes/);
    expect(handoffSentences('running', 'stop')[0]).toBe('ACC first stops the reply in progress.');
    expect(bringBackSentences()).toHaveLength(2);
  });
});

describe('Chat message links', () => {
  const msg = (id: number, seq: number, origin: ConversationMessage['origin'], type: string, content: unknown): ConversationMessage => ({
    id,
    conversationId: 1,
    seq,
    origin,
    type,
    subtype: null,
    parentToolUseId: null,
    content,
    createdAt: '2026-12-23T10:00:00Z',
  });
  const messages = [
    msg(21, 1, 'dave', 'user', { message: { content: 'Water the beds' } }),
    msg(22, 2, 'sdk', 'assistant', { message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
    msg(23, 3, 'sdk', 'user', { message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'beds.txt' }] } }),
    msg(24, 4, 'sdk', 'rate_limit', {}),
  ];

  it('gives each entry its message ID', () => {
    const entries = toEntries(messages);
    expect(entries.map((e) => e.messageId)).toEqual([21, 22]);
    expect(entries[1]).toMatchObject({ kind: 'tool', resultMessageId: 23 });
  });

  it('finds the entry for a message, or the nearest earlier one', () => {
    const entries = toEntries(messages);
    expect(entryKeyForMessage(messages, entries, 21)).toBe('m21');
    expect(entryKeyForMessage(messages, entries, 23)).toBe(entries[1]!.key);
    expect(entryKeyForMessage(messages, entries, 24)).toBe(entries[1]!.key);
    expect(entryKeyForMessage(messages, entries, 999)).toBeNull();
  });
});
