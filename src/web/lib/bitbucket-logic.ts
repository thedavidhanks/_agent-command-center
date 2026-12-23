// Pure logic for the shared bitbucket-config volume on the Settings page
// (milestone M24, spec sections 6.10, item 6, and 12, item 51).
// test/web-bitbucket-volume.test.ts covers it.
import type { BitbucketFillPreview, BitbucketVolumeState, BitbucketVolumeStatus } from '../../shared/bitbucket.js';

/** The tag beside the volume. The word names the state, so colour never carries it alone. */
export function volumeTag(state: BitbucketVolumeState): { text: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' } {
  switch (state) {
    case 'ready':
      return { text: 'filled', tone: 'ok' };
    case 'empty':
      return { text: 'empty', tone: 'warn' };
    case 'missing':
      return { text: 'not created', tone: 'neutral' };
    case 'wrong':
      return { text: 'wrong shape', tone: 'danger' };
    case 'unknown':
      return { text: 'not checked', tone: 'neutral' };
    default:
      return { text: 'check failed', tone: 'warn' };
  }
}

/** True when ACC can plan a fill. A volume with an unexpected shape, or one ACC could not read, needs Dave first. */
export function canPreviewFill(status: BitbucketVolumeStatus): boolean {
  return status.state === 'ready' || status.state === 'empty' || status.state === 'missing';
}

/** The preview button names the volume that the fill would change. */
export function previewFillLabel(status: BitbucketVolumeStatus): string {
  return status.state === 'ready' ? `Preview a token refresh for ${status.volume}` : `Preview filling ${status.volume}`;
}

/** The confirm button names the change. */
export function fillConfirmLabel(preview: BitbucketFillPreview): string {
  return `Confirm: write the Bitbucket credential into ${preview.volume}`;
}

/** What the volume holds, as a short phrase for a fact row. */
export function holdsText(status: BitbucketVolumeStatus): string {
  if (status.exists === false) return 'No volume yet';
  if (status.state === 'unknown' || status.state === 'error') return 'Unknown';
  if (!status.hasCredentials) return 'No credentials';
  return `${status.username ?? 'unknown user'} @ ${status.host ?? 'unknown host'}`;
}
