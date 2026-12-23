// Scheduled sign-in reminders (spec section 6.8, items 5 to 10, and section 6.9, item 12).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../src/server/alerts/clock.js';
import { REMINDER_KEY, latestSlot, reminderNeeded, slotBoundary } from '../src/server/auth/reminders.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const CHI = 'America/Chicago';
/** A UTC instant for a Chicago wall-clock time in December (UTC-6). */
const chi = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 11, day, hour + 6, minute));

describe('reminder rules', () => {
  const hours = { eveningTime: '17:00', morningTime: '08:00' };

  it('finds the latest evening or morning hour and its boundary', () => {
    const evening = latestSlot(chi(23, 20), hours, CHI);
    expect(evening).toEqual({ kind: 'evening', at: chi(23, 17) });
    expect(slotBoundary(evening, hours, CHI)).toEqual(chi(24, 8));
    const morning = latestSlot(chi(24, 9), hours, CHI);
    expect(morning).toEqual({ kind: 'morning', at: chi(24, 8) });
    expect(slotBoundary(morning, hours, CHI)).toEqual(chi(24, 17));
    expect(latestSlot(chi(24, 3), hours, CHI)).toEqual({ kind: 'evening', at: chi(23, 17) });
  });

  it('needs a reminder only when a known sign-in ends before the boundary', () => {
    expect(reminderNeeded(chi(23, 22), chi(24, 8))).toBe(true);
    expect(reminderNeeded(chi(24, 9), chi(24, 8))).toBe(false);
    expect(reminderNeeded(chi(24, 8), chi(24, 8))).toBe(false);
    expect(reminderNeeded(null, chi(24, 8))).toBe(false);
  });
});

describe('ReminderScheduler', () => {
  let f: Fixture;
  let ctx: AppContext;
  let clock: FakeClock;

  beforeEach(() => {
    f = makeFixture();
    clock = new FakeClock(chi(23, 9));
    ctx = createContext(f.config, { describer: new FakeDescriber(), clock });
    ctx.auth.settings.set({ timeZone: CHI });
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  const at = (d: Date) => {
    clock.set(d);
    ctx.auth.reminders.tick();
    return ctx.auth.reminders.current();
  };

  it('raises "sign in for the night" at the evening hour when the sign-in ends overnight (Phase 2 acceptance)', () => {
    // Dave signed in at 06:00. A 16-hour sign-in ends at 22:00, before 08:00.
    ctx.auth.settings.setLastSignInAt(chi(23, 6));
    expect(at(chi(23, 9))).toBeNull(); // The morning check passes: 22:00 is after 17:00.
    expect(at(chi(23, 16, 59))).toBeNull();
    const reminder = at(chi(23, 17))!;
    expect(reminder).toMatchObject({
      kind: 'signin_reminder',
      title: 'Sign in for the night',
      fixCommand: 'gcloud auth login --update-adc',
      dedupeKey: REMINDER_KEY,
    });
    expect(reminder.meta).toMatchObject({ reminder: 'night', mustLastUntil: chi(24, 8).toISOString() });
    expect(reminder.body).toContain('10:00 PM');
    expect(ctx.alerts.list().needYou[0]!.id).toBe(reminder.id);
  });

  it('raises no night reminder when the sign-in lasts past the morning hour', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 16)); // Ends 08:00 the next day, not before it.
    expect(at(chi(23, 17))).toBeNull();
  });

  it('raises "sign in for the day" at the morning hour when the sign-in ends before the evening hour', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 20)); // Ends 12:00 the next day.
    expect(at(chi(23, 21))).toBeNull();
    expect(at(chi(24, 7, 59))).toBeNull();
    const reminder = at(chi(24, 8))!;
    expect(reminder).toMatchObject({ title: 'Sign in for the day' });
    expect(reminder.meta).toMatchObject({ reminder: 'day', mustLastUntil: chi(24, 17).toISOString() });
  });

  it('repeats every hour and moves the reminder back to the top each time', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 6));
    at(chi(23, 16));
    const first = at(chi(23, 17, 0))!;
    // A sign-in failure that arrives later sits above the reminder.
    clock.set(chi(23, 17, 10));
    const failure = ctx.alerts.raise({ kind: 'signin', title: 'Sign in to GitHub', dedupeKey: 'signin:gh:x' });
    expect(ctx.alerts.list().needYou.map((a) => a.id)).toEqual([first.id, failure.id]);

    expect(at(chi(23, 17, 59))!.raisedAt).toBe(first.raisedAt);
    const repeat = at(chi(23, 18, 0, ))!;
    expect(repeat.id).toBe(first.id);
    expect(repeat.raisedAt).toBe(chi(23, 18).toISOString());
    expect(ctx.alerts.list().needYou[0]!.id).toBe(first.id);

    // A late tick still keeps the repeats on the hour.
    expect(at(chi(23, 19, 20))!.raisedAt).toBe(chi(23, 19, 20).toISOString());
    expect(at(chi(23, 19, 50))!.raisedAt).toBe(chi(23, 19, 20).toISOString());
    expect(at(chi(23, 20, 0))!.raisedAt).toBe(chi(23, 20).toISOString());
  });

  it('stops repeating while postponed, until the next morning or evening hour', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 6));
    at(chi(23, 16));
    const reminder = at(chi(23, 17))!;
    clock.set(chi(23, 17, 30));
    ctx.alerts.postpone(reminder.id);
    expect(at(chi(23, 18))!.postponed).toBe(true);
    expect(at(chi(24, 3))!.postponed).toBe(true);
    expect(ctx.alerts.counts()).toMatchObject({ needYou: 0, later: 1 });

    // At 08:00 the sign-in has ended, so the morning rule raises it again.
    const morning = at(chi(24, 8))!;
    expect(morning.id).toBe(reminder.id);
    expect(morning.postponed).toBe(false);
    expect(morning.title).toBe('Sign in for the day');
    expect(morning.body).toContain('ended');
    expect(ctx.alerts.counts()).toMatchObject({ needYou: 1, later: 0 });
  });

  it('resolves the reminder when Dave signs in', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 6));
    at(chi(23, 16));
    const reminder = at(chi(23, 17))!;
    clock.set(chi(23, 17, 20));
    ctx.auth.reminders.recordSignIn(clock.now(), 'manual');
    expect(ctx.alerts.get(reminder.id)!.status).toBe('resolved');
    expect(ctx.auth.settings.lastSignInAt()).toBe(chi(23, 17, 20).toISOString());
    expect(at(chi(23, 18))).toBeNull();
  });

  it('catches up on an hour that passed while the app was down', () => {
    ctx.auth.settings.setLastSignInAt(chi(23, 6));
    at(chi(23, 12));
    expect(at(chi(23, 21, 30))).toMatchObject({ title: 'Sign in for the night' });
  });

  it('raises nothing while the sign-in time is unknown', () => {
    at(chi(23, 12));
    expect(at(chi(23, 17))).toBeNull();
    expect(at(chi(24, 8))).toBeNull();
  });

  it('uses the configured hours and lifetime', () => {
    ctx.auth.settings.set({ eveningTime: '18:30', lifetimeHours: 12 });
    ctx.auth.settings.setLastSignInAt(chi(23, 7)); // Ends 19:00.
    at(chi(23, 9));
    expect(at(chi(23, 17))).toBeNull();
    // At 18:30 the 19:00 end is before 08:00.
    expect(at(chi(23, 18, 30))).toMatchObject({ title: 'Sign in for the night' });
  });

  it('defaults the zone to the system zone', () => {
    ctx.auth.settings.set({ timeZone: '' });
    expect(ctx.auth.settings.effectiveTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(() => ctx.auth.settings.set({ timeZone: 'Nowhere/Land' })).toThrow();
    expect(() => ctx.auth.settings.set({ eveningTime: '08:00' })).toThrow();
  });
});
