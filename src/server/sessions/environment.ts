// The environment of a Claude process that ACC starts (spec sections 6.7,
// item 13, 6.10, item 3, 6.14, and 6.20, items 7 and 10).
//
// ACC builds this environment from scratch. Spreading ACC's own process.env
// would leak unrelated variables into the project's container (spike
// section 3).
import type { Account } from '../../shared/types.js';
import { PROVIDER_VARS, type DetectedProvider, type Provider, type ProviderSetting } from '../../shared/providers.js';
import { isPlaceholderLogin } from '../settings.js';
import type { RuntimeHandle } from './runtime-port.js';

export type { Provider } from '../../shared/providers.js';
export { PROVIDER_VARS } from '../../shared/providers.js';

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
  /** The project's stored provider choice: own, default, or vertex (spec section 6.14, item 3). */
  projectProvider: ProviderSetting;
  /** The default provider from settings (spec section 6.14, item 2). */
  defaultProvider: Provider;
  /**
   * What ACC detected in the project's own dev container and Claude settings
   * files, for a "own" choice. Null when ACC did not read them, such as for
   * a project stored in an ACC volume (spec section 6.14, item 3).
   */
  ownFiles: DetectedProvider | null;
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
  /**
   * The subset of `env` that must also ride in `Options.settings.env`, the
   * SDK's flag-tier settings, so it beats the project's own
   * `.claude/settings.json` and `.claude/settings.local.json` env (spec
   * section 6.14, item 3, bug fix: a provider Dave forces in ACC used to lose
   * silently to the project's own settings files). Empty when ACC forces
   * nothing, which is the normal "own setup" case.
   */
  forcedEnv: Record<string, string>;
  /** The provider's model, when the provider names one. */
  providerModel: string | null;
  /**
   * Where the provider came from, for the conversation's record. "project"
   * and "default-forced" are forced choices Dave made in ACC. "container" and
   * "project-files" are an "own setup" project whose dev container or Claude
   * settings name a provider. "default" is an "own setup" project where
   * nothing names one, so ACC uses the default provider.
   */
  providerSource: 'project' | 'default-forced' | 'container' | 'project-files' | 'default';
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
  const forcedEnv: Record<string, string> = {};
  let providerModel: string | null = null;
  let providerSource: SessionEnv['providerSource'];

  if (input.projectProvider.kind === 'vertex') {
    // A custom Vertex provider Dave set on the project, merged over the
    // default's env so a field it leaves out (such as a blank project ID)
    // still gets the default's value (spec section 6.14, item 3).
    const merged = { ...input.defaultProvider.env, ...input.projectProvider.env };
    Object.assign(env, merged);
    Object.assign(forcedEnv, merged);
    providerModel = input.projectProvider.model ?? input.defaultProvider.model ?? null;
    providerSource = 'project';
  } else if (input.projectProvider.kind === 'default') {
    // The default provider, forced even over the project's own dev container
    // or Claude settings (spec section 6.14, item 3).
    Object.assign(env, input.defaultProvider.env);
    Object.assign(forcedEnv, input.defaultProvider.env);
    providerModel = input.defaultProvider.model ?? null;
    providerSource = 'default-forced';
  } else {
    // "own": the project's own dev container or Claude settings decide. ACC
    // forces nothing, so the project's own files win naturally through the
    // SDK's settingSources. A repo dev container's remoteEnv is the one
    // exception: docker exec does not inherit it on its own, so ACC still
    // passes along what the container already names (inheritedEnv).
    const own = input.ownFiles;
    if (own?.named) {
      providerModel = own.model;
      providerSource = (input.handle.kind ?? 'acc') === 'devcontainer' ? 'container' : 'project-files';
      if ((input.handle.kind ?? 'acc') === 'devcontainer') {
        for (const k of PROVIDER_VARS) {
          const v = input.handle.inheritedEnv?.[k];
          if (v !== undefined) env[k] = v;
        }
      }
    } else {
      // Nothing names a provider, including a repo dev container that names
      // none, so ACC falls back to the default provider (spec section 6.14,
      // item 3, bug fix: this case used to get no provider at all).
      Object.assign(env, input.defaultProvider.env);
      providerModel = input.defaultProvider.model ?? null;
      providerSource = 'default';
    }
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

  return { env, forcedEnv, providerModel, providerSource, identityOmitted };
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
