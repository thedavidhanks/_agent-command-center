// The model settings on the Settings page (spec section 6.20, items 7, 8, and
// 10, and section 6.16, item 7).
//
// The settings `models.*`, `sessions.subagentModel`, and
// `sessions.modelGuidance` already take effect: the session manager reads them
// when it starts a Claude process, and ACC's own calls read `models.*` on each
// call. This module only validates and stores them. A change therefore applies
// to new sessions and to ACC's next own call. It changes only ACC's database.
import type { ModelSettings, ModelSettingsChange, ModelSettingsView } from '../../shared/accounts.js';
import { InvalidInputError } from '../git/errors.js';
import { DEFAULT_SETTINGS, type Settings } from '../settings.js';
import { DEFAULT_MODEL_GUIDANCE } from '../sessions/system-prompt.js';

/**
 * A Vertex model ID, such as claude-opus-5-5 or claude-sonnet-4-5@20250929.
 * The pattern keeps out spaces, quotes, and shell syntax, because the ID
 * travels into a container's environment.
 */
export const MODEL_ID = /^[a-z0-9][a-z0-9._@-]{0,99}$/i;
export const MODEL_ALIASES = new Set(['opus', 'sonnet', 'haiku']);
export const MAX_GUIDANCE = 4000;

const KEYS = {
  opus: 'models.opus',
  sonnet: 'models.sonnet',
  haiku: 'models.haiku',
  subagentModel: 'sessions.subagentModel',
  modelGuidance: 'sessions.modelGuidance',
} as const;

export function readModelSettings(settings: Settings): ModelSettings {
  return {
    opus: settings.get(KEYS.opus),
    sonnet: settings.get(KEYS.sonnet),
    haiku: settings.get(KEYS.haiku),
    subagentModel: settings.get(KEYS.subagentModel),
    modelGuidance: settings.get(KEYS.modelGuidance),
  };
}

export function modelSettingsView(settings: Settings): ModelSettingsView {
  return {
    settings: readModelSettings(settings),
    defaults: {
      opus: DEFAULT_SETTINGS[KEYS.opus],
      sonnet: DEFAULT_SETTINGS[KEYS.sonnet],
      haiku: DEFAULT_SETTINGS[KEYS.haiku],
      subagentModel: DEFAULT_SETTINGS[KEYS.subagentModel],
      modelGuidance: DEFAULT_SETTINGS[KEYS.modelGuidance],
    },
    defaultModelGuidance: DEFAULT_MODEL_GUIDANCE,
  };
}

/** Checks a partial update. It throws InvalidInputError with one sentence per problem. */
export function validateModelSettings(input: Partial<ModelSettings>): Partial<ModelSettings> {
  const out: Partial<ModelSettings> = {};
  const problems: string[] = [];
  for (const family of ['opus', 'sonnet', 'haiku'] as const) {
    const v = input[family];
    if (v === undefined) continue;
    const id = typeof v === 'string' ? v.trim() : '';
    if (!MODEL_ID.test(id)) problems.push(`The ${family} model ID must be a Vertex model ID such as claude-${family}-5-5, with no spaces.`);
    else if (MODEL_ALIASES.has(id.toLowerCase())) problems.push(`The ${family} model ID must be a full Vertex model ID, not the alias "${id}".`);
    else out[family] = id;
  }
  if (input.subagentModel !== undefined) {
    const v = typeof input.subagentModel === 'string' ? input.subagentModel.trim() : '';
    if (MODEL_ALIASES.has(v.toLowerCase())) out.subagentModel = v.toLowerCase();
    else if (MODEL_ID.test(v)) out.subagentModel = v;
    else problems.push('The helper model must be opus, sonnet, haiku, or a Vertex model ID with no spaces.');
  }
  if (input.modelGuidance !== undefined) {
    const v = typeof input.modelGuidance === 'string' ? input.modelGuidance : '';
    if (v.length > MAX_GUIDANCE) problems.push(`The model guidance can hold at most ${MAX_GUIDANCE} characters.`);
    else out.modelGuidance = v.trim();
  }
  if (problems.length) throw new InvalidInputError(problems.join(' '));
  return out;
}

/** Validates and stores an update. It returns the new view and one entry per changed field. */
export function updateModelSettings(settings: Settings, input: Partial<ModelSettings>): ModelSettingsView & { changes: ModelSettingsChange[] } {
  const clean = validateModelSettings(input);
  const before = readModelSettings(settings);
  const changes: ModelSettingsChange[] = [];
  for (const field of Object.keys(clean) as (keyof ModelSettings)[]) {
    const after = clean[field]!;
    if (after === before[field]) continue;
    settings.set(KEYS[field], after);
    changes.push({ field, before: before[field], after });
  }
  return { ...modelSettingsView(settings), changes };
}
