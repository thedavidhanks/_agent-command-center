// Types for the model settings and the model provider on the Settings page
// (milestone M18, spec sections 6.14, 6.16 item 7, and 6.20 item 10). The
// server and the browser share them. account-model.ts holds the accounts.

export interface ModelSettings {
  /** The Vertex model ID for each family. */
  opus: string;
  sonnet: string;
  haiku: string;
  /** CLAUDE_CODE_SUBAGENT_MODEL: a family alias or a Vertex model ID (spec section 6.20, item 7). */
  subagentModel: string;
  /** The helper-model guidance for the lead. Empty means ACC's default text (spec section 6.20, item 8). */
  modelGuidance: string;
}

export interface ModelSettingsView {
  settings: ModelSettings;
  /** The values that ACC uses when nothing is stored. */
  defaults: ModelSettings;
  /** ACC's default helper-model guidance, which an empty modelGuidance uses. */
  defaultModelGuidance: string;
}

export interface ModelSettingsChange {
  field: keyof ModelSettings;
  before: string;
  after: string;
}

// ---- The default model provider (spec sections 6.14 and 6.16) ----------------------------

/**
 * The "Model provider" section's view. `source` says where the current
 * project ID and region come from, before any value Dave saves wins over
 * everything else (spec section 6.14, item 2).
 */
export interface ProviderSettingsView {
  kind: 'vertex';
  projectId: string;
  region: string;
  source: 'saved' | 'private-defaults' | 'acc-environment' | 'placeholder';
  /** Whether the project ID is still the ship-time placeholder `your-gcp-project`. */
  isPlaceholder: boolean;
}
