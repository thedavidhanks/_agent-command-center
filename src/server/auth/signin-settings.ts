// Sign-in settings and state (spec section 6.8, items 5 and 6).
//
// The values live in the shared settings table under keys that start with
// "signin.". This class keeps its own defaults, so the sign-in work does not
// need to edit src/server/settings.ts.
import type { Db } from '../db/index.js';
import { isValidHhmm, isValidTimeZone, systemTimeZone } from './time.js';

export interface SigninSettingsValues {
  /** How long a Google sign-in lasts (spec section 6.8, item 6.1). */
  lifetimeHours: number;
  /** The evening hour, as HH:MM in the local zone (spec section 6.8, item 6.2). */
  eveningTime: string;
  /** The morning hour, as HH:MM in the local zone (spec section 6.8, item 6.3). */
  morningTime: string;
  /** An IANA zone such as America/Chicago. An empty string means the container's zone. */
  timeZone: string;
  /** How often the auth monitor runs (spec section 12, item 5). */
  checkIntervalMinutes: number;
}

/** The defaults are the app's proposal (spec section 12, items 5 and 18). */
export const DEFAULT_SIGNIN_SETTINGS: SigninSettingsValues = {
  lifetimeHours: 16,
  eveningTime: '17:00',
  morningTime: '08:00',
  timeZone: '',
  checkIntervalMinutes: 15,
};

/** What the reminder scheduler remembers between ticks and restarts. */
export interface ReminderState {
  /** The last evening or morning hour that the scheduler handled. */
  lastSlotAt: string | null;
  /** When the reminder was last raised or repeated. Repeats count hours from here. */
  lastRaisedAt: string | null;
}

export class SigninSettingsError extends Error {}

const KEYS: Record<keyof SigninSettingsValues, string> = {
  lifetimeHours: 'signin.lifetimeHours',
  eveningTime: 'signin.eveningTime',
  morningTime: 'signin.morningTime',
  timeZone: 'signin.timeZone',
  checkIntervalMinutes: 'signin.checkIntervalMinutes',
};
const LAST_SIGNIN_KEY = 'signin.lastGoogleSignInAt';
const REMINDER_STATE_KEY = 'signin.reminderState';

/** Checks a patch. Returns the cleaned values or throws SigninSettingsError. */
export function validateSigninPatch(patch: Record<string, unknown>): Partial<SigninSettingsValues> {
  const out: Partial<SigninSettingsValues> = {};
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'lifetimeHours':
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 24 * 30) {
          throw new SigninSettingsError('lifetimeHours must be a number of hours from 1 to 720');
        }
        out.lifetimeHours = value;
        break;
      case 'eveningTime':
      case 'morningTime':
        if (typeof value !== 'string' || !isValidHhmm(value)) {
          throw new SigninSettingsError(`${key} must be a time such as 17:00`);
        }
        out[key] = value.padStart(5, '0');
        break;
      case 'timeZone':
        if (typeof value !== 'string' || (value !== '' && !isValidTimeZone(value))) {
          throw new SigninSettingsError('timeZone must be an IANA zone such as America/Chicago, or empty for the system zone');
        }
        out.timeZone = value;
        break;
      case 'checkIntervalMinutes':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 24 * 60) {
          throw new SigninSettingsError('checkIntervalMinutes must be a whole number from 1 to 1440');
        }
        out.checkIntervalMinutes = value;
        break;
      default:
        throw new SigninSettingsError(`Unknown setting ${key}`);
    }
  }
  const evening = out.eveningTime;
  const morning = out.morningTime;
  if (evening !== undefined && morning !== undefined && evening === morning) {
    throw new SigninSettingsError('The evening hour and the morning hour must differ');
  }
  return out;
}

export class SigninSettings {
  constructor(private readonly db: Db) {}

  private read(key: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json) as unknown;
    } catch {
      return undefined;
    }
  }

  private write(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  get(): SigninSettingsValues {
    const out = { ...DEFAULT_SIGNIN_SETTINGS };
    for (const field of Object.keys(KEYS) as (keyof SigninSettingsValues)[]) {
      const stored = this.read(KEYS[field]);
      if (stored === undefined) continue;
      try {
        Object.assign(out, validateSigninPatch({ [field]: stored }));
      } catch {
        // A bad stored value falls back to the default.
      }
    }
    return out;
  }

  /** Validates and saves a patch. Returns the new values. */
  set(patch: Record<string, unknown>): SigninSettingsValues {
    const clean = validateSigninPatch(patch);
    const merged = { ...this.get(), ...clean };
    if (merged.eveningTime === merged.morningTime) {
      throw new SigninSettingsError('The evening hour and the morning hour must differ');
    }
    for (const [field, value] of Object.entries(clean)) {
      this.write(KEYS[field as keyof SigninSettingsValues], value);
    }
    return merged;
  }

  /** The zone that the reminders use. */
  effectiveTimeZone(): string {
    return this.get().timeZone || systemTimeZone();
  }

  /** The last successful Google sign-in, as ISO text, or null when unknown. */
  lastSignInAt(): string | null {
    const v = this.read(LAST_SIGNIN_KEY);
    return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null;
  }

  setLastSignInAt(at: Date): void {
    this.write(LAST_SIGNIN_KEY, at.toISOString());
  }

  /** When the current sign-in ends, or null when the sign-in time is unknown. */
  signInEndsAt(): Date | null {
    const last = this.lastSignInAt();
    if (!last) return null;
    return new Date(Date.parse(last) + this.get().lifetimeHours * 3_600_000);
  }

  reminderState(): ReminderState {
    const v = this.read(REMINDER_STATE_KEY) as Partial<ReminderState> | undefined;
    return {
      lastSlotAt: typeof v?.lastSlotAt === 'string' ? v.lastSlotAt : null,
      lastRaisedAt: typeof v?.lastRaisedAt === 'string' ? v.lastRaisedAt : null,
    };
  }

  setReminderState(state: ReminderState): void {
    this.write(REMINDER_STATE_KEY, state);
  }
}
