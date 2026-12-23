// Pure logic of the M18 settings sections (src/web/lib/accounts-logic.ts).
import { describe, expect, it } from 'vitest';
import type { GhFillPreview, GhVolumeStatus, ModelSettings } from '../src/shared/accounts.js';
import {
  canPreviewFill,
  fillConfirmLabel,
  helperModelName,
  holdsText,
  modelChanges,
  modelDraftProblems,
  modelSaveMessage,
  previewFillLabel,
  volumeTag,
} from '../src/web/lib/accounts-logic.js';

const status = (over: Partial<GhVolumeStatus> = {}): GhVolumeStatus => ({
  account: 'personal',
  volume: 'gh-config-personal',
  expectedLogin: 'octo-home',
  exists: true,
  logins: ['octo-home'],
  activeLogin: 'octo-home',
  tokenInFile: true,
  otherHosts: [],
  state: 'ready',
  message: 'x',
  ...over,
});

const STORED: ModelSettings = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5', subagentModel: 'sonnet', modelGuidance: '' };

describe('GitHub volume logic', () => {
  it('names every state in words', () => {
    expect(volumeTag('ready')).toEqual({ text: 'signed in', tone: 'ok' });
    expect(volumeTag('mixed')).toEqual({ text: 'two logins', tone: 'danger' });
    expect(volumeTag('wrong').text).toBe('wrong login');
    expect(volumeTag('missing').text).toBe('not created');
    expect(volumeTag('error').text).toBe('check failed');
  });

  it('offers a fill only for a volume that holds nothing or its own login', () => {
    expect(canPreviewFill(status())).toBe(true);
    expect(canPreviewFill(status({ state: 'missing', exists: false, logins: [] }))).toBe(true);
    expect(canPreviewFill(status({ state: 'wrong' }))).toBe(false);
    expect(canPreviewFill(status({ state: 'mixed' }))).toBe(false);
    expect(canPreviewFill(status({ state: 'unknown' }))).toBe(false);
  });

  it('names the change on the buttons', () => {
    expect(previewFillLabel(status())).toBe('Preview a token refresh for gh-config-personal');
    expect(previewFillLabel(status({ state: 'empty', logins: [] }))).toBe('Preview filling gh-config-personal');
    expect(fillConfirmLabel({ login: 'octo-home', volume: 'gh-config-personal' } as GhFillPreview)).toBe('Confirm: copy octo-home into gh-config-personal');
  });

  it('says what a volume holds', () => {
    expect(holdsText(status({ exists: false, logins: [] }))).toBe('No volume yet');
    expect(holdsText(status({ logins: ['a', 'b'] }))).toBe('a, b');
    expect(holdsText(status({ state: 'empty', logins: [] }))).toBe('No login');
    expect(holdsText(status({ state: 'unknown', logins: [] }))).toBe('Unknown');
  });
});

describe('model settings logic', () => {
  it('sends only changed fields', () => {
    expect(modelChanges(STORED, { ...STORED, opus: ' claude-opus-6-0 ', modelGuidance: ' ' })).toEqual({ opus: 'claude-opus-6-0' });
  });

  it('checks the draft like the server', () => {
    expect(modelDraftProblems({ ...STORED, opus: 'claude opus', sonnet: '', haiku: 'haiku' })).toEqual({
      opus: 'Use letters, digits, dots, hyphens, and @ only, with no spaces.',
      sonnet: 'Enter a model ID.',
      haiku: 'Enter the full Vertex model ID, not the alias.',
    });
    expect(modelDraftProblems(STORED)).toEqual({});
  });

  it('reports each change in a sentence and says that new sessions use them', () => {
    expect(modelSaveMessage([])).toBe('Nothing changed.');
    expect(
      modelSaveMessage([
        { field: 'opus', before: 'claude-opus-5-5', after: 'claude-opus-6-0' },
        { field: 'subagentModel', before: 'sonnet', after: 'haiku' },
        { field: 'modelGuidance', before: 'x', after: '' },
      ]),
    ).toBe(
      "The Opus model ID is now claude-opus-6-0. It was claude-opus-5-5. Helpers now use Haiku unless an agent names its own model. The lead agent now gets ACC's default model guidance. New sessions use these settings.",
    );
    expect(helperModelName('claude-haiku-4-5')).toBe('claude-haiku-4-5');
  });
});
