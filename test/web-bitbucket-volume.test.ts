// Pure logic of the M24 bitbucket-config volume section (src/web/lib/bitbucket-logic.ts).
import { describe, expect, it } from 'vitest';
import type { BitbucketFillPreview, BitbucketVolumeStatus } from '../src/shared/bitbucket.js';
import { canPreviewFill, fillConfirmLabel, holdsText, previewFillLabel, volumeTag } from '../src/web/lib/bitbucket-logic.js';

const status = (over: Partial<BitbucketVolumeStatus> = {}): BitbucketVolumeStatus => ({
  volume: 'bitbucket-config',
  exists: true,
  hasCredentials: true,
  username: 'x-bitbucket-api-token-auth',
  host: 'bitbucket.org',
  state: 'ready',
  message: 'x',
  ...over,
});

describe('bitbucket volume logic', () => {
  it('names every state in words', () => {
    expect(volumeTag('ready')).toEqual({ text: 'filled', tone: 'ok' });
    expect(volumeTag('empty')).toEqual({ text: 'empty', tone: 'warn' });
    expect(volumeTag('missing').text).toBe('not created');
    expect(volumeTag('wrong').text).toBe('wrong shape');
    expect(volumeTag('unknown').text).toBe('not checked');
    expect(volumeTag('error').text).toBe('check failed');
  });

  it('offers a fill only for a volume that is ready, empty, or missing', () => {
    expect(canPreviewFill(status())).toBe(true);
    expect(canPreviewFill(status({ state: 'empty', hasCredentials: false }))).toBe(true);
    expect(canPreviewFill(status({ state: 'missing', exists: false, hasCredentials: false }))).toBe(true);
    expect(canPreviewFill(status({ state: 'wrong' }))).toBe(false);
    expect(canPreviewFill(status({ state: 'unknown' }))).toBe(false);
    expect(canPreviewFill(status({ state: 'error' }))).toBe(false);
  });

  it('names the change on the buttons', () => {
    expect(previewFillLabel(status())).toBe('Preview a token refresh for bitbucket-config');
    expect(previewFillLabel(status({ state: 'empty' }))).toBe('Preview filling bitbucket-config');
    expect(fillConfirmLabel({ volume: 'bitbucket-config' } as BitbucketFillPreview)).toBe('Confirm: write the Bitbucket credential into bitbucket-config');
  });

  it('says what the volume holds, and never shows a token', () => {
    expect(holdsText(status({ exists: false, hasCredentials: false, username: null, host: null }))).toBe('No volume yet');
    expect(holdsText(status())).toBe('x-bitbucket-api-token-auth @ bitbucket.org');
    expect(holdsText(status({ state: 'empty', hasCredentials: false, username: null, host: null }))).toBe('No credentials');
    expect(holdsText(status({ state: 'unknown', hasCredentials: false }))).toBe('Unknown');
  });
});
