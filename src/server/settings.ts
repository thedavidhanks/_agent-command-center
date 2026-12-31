// Settings stored as JSON in the settings table, with defaults.
//
// The repo is public, so its code ships only placeholder personal details
// (spec section 12, item 70, and milestone M23). Dave's real values live in a
// private defaults file outside the repo. loadPrivateDefaults reads that file
// at startup, and its values become the defaults for any setting Dave has not
// saved. A value Dave saves on a settings page always wins over both the
// private file and the placeholder.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { OptionalItem, ReadinessCheckId } from '../shared/setup.js';
import { ACCOUNT_KINDS, type AccountKind } from '../shared/account-model.js';
import type { Db } from './db/index.js';
import type { StoredCheck } from './setup/types.js';

/**
 * Default settings. The model IDs were confirmed on 2026-12-23 against a
 * Vertex project in region global (spec section 11, item 15):
 *   1. claude-haiku-4-5 works. claude-haiku-5-5 and claude-haiku-5 return 404.
 *   2. claude-sonnet-5 works. The Phase 2 spikes also confirmed claude-sonnet-5-6,
 *      which the spikes recommend as the default (spike section 5).
 *   3. claude-opus-5-5 works. A live call on 2026-12-31 confirmed
 *      claude-opus-5-6, which Dave made the default that day.
 *
 * The GCP project value below is a placeholder. loadPrivateDefaults below
 * explains where the real value comes from. Accounts live in their own table
 * (Phase 8 spec section 5.1).
 */
export const DEFAULT_SETTINGS = {
  'models.haiku': 'claude-haiku-4-5',
  'models.sonnet': 'claude-sonnet-5-6',
  'models.opus': 'claude-opus-5-6',
  /** Spec section 6.2, item 6, and section 12, item 4. */
  'indexer.intervalMinutes': 10,
  /** The most indexer model calls that run at once. */
  'indexer.concurrency': 3,
  /** Truncation limit for collected text (spec section 6.3, item 1). */
  'indexer.maxChars': 20000,
  /** How many recent conversations give their first prompt to the indexer. */
  'indexer.recentConversations': 8,
  /**
   * GitHub and Bitbucket owners that suggest a project's version-control
   * account (Phase 8 spec section 5.5). Each value is an account ID. The
   * accounts service adds the private defaults file's owner map, whose values
   * are labels, until Dave saves a map of his own.
   */
  'accounts.ownerMap': {} as Record<string, string>,
  /**
   * The default model provider (spec section 6.14, item 2). A null model means
   * the model rules choose it.
   */
  'sessions.defaultProvider': {
    env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'global' },
    model: null,
  } as { env: Record<string, string>; model: string | null },
  /** CLAUDE_CODE_SUBAGENT_MODEL. An alias maps to the models.* ID (spec section 6.20, item 7). */
  'sessions.subagentModel': 'sonnet',
  /** Appended to the lead's system prompt (spec section 6.20, item 8). Empty means ACC's default text. */
  'sessions.modelGuidance': '',
  /** An idle conversation's Claude process ends after this many minutes. The next message resumes it. */
  'sessions.idleCloseMinutes': 30,
  /** True once Dave has finished the setup screen (Phase 8 spec section 3, item 2). */
  'setup.complete': false as boolean,
  /** The last result of each readiness check. Only src/server/setup writes it. */
  'setup.checks': {} as Partial<Record<ReadinessCheckId, StoredCheck>>,
  /** The optional setup items that Dave skipped. */
  'setup.skipped': [] as OptionalItem[],
  /** The host path of the workspace that ACC detected, for when HOST_WORKSPACE_DIR is unset (Phase 8 spec section 4.3). */
  'setup.hostWorkspaceDir': null as string | null,
};

export type SettingKey = keyof typeof DEFAULT_SETTINGS;
export type SettingValue<K extends SettingKey> = (typeof DEFAULT_SETTINGS)[K];

/** One login, name, and email of the older private defaults shape. */
export interface PrivateIdentity {
  login?: string;
  name?: string;
  email?: string;
}

/** One entry of the private defaults file's `accounts` list (Phase 8 spec section 5.7). It never holds a token. */
export interface PrivateAccount {
  kind: AccountKind;
  label: string | null;
  /** The kind's non-secret fields, named as in AccountInput. */
  fields: Record<string, string | number | null>;
}

/**
 * The shape of the private defaults file (milestone M23 and Phase 8 spec
 * section 5.7). Every field is optional, and an unknown key is ignored, so
 * Dave's file can grow without a release. See docs/build/DEVELOPING.md for
 * the full shape and an example with placeholder values.
 */
export interface PrivateDefaultsFile {
  /** A list of accounts, or the older shape with one personal and one work GitHub identity. */
  accounts?: PrivateAccount[] | { personal?: PrivateIdentity; work?: PrivateIdentity };
  /** Owners and the labels of the accounts that they suggest (Phase 8 spec section 5.5). */
  ownerMap?: Record<string, string>;
  /** The older place for the NAS settings. A list entry of kind "nas" replaces it. */
  nas?: { host?: string; user?: string; port?: number; basePath?: string };
  /** ANTHROPIC_VERTEX_PROJECT_ID for the default provider (spec section 6.14, item 2). */
  vertexProjectId?: string;
}

/** The fields that a list entry may hold. A key that is not here, such as a token, never leaves the parser. */
const ACCOUNT_FIELDS: Record<AccountKind, Record<string, 'string' | 'number'>> = {
  github: { login: 'string', commitName: 'string', commitEmail: 'string' },
  bitbucket: { email: 'string', workspace: 'string', projectKey: 'string', commitName: 'string', commitEmail: 'string' },
  nas: { host: 'string', user: 'string', port: 'number', basePath: 'string', commitName: 'string', commitEmail: 'string' },
  asana: { workspaceGid: 'string' },
};

function cleanAccountEntry(v: unknown): PrivateAccount {
  if (!isPlainObject(v)) throw new Error('must be an object');
  const kind = v.kind as AccountKind;
  if (!ACCOUNT_KINDS.includes(kind)) throw new Error(`needs a "kind" of ${ACCOUNT_KINDS.join(', ')}`);
  if (v.label !== undefined && v.label !== null && typeof v.label !== 'string') throw new Error('has a "label" that is not a string');
  const fields: PrivateAccount['fields'] = {};
  for (const [name, type] of Object.entries(ACCOUNT_FIELDS[kind])) {
    const value = v[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== type) throw new Error(`has a "${name}" that is not a ${type}`);
    fields[name] = value as string | number;
  }
  return { kind, label: typeof v.label === 'string' ? v.label.trim() || null : null, fields };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Reads only `login`, `name`, and `email` off `v` and drops everything else,
 * so an unknown nested key (such as `accounts.personal.extra`) never reaches
 * the rest of ACC. Throws only when a field that is present has the
 * wrong shape.
 */
function cleanIdentityPatch(v: unknown): { login?: string; name?: string; email?: string } {
  if (!isPlainObject(v)) throw new Error('must be an object with login, name, and email strings');
  const out: { login?: string; name?: string; email?: string } = {};
  for (const field of ['login', 'name', 'email'] as const) {
    const value = v[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`"${field}" must be a string`);
    out[field] = value;
  }
  return out;
}

/** Parses and validates the raw JSON of a private defaults file. Throws on any shape problem. */
export function parsePrivateDefaults(raw: unknown): PrivateDefaultsFile {
  if (!isPlainObject(raw)) throw new Error('the top level must be a JSON object');
  const out: PrivateDefaultsFile = {};

  if (Array.isArray(raw.accounts)) {
    out.accounts = raw.accounts.map((v: unknown, i) => {
      try {
        return cleanAccountEntry(v);
      } catch (err) {
        throw new Error(`Entry ${i + 1} of "accounts" ${(err as Error).message}`);
      }
    });
  } else if (raw.accounts !== undefined) {
    if (!isPlainObject(raw.accounts)) throw new Error('"accounts" must be a list or an object');
    const accounts: { personal?: PrivateIdentity; work?: PrivateIdentity } = {};
    for (const key of ['personal', 'work'] as const) {
      const v = raw.accounts[key];
      if (v === undefined) continue;
      try {
        accounts[key] = cleanIdentityPatch(v);
      } catch (err) {
        throw new Error(`"accounts.${key}" ${(err as Error).message}`);
      }
    }
    out.accounts = accounts;
  }

  if (raw.ownerMap !== undefined) {
    if (!isPlainObject(raw.ownerMap)) throw new Error('"ownerMap" must be an object');
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.ownerMap)) {
      if (typeof v === 'string' && v.trim()) map[k] = v.trim();
    }
    out.ownerMap = map;
  }

  if (raw.nas !== undefined) {
    if (!isPlainObject(raw.nas)) throw new Error('"nas" must be an object');
    const n = raw.nas;
    out.nas = {
      host: typeof n.host === 'string' ? n.host : undefined,
      user: typeof n.user === 'string' ? n.user : undefined,
      port: typeof n.port === 'number' ? n.port : undefined,
      basePath: typeof n.basePath === 'string' ? n.basePath : undefined,
    };
  }

  if (raw.vertexProjectId !== undefined) {
    if (typeof raw.vertexProjectId !== 'string') throw new Error('"vertexProjectId" must be a string');
    out.vertexProjectId = raw.vertexProjectId;
  }

  return out;
}

/**
 * Reads ACC's private defaults file, if Dave made one (milestone M23). The
 * file lives outside the repo, in the data dir's Docker volume, so git never
 * sees it. A missing file is normal: every setting then keeps its placeholder
 * default. A file that exists but has the wrong shape logs one warning and is
 * ignored, so a bad file can never crash ACC.
 */
export function loadPrivateDefaults(
  filePath: string,
  log: (msg: string, extra?: Record<string, unknown>) => void = () => {},
): PrivateDefaultsFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsePrivateDefaults(raw);
  } catch (err) {
    log(`ACC could not use the private defaults file at ${filePath}, so it falls back to placeholder defaults. ${(err as Error).message}`, { filePath });
    return null;
  }
}

/** Where ACC looks for the private defaults file: ACC_PRIVATE_DEFAULTS, else <dataDir>/private-defaults.json. */
export function privateDefaultsPath(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.ACC_PRIVATE_DEFAULTS?.trim() || path.join(dataDir, 'private-defaults.json');
}

/**
 * ACC's own environment, as a fallback for the default Vertex project ID and
 * region when neither a saved setting nor the private defaults file names one
 * (spec section 6.14, item 2, and section 12). context.ts passes ACC's own
 * ANTHROPIC_VERTEX_PROJECT_ID and CLOUD_ML_REGION here, outside Vitest.
 */
export interface ProviderEnvFallback {
  vertexProjectId?: string | null;
  vertexRegion?: string | null;
}

/**
 * Overlays ACC's own environment and then a private defaults file onto the
 * placeholder defaults, so the order for the default Vertex project ID is:
 * a value Dave saved (handled in Settings.get), then the private defaults
 * file, then ACC's own environment, then the ship-time placeholder.
 */
function mergeDefaults(file: PrivateDefaultsFile | null, envFallback: ProviderEnvFallback | null = null): typeof DEFAULT_SETTINGS {
  if (!file && !envFallback?.vertexProjectId && !envFallback?.vertexRegion) return DEFAULT_SETTINGS;
  const out = { ...DEFAULT_SETTINGS };

  if (envFallback?.vertexProjectId || envFallback?.vertexRegion) {
    out['sessions.defaultProvider'] = {
      ...DEFAULT_SETTINGS['sessions.defaultProvider'],
      env: {
        ...DEFAULT_SETTINGS['sessions.defaultProvider'].env,
        ...(envFallback.vertexProjectId ? { ANTHROPIC_VERTEX_PROJECT_ID: envFallback.vertexProjectId } : {}),
        ...(envFallback.vertexRegion ? { CLOUD_ML_REGION: envFallback.vertexRegion } : {}),
      },
    };
  }
  if (!file) return out;

  if (file.vertexProjectId) {
    out['sessions.defaultProvider'] = {
      ...out['sessions.defaultProvider'],
      env: { ...out['sessions.defaultProvider'].env, ANTHROPIC_VERTEX_PROJECT_ID: file.vertexProjectId },
    };
  }

  return out;
}

/** Where the default Vertex project ID comes from, when nothing Dave saved overrides it (spec section 6.14, item 2). */
export type DefaultProviderSource = 'private-defaults' | 'acc-environment' | 'placeholder';

export class Settings {
  private readonly defaults: typeof DEFAULT_SETTINGS;
  /** Where the default provider's project ID comes from before any saved value (spec section 6.14, item 2). */
  readonly defaultProviderSource: DefaultProviderSource;

  constructor(
    private readonly db: Db,
    privateDefaults: PrivateDefaultsFile | null = null,
    envFallback: ProviderEnvFallback | null = null,
  ) {
    this.defaults = mergeDefaults(privateDefaults, envFallback);
    this.defaultProviderSource = privateDefaults?.vertexProjectId ? 'private-defaults' : envFallback?.vertexProjectId ? 'acc-environment' : 'placeholder';
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return this.defaults[key];
    try {
      return JSON.parse(row.value_json) as SettingValue<K>;
    } catch {
      return this.defaults[key];
    }
  }

  /** Whether Dave has saved a value for this key, as opposed to it coming from a default. */
  hasSaved<K extends SettingKey>(key: K): boolean {
    const row = this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key);
    return row !== undefined;
  }

  set<K extends SettingKey>(key: K, value: SettingValue<K>): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  all(): { [K in SettingKey]: SettingValue<K> } {
    const out = { ...this.defaults };
    for (const key of Object.keys(this.defaults) as SettingKey[]) {
      (out as Record<string, unknown>)[key] = this.get(key);
    }
    return out;
  }
}

/**
 * The logins that older versions shipped as defaults (milestone M23). They
 * name nobody, so ACC never saves an account with one of them.
 */
const PLACEHOLDER_LOGINS = ['your-personal-login', 'your-work-login'];

export function isPlaceholderLogin(login: string): boolean {
  return PLACEHOLDER_LOGINS.includes(login.trim().toLowerCase());
}

/**
 * Whether a Vertex project ID is still the ship-time placeholder
 * `your-gcp-project` (spec section 6.14, item 2, and milestone M23). The
 * Settings page's provider refusal and the upgrade-safety warning both use
 * this, so the placeholder is refused and flagged the same way everywhere.
 */
export function isPlaceholderVertexProject(projectId: string | undefined): boolean {
  return projectId === DEFAULT_SETTINGS['sessions.defaultProvider'].env.ANTHROPIC_VERTEX_PROJECT_ID;
}
