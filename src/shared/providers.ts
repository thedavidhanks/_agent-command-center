// Types for a project's model provider (spec section 6.14). The server and
// the browser share them.
//
// Dave asked on 2026-12-24 for a default provider that a project can
// override, with existing projects keeping what their own dev container or
// Claude settings already name. He answered on 2026-12-24 at 03:51 UTC that
// only Vertex is built for now. The data model still leaves room for a later
// provider type (spec section 6.14, item 4).

/** The provider variables ACC recognizes and may pass to a session (spec section 6.14, item 1). */
export const PROVIDER_VARS = ['CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'ANTHROPIC_MODEL'] as const;
export type ProviderVar = (typeof PROVIDER_VARS)[number];

/**
 * Variable names that name a provider ACC does not build yet. Finding one of
 * these in a project's own files or dev container means the project already
 * has its own non-Vertex setup, so ACC should not force its Vertex default
 * onto it.
 */
export const NON_VERTEX_MARKERS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

/** Every variable name that detection looks for, provider vars and non-Vertex markers together. */
export const ALL_PROVIDER_MARKERS: readonly string[] = [...PROVIDER_VARS, ...NON_VERTEX_MARKERS];

/** Names whose values detection must never show, even in a preview (spec section 6.14, item 4). */
export const SECRET_PROVIDER_VARS = new Set<string>(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);

export type ProviderKind = 'own' | 'default' | 'vertex';

/**
 * A project's stored provider choice. "own" means the project's own dev
 * container or Claude settings decide, which is what every project had
 * before this choice existed. "default" forces ACC's default provider, even
 * over the project's own files. "vertex" forces a specific Vertex project,
 * region, and model, merged over the default's env for any field it leaves
 * out (spec section 6.14, item 3).
 */
export interface ProviderSetting {
  kind: ProviderKind;
  env: Record<string, string>;
  model: string | null;
}

/** ACC's default provider, or a forced custom one: just the env and the model (spec section 6.14, item 2). */
export interface Provider {
  env: Record<string, string>;
  model: string | null;
}

/**
 * What ACC found in a project's own dev container or Claude settings files
 * (spec section 6.14, item 3). `named` is true when some source names a
 * provider, Vertex or otherwise. `env` holds only the Vertex provider
 * variables that ACC found, because Part C (a non-Vertex provider) is not
 * built (Dave chose Vertex only for now on 2026-12-24).
 */
export interface DetectedProvider {
  named: boolean;
  /** True when a name variable suggests a provider ACC does not build yet. */
  nonVertex: boolean;
  env: Partial<Record<ProviderVar, string>>;
  model: string | null;
}

export const EMPTY_DETECTED_PROVIDER: DetectedProvider = { named: false, nonVertex: false, env: {}, model: null };
