// Pure logic for the model settings and the GitHub login volumes on the
// Settings page (milestone M18). test/web-accounts.test.ts covers it.
import type { GhFillPreview, GhVolumeState, GhVolumeStatus, ModelSettings, ModelSettingsChange } from '../../shared/accounts.js';

/** The tag beside each volume. The word names the state, so colour never carries it alone. */
export function volumeTag(state: GhVolumeState): { text: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' } {
  switch (state) {
    case 'ready':
      return { text: 'signed in', tone: 'ok' };
    case 'empty':
      return { text: 'empty', tone: 'warn' };
    case 'missing':
      return { text: 'not created', tone: 'neutral' };
    case 'wrong':
      return { text: 'wrong login', tone: 'danger' };
    case 'mixed':
      return { text: 'two logins', tone: 'danger' };
    case 'unknown':
      return { text: 'not checked', tone: 'neutral' };
    default:
      return { text: 'check failed', tone: 'warn' };
  }
}

/** True when ACC can plan a fill. A volume with another login, or one that ACC could not read, needs Dave first. */
export function canPreviewFill(status: GhVolumeStatus): boolean {
  return status.state === 'ready' || status.state === 'empty' || status.state === 'missing';
}

/** The preview button names the volume that the fill would change. */
export function previewFillLabel(status: GhVolumeStatus): string {
  return status.state === 'ready' ? `Preview a token refresh for ${status.volume}` : `Preview filling ${status.volume}`;
}

/** The confirm button names the change: which login goes into which volume. */
export function fillConfirmLabel(preview: GhFillPreview): string {
  return `Confirm: copy ${preview.login} into ${preview.volume}`;
}

/** What the volume holds, as a short phrase for a fact row. */
export function holdsText(status: GhVolumeStatus): string {
  if (status.exists === false) return 'No volume yet';
  if (status.state === 'unknown' || status.state === 'error') return 'Unknown';
  if (status.logins.length === 0) return 'No login';
  return status.logins.join(', ');
}

const FIELD_NAME: Record<keyof ModelSettings, string> = {
  opus: 'Opus model ID',
  sonnet: 'Sonnet model ID',
  haiku: 'Haiku model ID',
  subagentModel: 'helper model',
  modelGuidance: 'model guidance',
};

/** One sentence for each saved change. */
export function modelChangeSentence(c: ModelSettingsChange): string {
  if (c.field === 'modelGuidance') {
    return c.after ? 'The lead agent now gets your model guidance.' : "The lead agent now gets ACC's default model guidance.";
  }
  if (c.field === 'subagentModel') return `Helpers now use ${helperModelName(c.after)} unless an agent names its own model.`;
  return `The ${FIELD_NAME[c.field]} is now ${c.after}. It was ${c.before}.`;
}

export function modelSaveMessage(changes: ModelSettingsChange[]): string {
  if (changes.length === 0) return 'Nothing changed.';
  return [...changes.map(modelChangeSentence), 'New sessions use these settings.'].join(' ');
}

/** The helper model's name for a sentence: an alias reads as its family. */
export function helperModelName(value: string): string {
  const v = value.trim().toLowerCase();
  if (v === 'opus' || v === 'sonnet' || v === 'haiku') return `${v[0]!.toUpperCase()}${v.slice(1)}`;
  return value.trim();
}

const MODEL_ID = /^[a-z0-9][a-z0-9._@-]{0,99}$/i;

/** Problems in the draft, checked in the browser before a save. The server checks again. */
export function modelDraftProblems(d: Pick<ModelSettings, 'opus' | 'sonnet' | 'haiku'> & { modelGuidance: string }): Partial<Record<keyof ModelSettings, string>> {
  const out: Partial<Record<keyof ModelSettings, string>> = {};
  for (const f of ['opus', 'sonnet', 'haiku'] as const) {
    const v = d[f].trim();
    if (!v) out[f] = 'Enter a model ID.';
    else if (!MODEL_ID.test(v)) out[f] = 'Use letters, digits, dots, hyphens, and @ only, with no spaces.';
    else if (['opus', 'sonnet', 'haiku'].includes(v.toLowerCase())) out[f] = 'Enter the full Vertex model ID, not the alias.';
  }
  if (d.modelGuidance.length > 4000) out.modelGuidance = 'Keep the guidance under 4,000 characters.';
  return out;
}

/** Only the fields that differ from the stored values, so a save reports real changes. */
export function modelChanges(stored: ModelSettings, draft: ModelSettings): Partial<ModelSettings> {
  const out: Partial<ModelSettings> = {};
  for (const k of Object.keys(stored) as (keyof ModelSettings)[]) {
    const v = draft[k].trim();
    if (v !== stored[k]) out[k] = v;
  }
  return out;
}
