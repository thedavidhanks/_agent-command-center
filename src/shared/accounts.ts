// Types for the model settings and the GitHub login volumes on the Settings
// page (milestone M18, spec sections 6.10 item 1a, 6.16 item 7, and 6.20
// item 10). The server and the browser share them.

/** The three model families that ACC maps to Vertex model IDs (spec section 6.20, item 10). */
export const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku'] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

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

/** The two accounts that have a GitHub login volume (spec section 6.10, item 1). */
export const GH_ACCOUNTS = ['personal', 'work'] as const;
export type GhAccount = (typeof GH_ACCOUNTS)[number];

// ---- Identities and the owner map (milestone M23, spec section 12, items 70 and 2) ----

export interface AccountIdentity {
  login: string;
  name: string;
  email: string;
}

export interface IdentitySettingsView {
  identities: Record<'personal' | 'work', AccountIdentity>;
  ownerMap: Record<string, 'personal' | 'work'>;
  /** Whether each account's identity is still the ship-time placeholder (milestone M23, upgrade safety). */
  placeholders: { personal: boolean; work: boolean };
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

/**
 * The upgrade-safety warning for Settings and Home (milestone M23, spec
 * section 12, item 70). `messages` is ready to show as-is; `hasWarning` is a
 * quick check for whether to render the banner at all.
 */
export interface PlaceholderWarnings {
  personalIdentity: boolean;
  workIdentity: boolean;
  nasHost: boolean;
  nasUser: boolean;
  vertexProjectId: boolean;
  /** Whether any project actually uses a NAS (ssh://) remote, so the NAS lines only show when they matter. */
  nasInUse: boolean;
  messages: string[];
  hasWarning: boolean;
}

/**
 * What a split login volume holds.
 *   1. ready: it holds exactly the account's own login.
 *   2. empty: it exists and holds no login.
 *   3. missing: Docker has no volume with that name.
 *   4. wrong: it holds another login and not the account's own.
 *   5. mixed: it holds the account's own login and another one.
 *   6. unknown: ACC could not read it yet, for example because the image is missing.
 *   7. error: the check failed.
 */
export type GhVolumeState = 'ready' | 'empty' | 'missing' | 'wrong' | 'mixed' | 'unknown' | 'error';

export interface GhVolumeStatus {
  account: GhAccount;
  volume: string;
  /** The login that the volume should hold, from the accounts.identities setting. */
  expectedLogin: string;
  /** Null when ACC could not ask Docker. */
  exists: boolean | null;
  /** The github.com logins in the volume's hosts.yml. */
  logins: string[];
  /** The login that gh uses by default in that volume. */
  activeLogin: string | null;
  /** True when hosts.yml stores a token. ACC never reads the token's value. */
  tokenInFile: boolean;
  /** Hosts other than github.com in hosts.yml, such as a GitHub Enterprise host. */
  otherHosts: string[];
  state: GhVolumeState;
  /** Full sentences for the page. */
  message: string;
}

export interface GhImageStatus {
  /** The image that runs the throwaway containers, normally acc-runner:latest. */
  tag: string;
  ready: boolean;
  building: boolean;
  /** The last build failure, if any. */
  error: string | null;
}

export interface GhVolumesReport {
  checkedAt: string;
  image: GhImageStatus;
  volumes: GhVolumeStatus[];
}

export interface GhFillPreview {
  account: GhAccount;
  login: string;
  volume: string;
  /** Numbered full sentences that say what confirming does. */
  actions: string[];
  /** True, because `gh auth login --with-token` validates the token with GitHub's API. */
  contactsGitHub: boolean;
  warnings: string[];
  /** Reasons that block the fill. Confirming refuses while any exists. */
  problems: string[];
  current: GhVolumeStatus;
  planKey: string;
}

export interface GhFillResult {
  ok: boolean;
  /** Full sentences. */
  message: string;
  status: GhVolumeStatus;
}
