// Review settings (spec section 6.19, items 8 and 12). They live in the
// settings table under keys that start with "review.". This module keeps its
// own defaults, so it does not change the shared DEFAULT_SETTINGS.
import type { Db } from '../db/index.js';
import type { ReviewSettingsValue } from '../../shared/review.js';
import { InvalidInputError } from '../git/errors.js';

export const REVIEW_DEFAULTS: ReviewSettingsValue = {
  judgeDailyLimit: 20,
  judgeDelayMinutes: 30,
  enabled: true,
};

const KEYS: Record<keyof ReviewSettingsValue, string> = {
  judgeDailyLimit: 'review.judgeDailyLimit',
  judgeDelayMinutes: 'review.judgeDelayMinutes',
  enabled: 'review.enabled',
};

export class ReviewSettings {
  constructor(private readonly db: Db) {}

  get(): ReviewSettingsValue {
    const out = { ...REVIEW_DEFAULTS };
    for (const [field, key] of Object.entries(KEYS) as [keyof ReviewSettingsValue, string][]) {
      const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
      if (!row) continue;
      try {
        const v = JSON.parse(row.value_json) as unknown;
        if (typeof v === typeof REVIEW_DEFAULTS[field]) (out as Record<string, unknown>)[field] = v;
      } catch {
        // Keep the default.
      }
    }
    return out;
  }

  update(patch: Partial<ReviewSettingsValue>, now: string): ReviewSettingsValue {
    if (patch.judgeDailyLimit !== undefined && !(Number.isInteger(patch.judgeDailyLimit) && patch.judgeDailyLimit >= 0 && patch.judgeDailyLimit <= 1000)) {
      throw new InvalidInputError('The daily judge limit must be a whole number from 0 to 1000.');
    }
    if (patch.judgeDelayMinutes !== undefined && !(Number.isInteger(patch.judgeDelayMinutes) && patch.judgeDelayMinutes >= 0 && patch.judgeDelayMinutes <= 1440)) {
      throw new InvalidInputError('The judge delay must be a whole number of minutes from 0 to 1440.');
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new InvalidInputError('enabled must be true or false.');
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );
    for (const [field, key] of Object.entries(KEYS) as [keyof ReviewSettingsValue, string][]) {
      if (patch[field] !== undefined) stmt.run(key, JSON.stringify(patch[field]), now);
    }
    return this.get();
  }
}
