// Unit tests for the milestone M17 front-end logic: the ACC container offer,
// the template and add-on rules, the effective setup marks, the keyword
// parser, and the model pin choices.
import { describe, expect, it } from 'vitest';
import type { SetupRow } from '../src/shared/effective-setup.js';
import type { CapabilityResult, DefinitionPlan } from '../src/shared/runtime.js';
import {
  addonAllowedFor,
  choiceToPin,
  definitionConfirmLabel,
  definitionFileSentences,
  definitionSummary,
  descriptionDirty,
  failedItems,
  failureHeadline,
  offersAccContainer,
  parseKeywords,
  pinLabel,
  pinSavedSentence,
  pinToChoice,
  rowMark,
  rowsOfKind,
  setupHeadline,
  sourceLabel,
  templateAllowedFor,
  workOnlyReason,
  type ModelChoice,
} from '../src/web/lib/runtime-logic.js';

const cap = (statuses: ('pass' | 'warn' | 'fail')[]): CapabilityResult => ({
  overall: statuses.includes('fail') ? 'fail' : statuses.includes('warn') ? 'warn' : 'pass',
  checkedAt: '2026-12-23T10:00:00Z',
  containerName: 'vsc-demo',
  items: statuses.map((status, i) => ({ id: 'platform', title: `Item ${i}`, status, reason: `Reason ${i}.` })),
});

describe('the ACC container offer', () => {
  it('offers an ACC container only for a failed repo container without a pending choice', () => {
    expect(offersAccContainer({ choice: 'devcontainer', choicePending: false, capability: cap(['pass', 'fail']) })).toBe(true);
    expect(offersAccContainer({ choice: 'devcontainer', choicePending: false, capability: cap(['pass', 'warn']) })).toBe(false);
    expect(offersAccContainer({ choice: 'acc', choicePending: false, capability: cap(['fail']) })).toBe(false);
    expect(offersAccContainer({ choice: 'devcontainer', choicePending: true, capability: cap(['fail']) })).toBe(false);
    expect(offersAccContainer({ choice: 'devcontainer', choicePending: false, capability: null })).toBe(false);
    expect(offersAccContainer(null)).toBe(false);
  });

  it('counts the failed checks in a full sentence', () => {
    const s = { capability: cap(['pass', 'fail', 'fail']) };
    expect(failedItems(s).map((i) => i.title)).toEqual(['Item 1', 'Item 2']);
    expect(failureHeadline(s)).toBe("The repo's dev container failed 2 of 3 checks.");
  });
});

describe('the template and add-on rules', () => {
  it('keeps Salesforce and Bitbucket for work projects', () => {
    expect(templateAllowedFor('work', 'salesforce')).toBe(true);
    expect(templateAllowedFor('personal', 'salesforce')).toBe(false);
    expect(templateAllowedFor('none', 'node')).toBe(true);
    expect(addonAllowedFor('personal', 'bitbucket')).toBe(false);
    expect(addonAllowedFor('personal', 'playwright')).toBe(true);
    expect(workOnlyReason('personal', 'bitbucket')).toBe("Only work projects can use the Bitbucket login. This project's account is personal.");
    expect(workOnlyReason('work', 'salesforce')).toBeNull();
    expect(workOnlyReason('none', 'python')).toBeNull();
  });

  it('names the choice and the files that the button writes', () => {
    expect(definitionSummary(null, [])).toBe('Base image only');
    expect(definitionSummary('node', ['playwright', 'bitbucket'])).toBe('Node with the Playwright browser and Bitbucket login');
    const plan: DefinitionPlan = {
      folder: '/x/containers/demo',
      relFolder: 'containers/demo',
      changed: true,
      planKey: 'k',
      files: [
        { path: '/x/containers/demo/Dockerfile', relPath: 'containers/demo/Dockerfile', content: 'a', existed: true, before: 'b', changed: true },
        { path: '/x/containers/demo/definition.json', relPath: 'containers/demo/definition.json', content: 'c', existed: false, before: null, changed: true },
      ],
    };
    expect(definitionConfirmLabel(plan)).toBe('Write containers/demo/Dockerfile and containers/demo/definition.json');
    expect(definitionFileSentences(plan)).toEqual(['ACC rewrites containers/demo/Dockerfile.', 'ACC creates containers/demo/definition.json.']);
    const same = { ...plan, changed: false, files: plan.files.map((f) => ({ ...f, changed: false })) };
    expect(definitionConfirmLabel(same)).toBe('Nothing to write');
    expect(definitionFileSentences(same)[0]).toBe('ACC leaves containers/demo/Dockerfile as it is.');
  });
});

describe('the effective setup marks', () => {
  const row = (name: string, inFiles: boolean, inRuntime: boolean, extra: Partial<SetupRow> = {}): SetupRow => ({
    kind: 'skill',
    name,
    plugin: null,
    inFiles,
    inRuntime,
    runtimeSource: inRuntime ? 'project' : null,
    note: null,
    ...extra,
  });

  it('marks, orders, and counts the rows', () => {
    const rows = [row('b-both', true, true), row('c-extra', false, true, { runtimeSource: 'user' }), row('a-missing', true, false), row('plug', true, true, { kind: 'plugin' })];
    expect(rowMark(rows[0]!)).toBe('both');
    expect(rowMark(rows[1]!)).toBe('extra');
    expect(rowMark(rows[2]!)).toBe('missing');
    expect(rowsOfKind(rows, 'skill').map((r) => r.name)).toEqual(['a-missing', 'b-both', 'c-extra']);
    expect(setupHeadline(rows, 1)).toEqual([
      '1 item from the files is missing in the runtime.',
      '1 project file differs between the folder and the runtime.',
      "The runtime also sees 1 item that the project's files don't mention.",
    ]);
    expect(setupHeadline([row('x', true, true)], 0)).toEqual(["The runtime sees everything that the project's files set up."]);
  });

  it('names where the runtime gets an item', () => {
    expect(sourceLabel({ runtimeSource: 'plugin', plugin: 'demo@market' })).toBe('the plugin demo@market');
    expect(sourceLabel({ runtimeSource: 'user config', plugin: null })).toBe('the user config');
    expect(sourceLabel({ runtimeSource: null, plugin: null })).toBe('Not seen');
  });
});

describe('the description and keywords', () => {
  it('parses keywords like the server', () => {
    expect(parseKeywords(' Climbing, bouldering,\nclimbing , ,Grades ')).toEqual(['climbing', 'bouldering', 'grades']);
    expect(parseKeywords('')).toEqual([]);
  });

  it('notices a change to either field', () => {
    const stored = { description: 'Tracks routes.', keywords: ['routes', 'grades'] };
    expect(descriptionDirty(stored, 'Tracks routes.', 'routes, grades')).toBe(false);
    expect(descriptionDirty(stored, 'Tracks routes. ', 'Routes,grades')).toBe(false);
    expect(descriptionDirty(stored, 'Tracks gym routes.', 'routes, grades')).toBe(true);
    expect(descriptionDirty(stored, 'Tracks routes.', 'routes')).toBe(true);
    expect(descriptionDirty({ description: null, keywords: [] }, '', '')).toBe(false);
  });
});

describe('the model pin', () => {
  const choices: ModelChoice[] = [
    { alias: 'opus', label: 'Opus', model: 'claude-opus-5-5' },
    { alias: 'sonnet', label: 'Sonnet', model: 'claude-sonnet-5-6' },
    { alias: 'haiku', label: 'Haiku', model: 'claude-haiku-4-5' },
  ];

  it('maps a stored pin to the select and back', () => {
    expect(pinToChoice(null, choices)).toEqual({ select: '', other: '' });
    expect(pinToChoice('Sonnet', choices)).toEqual({ select: 'sonnet', other: '' });
    expect(pinToChoice('claude-opus-5-5', choices)).toEqual({ select: 'other', other: 'claude-opus-5-5' });
    expect(choiceToPin('', 'ignored')).toBeNull();
    expect(choiceToPin('haiku', '')).toBe('haiku');
    expect(choiceToPin('other', '  claude-sonnet-5  ')).toBe('claude-sonnet-5');
    expect(choiceToPin('other', '   ')).toBeNull();
  });

  it('labels the pin and the save', () => {
    expect(pinLabel(null, choices)).toBe('No pin');
    expect(pinLabel('opus', choices)).toBe('Opus (claude-opus-5-5)');
    expect(pinLabel('claude-sonnet-5', choices)).toBe('claude-sonnet-5');
    expect(pinSavedSentence('sonnet', choices)).toBe('ACC pinned Sonnet (claude-sonnet-5-6). Conversations that start from now on use it.');
    expect(pinSavedSentence(null, choices)).toBe("ACC removed the pin. New conversations use the project's model rules.");
  });
});
