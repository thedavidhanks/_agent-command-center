// Local wall-clock times in an IANA time zone, without a date library.
// The sign-in reminders run at local hours (spec section 6.8, items 6 to 8).
// The zone is a setting. Its default is the container's own zone.

/** The container's zone. Node honours the TZ variable. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock date and time of an instant in a zone. */
export function localParts(date: Date, tz: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatterFor(tz).formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year!,
    month: out.month!,
    day: out.day!,
    hour: out.hour! % 24,
    minute: out.minute!,
    second: out.second!,
  };
}

/** The zone's offset from UTC at an instant, in milliseconds. */
export function offsetMs(date: Date, tz: string): number {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const whole = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - whole;
}

/**
 * The instant at which the zone's clock shows a wall-clock time. Day values
 * past the month's end roll over, as Date.UTC does. A time that a daylight
 * saving change skips maps to a nearby real instant.
 */
export function localToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = offsetMs(new Date(guess), tz);
  let t = guess - first;
  const second = offsetMs(new Date(t), tz);
  if (second !== first) t = guess - second;
  return new Date(t);
}

export interface HourMinute {
  hour: number;
  minute: number;
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function isValidHhmm(value: string): boolean {
  return HHMM.test(value);
}

/** Parses "17:00" or "8:00". Throws on anything else. */
export function parseHhmm(value: string): HourMinute {
  const m = HHMM.exec(value);
  if (!m) throw new Error(`"${value}" is not a time such as 17:00`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** The first instant strictly after `after` at which the local clock shows `hhmm`. */
export function nextLocalTime(after: Date, hhmm: string, tz: string): Date {
  const { hour, minute } = parseHhmm(hhmm);
  const p = localParts(after, tz);
  for (let addDays = 0; addDays < 4; addDays++) {
    const candidate = localToUtc(p.year, p.month, p.day + addDays, hour, minute, tz);
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  throw new Error('nextLocalTime found no candidate');
}

/** The last instant at or before `atOrBefore` at which the local clock showed `hhmm`. */
export function prevLocalTime(atOrBefore: Date, hhmm: string, tz: string): Date {
  const { hour, minute } = parseHhmm(hhmm);
  const p = localParts(atOrBefore, tz);
  for (let subDays = 0; subDays < 4; subDays++) {
    const candidate = localToUtc(p.year, p.month, p.day - subDays, hour, minute, tz);
    if (candidate.getTime() <= atOrBefore.getTime()) return candidate;
  }
  throw new Error('prevLocalTime found no candidate');
}

/** A short local time for alert text, such as "9:14 PM" or "Thu 9:14 PM". */
export function formatLocal(date: Date, tz: string, withDay = false): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    ...(withDay ? { weekday: 'short' as const } : {}),
  }).format(date);
}
