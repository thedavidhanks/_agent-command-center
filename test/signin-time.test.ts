// Local times in a configured zone (spec section 6.8, items 6 to 8).
import { describe, expect, it } from 'vitest';
import {
  isValidHhmm,
  isValidTimeZone,
  localParts,
  localToUtc,
  nextLocalTime,
  parseHhmm,
  prevLocalTime,
  systemTimeZone,
} from '../src/server/auth/time.js';

const CHI = 'America/Chicago';

describe('time helpers', () => {
  it('reads local parts and converts local times to UTC', () => {
    expect(localParts(new Date('2026-12-23T23:00:00Z'), CHI)).toMatchObject({ year: 2026, month: 12, day: 23, hour: 17, minute: 0 });
    expect(localToUtc(2026, 12, 23, 17, 0, CHI).toISOString()).toBe('2026-12-23T23:00:00.000Z');
    expect(localToUtc(2026, 7, 1, 17, 0, CHI).toISOString()).toBe('2026-07-01T22:00:00.000Z');
    // Day overflow rolls into the next month.
    expect(localToUtc(2026, 12, 32, 8, 0, CHI).toISOString()).toBe('2027-01-01T14:00:00.000Z');
  });

  it('finds the next and the previous local hour', () => {
    const at = new Date('2026-12-23T23:00:00Z'); // 17:00 in Chicago
    expect(nextLocalTime(at, '17:00', CHI).toISOString()).toBe('2026-12-24T23:00:00.000Z');
    expect(nextLocalTime(at, '08:00', CHI).toISOString()).toBe('2026-12-24T14:00:00.000Z');
    expect(prevLocalTime(at, '17:00', CHI).toISOString()).toBe('2026-12-23T23:00:00.000Z');
    expect(prevLocalTime(at, '08:00', CHI).toISOString()).toBe('2026-12-23T14:00:00.000Z');
    expect(prevLocalTime(new Date('2026-12-23T13:59:00Z'), '08:00', CHI).toISOString()).toBe('2026-12-22T14:00:00.000Z');
  });

  it('handles daylight saving changes', () => {
    // Spring forward on 2026-03-08: 08:00 is CDT, UTC-5.
    expect(nextLocalTime(new Date('2026-03-07T23:00:00Z'), '08:00', CHI).toISOString()).toBe('2026-03-08T13:00:00.000Z');
    // Fall back on 2026-11-01: 08:00 is CST, UTC-6.
    expect(nextLocalTime(new Date('2026-10-31T22:00:00Z'), '08:00', CHI).toISOString()).toBe('2026-11-01T14:00:00.000Z');
  });

  it('validates zones and times', () => {
    expect(isValidTimeZone(CHI)).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone(systemTimeZone())).toBe(true);
    expect(isValidHhmm('17:00')).toBe(true);
    expect(isValidHhmm('8:30')).toBe(true);
    expect(isValidHhmm('24:00')).toBe(false);
    expect(parseHhmm('08:05')).toEqual({ hour: 8, minute: 5 });
    expect(() => parseHhmm('noon')).toThrow();
  });
});
