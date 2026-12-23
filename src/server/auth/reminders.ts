// Scheduled sign-in reminders (spec section 6.8, items 5 to 10, and section
// 6.9, item 12).
//
// The rules:
//   1. At the evening hour, raise "sign in for the night" when the current
//      Google sign-in ends before the next morning hour.
//   2. At the morning hour, raise "sign in for the day" when it ends before
//      the next evening hour.
//   3. Until Dave signs in, raise the reminder again every hour. Each repeat
//      moves it back to the top of the "needs you" list.
//   4. A postponed reminder does not repeat. The next morning or evening hour
//      checks again and, if the rule still holds, raises it again.
//   5. A sign-in that outlasts the reminder's boundary resolves the reminder.
//
// The scheduler works by ticks, not by timers set for each hour. Each tick
// looks at the clock and at the saved state, so a tick after a restart
// catches up on an hour that passed while the app was down.
import type { EventBus } from '../../shared/events.js';
import type { Alert } from '../../shared/alerts.js';
import type { AlertService } from '../alerts/alert-service.js';
import { systemClock, type Clock } from '../alerts/clock.js';
import type { SigninSettings, SigninSettingsValues } from './signin-settings.js';
import { formatLocal, nextLocalTime, prevLocalTime } from './time.js';

/** One reminder covers the shared Google sign-in. */
export const REMINDER_KEY = 'signin-reminder:google';
export const GOOGLE_FIX_COMMAND = 'gcloud auth login --update-adc';
const HOUR_MS = 3_600_000;

export interface Slot {
  kind: 'evening' | 'morning';
  at: Date;
}

type HourSettings = Pick<SigninSettingsValues, 'eveningTime' | 'morningTime'>;

/** The most recent evening or morning hour at or before `now`. */
export function latestSlot(now: Date, s: HourSettings, tz: string): Slot {
  const evening = prevLocalTime(now, s.eveningTime, tz);
  const morning = prevLocalTime(now, s.morningTime, tz);
  return evening.getTime() >= morning.getTime() ? { kind: 'evening', at: evening } : { kind: 'morning', at: morning };
}

/**
 * The time the sign-in must outlast for a slot. For the evening hour it is
 * the next morning hour. For the morning hour it is the next evening hour.
 */
export function slotBoundary(slot: Slot, s: HourSettings, tz: string): Date {
  return nextLocalTime(slot.at, slot.kind === 'evening' ? s.morningTime : s.eveningTime, tz);
}

/**
 * True when a reminder is due. An unknown sign-in time raises no reminder.
 * The auth monitor fills in the time from the ADC file at its first passing
 * Google check, or at the first change from failing to passing.
 */
export function reminderNeeded(signInEndsAt: Date | null, boundary: Date): boolean {
  return signInEndsAt !== null && signInEndsAt.getTime() < boundary.getTime();
}

export interface ReminderText {
  title: string;
  body: string;
}

export function reminderText(
  kind: Slot['kind'],
  endsAt: Date,
  boundary: Date,
  now: Date,
  tz: string,
): ReminderText {
  const ended = endsAt.getTime() <= now.getTime();
  const when = formatLocal(endsAt, tz, true);
  const until = formatLocal(boundary, tz, true);
  const status = ended ? `Your Google sign-in ended at ${when}.` : `Your Google sign-in ends at ${when}.`;
  if (kind === 'evening') {
    return {
      title: 'Sign in for the night',
      body: `${status} The ${kind} check needs it to last until ${until}. Sign in now so that conversations keep running overnight.`,
    };
  }
  return {
    title: 'Sign in for the day',
    body: `${status} The ${kind} check needs it to last until ${until}. Sign in now so that conversations keep running through the day.`,
  };
}

export interface ReminderSchedulerDeps {
  settings: SigninSettings;
  alerts: AlertService;
  bus: EventBus;
  clock?: Clock;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class ReminderScheduler {
  private readonly clock: Clock;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ReminderSchedulerDeps) {
    this.clock = deps.clock ?? systemClock;
  }

  /** The open reminder, if any. */
  current(): Alert | null {
    return this.deps.alerts.findOpen(REMINDER_KEY);
  }

  /** Runs the rules once at the clock's current time. Safe to call at any time. */
  tick(): void {
    const { settings, alerts } = this.deps;
    const now = this.clock.now();
    const values = settings.get();
    const tz = settings.effectiveTimeZone();
    const state = settings.reminderState();
    const endsAt = settings.signInEndsAt();
    const slot = latestSlot(now, values, tz);
    const open = this.current();

    if (!state.lastSlotAt || slot.at.getTime() > Date.parse(state.lastSlotAt)) {
      // A new evening or morning hour has come (rules 1, 2, and 4).
      state.lastSlotAt = slot.at.toISOString();
      const boundary = slotBoundary(slot, values, tz);
      if (reminderNeeded(endsAt, boundary)) {
        this.raise(slot.kind, endsAt!, boundary, now);
        state.lastRaisedAt = now.toISOString();
      } else if (open) {
        alerts.resolve(open.id);
      }
      settings.setReminderState(state);
      return;
    }

    if (!open) return;
    const boundaryText = open.meta.mustLastUntil;
    const boundary = typeof boundaryText === 'string' ? new Date(boundaryText) : slotBoundary(slot, values, tz);
    if (!reminderNeeded(endsAt, boundary)) {
      // Dave signed in (rule 5).
      alerts.resolve(open.id);
      return;
    }
    if (open.postponed) return; // Rule 4.

    // Rule 3. Repeats stay on the hour of the first raise, however late a tick runs.
    const last = state.lastRaisedAt ? Date.parse(state.lastRaisedAt) : Date.parse(open.raisedAt);
    const hours = Math.floor((now.getTime() - last) / HOUR_MS);
    if (hours >= 1) {
      const kind = open.meta.reminder === 'day' ? 'morning' : 'evening';
      this.raise(kind, endsAt!, boundary, now);
      state.lastRaisedAt = new Date(last + hours * HOUR_MS).toISOString();
      settings.setReminderState(state);
    }
  }

  private raise(kind: Slot['kind'], endsAt: Date, boundary: Date, now: Date): Alert {
    const tz = this.deps.settings.effectiveTimeZone();
    const text = reminderText(kind, endsAt, boundary, now, tz);
    return this.deps.alerts.raise({
      kind: 'signin_reminder',
      title: text.title,
      body: text.body,
      fixCommand: GOOGLE_FIX_COMMAND,
      dedupeKey: REMINDER_KEY,
      bump: true,
      meta: {
        reminder: kind === 'evening' ? 'night' : 'day',
        mustLastUntil: boundary.toISOString(),
        signinEndsAt: endsAt.toISOString(),
      },
    });
  }

  /**
   * Records a successful Google sign-in (spec section 6.8, item 5). The auth
   * monitor calls this when a gcloud check changes from failing to passing.
   * The browser terminal will call it when a sign-in completes there.
   */
  recordSignIn(at: Date, source: 'auth_check' | 'terminal' | 'manual'): void {
    this.deps.settings.setLastSignInAt(at);
    this.deps.bus.publish('signin.recorded', { at: at.toISOString(), source });
    this.tick();
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.safeTick();
    this.timer = setInterval(() => this.safeTick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private safeTick(): void {
    try {
      this.tick();
    } catch (err) {
      this.deps.log?.('reminder tick failed', { error: String(err) });
    }
  }
}
