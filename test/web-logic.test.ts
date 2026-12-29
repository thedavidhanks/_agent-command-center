// Unit tests for the front end's pure logic (milestone M7): prompt answers,
// keyboard shortcuts, chat entries, and formatting.
import { describe, expect, it } from 'vitest';
import { mergeMessages, splitFences, toEntries, toolSummary } from '../src/web/lib/chat-logic.js';
import { formatCost, formatDuration, formatTokens, modelName, waited } from '../src/web/lib/format.js';
import { modelHasAutoMode, PERMISSION_MODES } from '../src/shared/sessions.js';
import { isModeKey, nextMode } from '../src/web/lib/permission-mode.js';
import { isTextEntry, optionKey, queueKey, step } from '../src/web/lib/keyboard.js';
import {
  buildAnswer,
  chooseOther,
  emptyDraft,
  isRecommended,
  parseQuestions,
  permissionView,
  suggestedRule,
  toggleOption,
} from '../src/web/lib/prompt-logic.js';
import type { ConversationMessage } from '../src/shared/sessions.js';

const INPUT = {
  questions: [
    {
      question: 'Which scale?',
      header: 'Scale',
      multiSelect: false,
      options: [
        { label: 'V scale (Recommended)', description: 'Used by the gym.' },
        { label: 'Font scale', description: '' },
      ],
    },
    { question: 'Which pages?', multiSelect: true, options: [{ label: 'List' }, { label: 'Log' }] },
    { header: 'broken' },
  ],
};

describe('parseQuestions', () => {
  it('reads questions and options and marks the recommended option', () => {
    const qs = parseQuestions(INPUT);
    expect(qs).toHaveLength(2);
    expect(qs[0]!.options[0]).toEqual({ label: 'V scale (Recommended)', display: 'V scale', description: 'Used by the gym.', recommended: true });
    expect(qs[0]!.options[1]!.recommended).toBe(false);
    expect(qs[0]!.options[1]!.description).toBeNull();
    expect(qs[1]!.multiSelect).toBe(true);
    expect(qs[1]!.header).toBeNull();
  });

  it('returns nothing for malformed input', () => {
    expect(parseQuestions(null)).toEqual([]);
    expect(parseQuestions({ questions: 'x' })).toEqual([]);
  });

  it('accepts other recommendation markers', () => {
    expect(isRecommended({ label: 'A', recommended: true })).toBe(true);
    expect(isRecommended({ label: 'A', description: 'Recommended because it is simple.' })).toBe(true);
    expect(isRecommended({ label: 'A', description: 'Not the usual choice.' })).toBe(false);
  });
});

describe('buildAnswer', () => {
  const qs = parseQuestions(INPUT);

  it('lists unanswered questions', () => {
    const { missing } = buildAnswer(qs, qs.map(emptyDraft));
    expect(missing).toEqual(['Which scale?', 'Which pages?']);
  });

  it('keys answers by question text, with lists for multi-select and free text for Other', () => {
    let d0 = toggleOption(qs[0]!, emptyDraft(), 'Font scale');
    d0 = toggleOption(qs[0]!, d0, 'V scale (Recommended)');
    let d1 = toggleOption(qs[1]!, emptyDraft(), 'Log');
    d1 = toggleOption(qs[1]!, d1, 'List');
    d1 = { ...chooseOther(qs[1]!, d1), other: '  Leaderboard ' };
    const { answer, missing } = buildAnswer(qs, [d0, d1]);
    expect(missing).toEqual([]);
    expect(answer).toEqual({
      decision: 'answer',
      answers: { 'Which scale?': 'V scale (Recommended)', 'Which pages?': ['List', 'Log', 'Leaderboard'] },
    });
  });

  it('uses Other instead of a picked option on a single-select question', () => {
    const d0 = { ...chooseOther(qs[0]!, toggleOption(qs[0]!, emptyDraft(), 'Font scale')), other: 'Ewbank' };
    expect(d0.selected).toEqual([]);
    const { answer } = buildAnswer([qs[0]!], [d0]);
    expect(answer.answers).toEqual({ 'Which scale?': 'Ewbank' });
    expect(buildAnswer([qs[0]!], [{ ...d0, other: ' ' }]).missing).toEqual(['Which scale?']);
  });
});

describe('permission prompts', () => {
  it('shows the command first and the other fields as details', () => {
    const v = permissionView({ toolName: 'Bash', input: { command: 'npm test', description: 'Run tests', timeout: 5 } });
    expect(v.primary).toBe('npm test');
    expect(v.primaryLabel).toBe('Command');
    // The description shows as "The agent says" (spec section 6.7, item 22).
    expect(v.agentSays).toBe('Run tests');
    expect(v.details).toEqual([['timeout', '5']]);
  });

  it('keeps a description in the details for a tool that is not Bash', () => {
    const v = permissionView({ toolName: 'mcp__x__do', input: { description: 'A field of the tool', url: 'https://example.com' } });
    expect(v.agentSays).toBeNull();
    expect(v.details).toEqual([['description', 'A field of the tool']]);
  });

  it("builds the allow-always rule from Claude Code's suggestion", () => {
    expect(suggestedRule({ suggestions: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }] })).toBe('Bash(npm test:*)');
    expect(suggestedRule({ suggestions: [{ type: 'addRules', rules: [{ toolName: 'WebFetch' }] }] })).toBe('WebFetch');
    expect(suggestedRule({ suggestions: [{ type: 'setMode', mode: 'acceptEdits' }] })).toBeNull();
    expect(suggestedRule({ suggestions: [] })).toBeNull();
  });
});

describe('permission mode', () => {
  it('goes through the four modes and back to the first', () => {
    const seen = [nextMode('acceptEdits', PERMISSION_MODES)];
    while (seen.length < 4) seen.push(nextMode(seen.at(-1)!, PERMISSION_MODES));
    expect(seen).toEqual(['plan', 'default', 'auto', 'acceptEdits']);
    expect(nextMode('default', ['acceptEdits', 'plan', 'default'])).toBe('acceptEdits');
  });

  it('knows which models have auto mode', () => {
    for (const id of ['claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-sonnet-4-6[1m]', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-opus-5-5', 'my-own-model', null]) {
      expect(modelHasAutoMode(id), String(id)).toBe(true);
    }
    for (const id of ['claude-haiku-4-5', 'claude-haiku-4-5@20251001', 'claude-sonnet-4-5', 'claude-opus-4-5-20251101', 'claude-sonnet-4-20250514', 'claude-opus-4-1', 'claude-3-5-sonnet-20241022']) {
      expect(modelHasAutoMode(id), id).toBe(false);
    }
  });

  it('takes Shift+Tab only, so Tab still leaves the message box', () => {
    expect(isModeKey({ key: 'Tab', shiftKey: true })).toBe(true);
    expect(isModeKey({ key: 'Tab', shiftKey: false })).toBe(false);
    expect(isModeKey({ key: 'Tab', shiftKey: true, ctrlKey: true })).toBe(false);
    expect(isModeKey({ key: 'Enter', shiftKey: true })).toBe(false);
  });

  it('shows the text of a plan', () => {
    expect(permissionView({ toolName: 'ExitPlanMode', input: { plan: '1. Do it.' } })).toMatchObject({ primary: '1. Do it.', primaryLabel: 'Plan', details: [] });
  });
});

it('modelName shortens a plain model ID and keeps any other', () => {
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5');
  expect(modelName('claude-haiku-4-5')).toBe('Haiku 4.5');
  expect(modelName('claude-opus-5-5[1m]')).toBe('claude-opus-5-5[1m]');
  expect(modelName('claude-3-opus-20240229')).toBe('claude-3-opus-20240229');
});

describe('queueKey', () => {
  const out = { inField: false, inBay: false };
  it('maps letters outside fields', () => {
    expect(queueKey({ key: 'j' }, out)).toBe('next');
    expect(queueKey({ key: 'l' }, out)).toBe('later');
    expect(queueKey({ key: 'd' }, out)).toBe('resolve');
    expect(queueKey({ key: 'y' }, out)).toBe('allowOnce');
    expect(queueKey({ key: '?' }, out)).toBe('help');
  });
  it('ignores keys in fields and with modifiers, except Escape', () => {
    expect(queueKey({ key: 'j' }, { inField: true, inBay: true })).toBeNull();
    expect(queueKey({ key: 'Escape' }, { inField: true, inBay: false })).toBe('escape');
    expect(queueKey({ key: 'l', ctrlKey: true }, out)).toBeNull();
  });
  it('moves with arrows only inside the bay', () => {
    expect(queueKey({ key: 'ArrowDown' }, out)).toBeNull();
    expect(queueKey({ key: 'ArrowDown' }, { inField: false, inBay: true })).toBe('next');
  });
  it('lets a held key repeat only movement, so it cannot act on the next alert', () => {
    expect(queueKey({ key: 'y', repeat: true }, out)).toBeNull();
    expect(queueKey({ key: 'd', repeat: true }, out)).toBeNull();
    expect(queueKey({ key: 'l', repeat: true }, out)).toBeNull();
    expect(queueKey({ key: 'j', repeat: true }, out)).toBe('next');
    expect(queueKey({ key: 'ArrowUp', repeat: true }, { inField: false, inBay: true })).toBe('prev');
  });
  it('maps number keys to options only inside the bay and never on repeat', () => {
    const bay = { inField: false, inBay: true };
    expect(optionKey({ key: '1' }, bay)).toBe(0);
    expect(optionKey({ key: '9' }, bay)).toBe(8);
    expect(optionKey({ key: '0' }, bay)).toBeNull();
    expect(optionKey({ key: '1' }, out)).toBeNull();
    expect(optionKey({ key: '1', repeat: true }, bay)).toBeNull();
    expect(optionKey({ key: '1' }, { inField: true, inBay: true })).toBeNull();
  });
  it('treats radio buttons and checkboxes as controls, not text fields', () => {
    expect(isTextEntry('INPUT', 'radio', false)).toBe(false);
    expect(isTextEntry('INPUT', 'checkbox', false)).toBe(false);
    expect(isTextEntry('INPUT', null, false)).toBe(true);
    expect(isTextEntry('INPUT', 'search', false)).toBe(true);
    expect(isTextEntry('TEXTAREA', null, false)).toBe(true);
    expect(isTextEntry('BUTTON', null, false)).toBe(false);
    expect(isTextEntry('DIV', null, true)).toBe(true);
  });
  it('steps through a list and stops at the ends', () => {
    expect(step([], null, 1)).toBeNull();
    expect(step([4, 5, 6], null, 1)).toBe(4);
    expect(step([4, 5, 6], null, -1)).toBe(6);
    expect(step([4, 5, 6], 6, 1)).toBe(6);
    expect(step([4, 5, 6], 5, -1)).toBe(4);
  });
});

function msg(id: number, origin: ConversationMessage['origin'], type: string, content: unknown, extra: Partial<ConversationMessage> = {}): ConversationMessage {
  return { id, conversationId: 1, seq: id, origin, type, subtype: null, parentToolUseId: null, content, createdAt: '2026-12-23T10:00:00Z', ...extra };
}

describe('toEntries', () => {
  it('turns stored messages into chat entries and joins tool results', () => {
    const entries = toEntries([
      msg(1, 'sdk', 'system', { type: 'system', subtype: 'init', model: 'claude-opus-5-5', cwd: '/w' }, { subtype: 'init' }),
      msg(2, 'dave', 'user', { type: 'user', message: { role: 'user', content: 'Fix it' } }),
      msg(3, 'sdk', 'assistant', {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la\nmore' } }] },
      }),
      msg(4, 'sdk', 'user', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a b' }], is_error: true }] } }),
      msg(5, 'sdk', 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'Helper says hi' }] } }, { parentToolUseId: 't0' }),
      msg(6, 'sdk', 'result', { type: 'result', subtype: 'success', duration_ms: 4200, num_turns: 2, total_cost_usd: 0.123 }, { subtype: 'success' }),
      msg(7, 'acc', 'acc_baseline_block', { command: 'gh pr merge 3', reason: 'ACC never merges.' }),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['system', 'dave', 'text', 'tool', 'text', 'result', 'note']);
    expect(entries[0]).toMatchObject({ text: 'The session started with model claude-opus-5-5, in /w.' });
    expect(entries[1]).toMatchObject({ text: 'Fix it' });
    expect(entries[3]).toMatchObject({ name: 'Bash', summary: 'ls -la', result: 'a b', isError: true });
    expect(entries[4]).toMatchObject({ helper: true });
    expect(entries[5]).toMatchObject({ ok: true, text: 'The reply finished: 4 s, 2 turns, $0.12.' });
    expect(entries[6]).toMatchObject({ tone: 'warn' });
  });

  it('summarises tools by their main input', () => {
    expect(toolSummary('Read', { file_path: 'a.ts' })).toBe('a.ts');
    expect(toolSummary('AskUserQuestion', { questions: [{ question: 'Q?' }] })).toBe('Q?');
  });

  it('splits code fences from prose', () => {
    expect(splitFences('Hi\n```ts\nconst a = 1;\n```\nBye')).toEqual([
      { code: false, text: 'Hi\n', lang: null },
      { code: true, text: 'const a = 1;', lang: 'ts' },
      { code: false, text: '\nBye', lang: null },
    ]);
  });

  it('merges messages without duplicates in sequence order', () => {
    const a = msg(1, 'dave', 'user', {});
    const b = msg(2, 'sdk', 'assistant', {});
    expect(mergeMessages([b], [a, b]).map((m) => m.id)).toEqual([1, 2]);
  });
});

describe('format', () => {
  it('formats tokens, cost, and durations', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(18420)).toBe('18k');
    expect(formatTokens(4_100_000)).toBe('4.1M');
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.004)).toBe('<$0.01');
    expect(formatCost(0.4123)).toBe('$0.41');
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(185_000)).toBe('3 min 5 s');
    expect(formatDuration(3_840_000)).toBe('1 h 4 min');
  });
  it('says how long an alert has waited', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(waited('2026-12-23T11:59:40Z', now)).toBe('now');
    expect(waited('2026-12-23T11:45:00Z', now)).toBe('15 min');
    expect(waited('2026-12-23T09:00:00Z', now)).toBe('3 h');
    expect(waited('2026-12-21T09:00:00Z', now)).toBe('2 d');
  });
});
