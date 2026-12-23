// The environment of a Claude process that ACC starts (spec sections 6.7,
// item 13, 6.10, item 3, 6.14, and 6.20, items 7 and 10).
//
// ACC builds this environment from scratch. Spreading ACC's own process.env
// would leak unrelated variables into the project's container (spike
// section 3).
import type { Account } from '../../shared/types.js';
import { isPlaceholderLogin } from '../settings.js';
import type { RuntimeHandle } from './runtime-port.js';

/** A project's model provider (spec section 6.14, item 1). */
export interface Provider {
  /** Provider variables, such as CLAUDE_CODE_USE_VERTEX. */
  env: Record<string, string>;
  /** The lead agent's model, or null to use the model rules. */
  model?: string | null;
}

/** The provider variables named in spec section 6.14, item 3. */
export const PROVIDER_VARS = ['CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'ANTHROPIC_MODEL'];

export interface GitIdentity {
  /** The GitHub login, such as `your-personal-login`. */
  login: string;
  name: string;
  email: string;
}

export interface ModelIds {
  opus: string;
  sonnet: string;
  haiku: string;
}

export interface SessionEnvInput {
  handle: RuntimeHandle;
  /** The project's own provider, or null when it has none. */
  projectProvider: Provider | null;
  /** The default provider from settings (spec section 6.14, item 2). */
  defaultProvider: Provider;
  models: ModelIds;
  /** `CLAUDE_CODE_SUBAGENT_MODEL`. An alias such as `sonnet` maps to the Sonnet ID. */
  subagentModel: string;
  account: Account;
  identity: GitIdentity | null;
  /** The token from `gh auth token`, when ACC could fetch one. */
  ghToken: string | null;
}

export interface SessionEnv {
  /** Variables for the Claude process in the container. */
  env: Record<string, string>;
  /** The provider's model, when the provider names one. */
  providerModel: string | null;
  /** Where the provider came from, for the conversation's record. */
  providerSource: 'project' | 'container' | 'default';
  /**
   * True when ACC left out the commit identity because the account's
   * identity is still the ship-time placeholder (milestone M23, upgrade
   * safety). Without GIT_AUTHOR_NAME and friends, git itself refuses a
   * commit instead of ACC quietly handing the agent a fake name and email.
   */
  identityOmitted: boolean;
}

/** Maps `opus`, `sonnet`, or `haiku` to the configured ID. Other values pass through. */
export function resolveModelAlias(model: string, models: ModelIds): string {
  const key = model.trim().toLowerCase();
  if (key === 'opus' || key === 'sonnet' || key === 'haiku') return models[key];
  return model.trim();
}

export function buildSessionEnv(input: SessionEnvInput): SessionEnv {
  const env: Record<string, string> = {};
  let providerModel: string | null = null;
  let providerSource: SessionEnv['providerSource'];

  if (input.projectProvider) {
    Object.assign(env, input.projectProvider.env);
    providerModel = input.projectProvider.model ?? null;
    providerSource = 'project';
  } else if ((input.handle.kind ?? 'acc') === 'devcontainer') {
    // A repo dev container keeps its own provider (spec section 6.14, item 3).
    // Variables in the container's own environment reach the process through
    // docker exec. Values from remoteEnv come through inheritedEnv.
    for (const k of PROVIDER_VARS) {
      const v = input.handle.inheritedEnv?.[k];
      if (v !== undefined) env[k] = v;
    }
    providerModel = input.handle.inheritedEnv?.ANTHROPIC_MODEL ?? null;
    providerSource = 'container';
  } else {
    Object.assign(env, input.defaultProvider.env);
    providerModel = input.defaultProvider.model ?? null;
    providerSource = 'default';
  }

  // The model rules apply to every session, even in a repo dev container
  // (spec section 6.14, item 3a).
  env.CLAUDE_CODE_SUBAGENT_MODEL = resolveModelAlias(input.subagentModel, input.models);
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.models.opus;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = input.models.sonnet;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.models.haiku;

  // The outside-session hook exits at once in ACC sessions (spec 6.7, item 13).
  env.ACC_MANAGED = '1';
  // Claude Code then reports when a turn is truly over, helpers included.
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';

  let identityOmitted = false;
  if (input.account !== 'none' && input.identity) {
    if (input.ghToken) env.GH_TOKEN = input.ghToken;
    if (isPlaceholderLogin(input.identity.login)) {
      // ACC never hands the agent a commit identity it knows is fake (milestone
      // M23, upgrade safety). git itself refuses a commit without one, with
      // its own "Please tell me who you are" message.
      identityOmitted = true;
    } else {
      env.GIT_AUTHOR_NAME = input.identity.name;
      env.GIT_AUTHOR_EMAIL = input.identity.email;
      env.GIT_COMMITTER_NAME = input.identity.name;
      env.GIT_COMMITTER_EMAIL = input.identity.email;
    }
  }

  return { env, providerModel, providerSource, identityOmitted };
}

/** Parses a project's provider_json column. Returns null when it is empty or malformed. */
export function parseProvider(json: string | null): Provider | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as { env?: unknown; model?: unknown };
    if (!v || typeof v !== 'object') return null;
    const env: Record<string, string> = {};
    if (v.env && typeof v.env === 'object') {
      for (const [k, val] of Object.entries(v.env as Record<string, unknown>)) {
        if (typeof val === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(k)) env[k] = val;
      }
    }
    return { env, model: typeof v.model === 'string' ? v.model : null };
  } catch {
    return null;
  }
}

/** Names whose values must never reach logs or the database. */
export const SECRET_ENV_NAMES = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']);

/** A copy of an environment with secret values replaced, for logs and stored records. */
export function redactEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    out[k] = SECRET_ENV_NAMES.has(k) || /TOKEN|SECRET|PASSWORD|API_KEY/.test(k) ? '<redacted>' : v;
  }
  return out;
}
