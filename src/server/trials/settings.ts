// Trial and advisor settings (spec section 6.20, items 14 and 29). They live
// in the settings table under keys that start with "trials.". This module
// keeps its own defaults, as the review settings do.
import type { Db } from '../db/index.js';
import type { TrialSettingsValue } from '../../shared/trials.js';
import { InvalidInputError } from '../git/errors.js';

export const TRIAL_DEFAULTS: TrialSettingsValue = {
  dailySpendLimitUsd: 10,
  maxCases: 5,
  minPassRate: 0.6,
  maxTurns: 30,
  runTimeoutMinutes: 15,
  advisorEnabled: true,
  advisorIntervalDays: 7,
  adoptionMinCalls: 5,
};

type Rule = { min: number; max: number; integer: boolean; message: string };

const RULES: Partial<Record<keyof TrialSettingsValue, Rule>> = {
  dailySpendLimitUsd: { min: 0, max: 1000, integer: false, message: 'The daily trial spend limit must be a number of dollars from 0 to 1,000.' },
  maxCases: { min: 1, max: 5, integer: true, message: 'A trial can have from 1 to 5 cases.' },
  minPassRate: { min: 0, max: 1, integer: false, message: 'The pass rate for Apply must be a number from 0 to 1.' },
  maxTurns: { min: 1, max: 200, integer: true, message: 'The turn limit of a trial run must be a whole number from 1 to 200.' },
  runTimeoutMinutes: { min: 1, max: 120, integer: true, message: 'The time limit of a trial run must be a whole number of minutes from 1 to 120.' },
  advisorIntervalDays: { min: 1, max: 90, integer: true, message: 'The advisor interval must be a whole number of days from 1 to 90.' },
  adoptionMinCalls: { min: 1, max: 1000, integer: true, message: 'The live call count must be a whole number from 1 to 1,000.' },
};

export class TrialSettings {
  constructor(private readonly db: Db) {}

  get(): TrialSettingsValue {
    const out = { ...TRIAL_DEFAULTS };
    for (const field of Object.keys(TRIAL_DEFAULTS) as (keyof TrialSettingsValue)[]) {
      const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(`trials.${field}`) as { value_json: string } | undefined;
      if (!row) continue;
      try {
        const v = JSON.parse(row.value_json) as unknown;
        if (typeof v === typeof TRIAL_DEFAULTS[field]) (out as Record<string, unknown>)[field] = v;
      } catch {
        // Keep the default.
      }
    }
    return out;
  }

  update(patch: Partial<TrialSettingsValue>, now: string): TrialSettingsValue {
    for (const [field, value] of Object.entries(patch) as [keyof TrialSettingsValue, unknown][]) {
      if (value === undefined) continue;
      if (!(field in TRIAL_DEFAULTS)) throw new InvalidInputError(`ACC has no trial setting named "${field}".`);
      if (typeof TRIAL_DEFAULTS[field] === 'boolean') {
        if (typeof value !== 'boolean') throw new InvalidInputError(`${field} must be true or false.`);
        continue;
      }
      const rule = RULES[field]!;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < rule.min || value > rule.max || (rule.integer && !Number.isInteger(value))) {
        throw new InvalidInputError(rule.message);
      }
    }
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );
    for (const [field, value] of Object.entries(patch)) {
      if (value !== undefined) stmt.run(`trials.${field}`, JSON.stringify(value), now);
    }
    return this.get();
  }
}
