// Settings stored as JSON in the settings table, with defaults.
import type { Db } from './db/index.js';

/**
 * Default settings. The model IDs were confirmed on 2026-12-23 against Vertex
 * project rice-tti-pocs in region global (spec section 11, item 15):
 *   1. claude-haiku-4-5 works. claude-haiku-5-5 and claude-haiku-5 return 404.
 *   2. claude-sonnet-5 works. The Phase 2 spikes also confirmed claude-sonnet-5-6,
 *      which the spikes recommend as the default (spike section 5).
 *   3. claude-opus-5-5 works.
 */
export const DEFAULT_SETTINGS = {
  'models.haiku': 'claude-haiku-4-5',
  'models.sonnet': 'claude-sonnet-5-6',
  'models.opus': 'claude-opus-5-5',
  /** Spec section 6.2, item 6, and section 12, item 4. */
  'indexer.intervalMinutes': 10,
  /** The most indexer model calls that run at once. */
  'indexer.concurrency': 3,
  /** Truncation limit for collected text (spec section 6.3, item 1). */
  'indexer.maxChars': 20000,
  /** How many recent conversations give their first prompt to the indexer. */
  'indexer.recentConversations': 8,
  /**
   * GitHub and Bitbucket owners that imply a project's account when Dave adds
   * it (spec section 6.10, item 2, and milestone M19). The add preview
   * suggests that account, and Dave can change the account later.
   */
  'accounts.ownerMap': {
    thedavidhanks: 'personal',
    'rice-dh55': 'work',
    ricews: 'work',
  } as Record<string, 'personal' | 'work'>,
  /**
   * The NAS git remote (spec section 6.11, item 5, and section 12, item 12).
   * The defaults come from the existing meal-planner remote.
   */
  'nas.host': '192.168.1.85',
  'nas.user': 'dphanks',
  'nas.port': 22,
  'nas.basePath': '/volume1/Backup/git-workspace',
  /**
   * The default model provider (spec section 6.14, item 2). A null model means
   * the model rules choose it.
   */
  'sessions.defaultProvider': {
    env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'rice-tti-pocs', CLOUD_ML_REGION: 'global' },
    model: null,
  } as { env: Record<string, string>; model: string | null },
  /** CLAUDE_CODE_SUBAGENT_MODEL. An alias maps to the models.* ID (spec section 6.20, item 7). */
  'sessions.subagentModel': 'sonnet',
  /** Appended to the lead's system prompt (spec section 6.20, item 8). Empty means ACC's default text. */
  'sessions.modelGuidance': '',
  /** An idle conversation's Claude process ends after this many minutes. The next message resumes it. */
  'sessions.idleCloseMinutes': 30,
  /** GitHub logins and commit identities for each account (spec section 2, item 5, and 6.10). */
  'accounts.identities': {
    personal: { login: 'thedavidhanks', name: 'David Hanks', email: 'dphanks@gmail.com' },
    work: { login: 'rice-dh55', name: 'David Hanks', email: 'dh55@rice.edu' },
  } as Record<'personal' | 'work', { login: string; name: string; email: string }>,
};

export type SettingKey = keyof typeof DEFAULT_SETTINGS;
export type SettingValue<K extends SettingKey> = (typeof DEFAULT_SETTINGS)[K];

export class Settings {
  constructor(private readonly db: Db) {}

  get<K extends SettingKey>(key: K): SettingValue<K> {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return DEFAULT_SETTINGS[key];
    try {
      return JSON.parse(row.value_json) as SettingValue<K>;
    } catch {
      return DEFAULT_SETTINGS[key];
    }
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
    const out = { ...DEFAULT_SETTINGS };
    for (const key of Object.keys(DEFAULT_SETTINGS) as SettingKey[]) {
      (out as Record<string, unknown>)[key] = this.get(key);
    }
    return out;
  }
}
