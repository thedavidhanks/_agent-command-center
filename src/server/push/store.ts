// Stores the phone push settings (Phase 7, milestone M25). The ntfy server
// URL, the topic, the token, the on/off switch, the delay, and the
// "no project names" choice all live in <dataDir>/push-ntfy.json, a file in
// the acc-data volume, exactly like the Asana tokens and the Bitbucket
// settings. The topic and the token never go into SQLite and never leave the
// server. The file has mode 0600, and every write goes to a temp file first
// and then replaces the file with a rename.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_PUSH_DELAY_MINUTES, DEFAULT_PUSH_SERVER_URL, type PushLastTest, type PushStatus } from '../../shared/push.js';
import { InvalidInputError } from '../git/errors.js';

export const PUSH_FILE = 'push-ntfy.json';
const TOPIC_MAX = 128;
const TOKEN_MAX = 500;
const SERVER_URL_MAX = 300;
const DELAY_MAX_MINUTES = 24 * 60;

export interface PushRecord {
  serverUrl: string;
  topic: string | null;
  token: string | null;
  enabled: boolean;
  delayMinutes: number;
  noProjectNames: boolean;
  savedAt: string;
  lastTest: PushLastTest | null;
}

/** Checks the ntfy server URL. It must be a plain http(s) address with no path or query. */
export function validateServerUrl(v: unknown): string {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) throw new InvalidInputError('The push server address is empty.');
  if (raw.length > SERVER_URL_MAX) throw new InvalidInputError(`The push server address is longer than ${SERVER_URL_MAX} characters.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidInputError('The push server address must be a full URL, such as https://ntfy.sh.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InvalidInputError('The push server address must start with http:// or https://.');
  }
  return `${url.protocol}//${url.host}`;
}

/** ntfy topics hold letters, digits, "_", and "-" (ntfy's own rule). */
export function validateTopic(v: unknown): string {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new InvalidInputError('The push topic is empty.');
  if (t.length > TOPIC_MAX) throw new InvalidInputError(`The push topic is longer than ${TOPIC_MAX} characters.`);
  if (!/^[A-Za-z0-9_-]+$/.test(t)) throw new InvalidInputError('The push topic may hold only letters, digits, "-", and "_".');
  return t;
}

/** Checks an access token loosely. The message never quotes the token. */
export function validateToken(v: unknown): string {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new InvalidInputError('The push access token is empty.');
  if (t.length > TOKEN_MAX) throw new InvalidInputError(`The push access token is longer than ${TOKEN_MAX} characters.`);
  if (/[\s\p{C}]/u.test(t)) throw new InvalidInputError('The push access token has a space or a control character in it.');
  return t;
}

export function validateDelayMinutes(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > DELAY_MAX_MINUTES) {
    throw new InvalidInputError(`The push delay must be a whole number of minutes from 0 to ${DELAY_MAX_MINUTES}.`);
  }
  return n;
}

function cleanRecord(raw: unknown): PushRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const lt = r.lastTest as Record<string, unknown> | null | undefined;
  return {
    serverUrl: text(r.serverUrl) ?? DEFAULT_PUSH_SERVER_URL,
    topic: text(r.topic),
    token: text(r.token),
    enabled: r.enabled === true,
    delayMinutes: typeof r.delayMinutes === 'number' && Number.isInteger(r.delayMinutes) && r.delayMinutes >= 0 ? r.delayMinutes : DEFAULT_PUSH_DELAY_MINUTES,
    noProjectNames: r.noProjectNames === true,
    savedAt: text(r.savedAt) ?? new Date(0).toISOString(),
    lastTest:
      lt && typeof lt === 'object' && typeof lt.ok === 'boolean'
        ? { ok: lt.ok, at: String(lt.at ?? ''), message: String(lt.message ?? '') }
        : null,
  };
}

const EMPTY_RECORD: PushRecord = {
  serverUrl: DEFAULT_PUSH_SERVER_URL,
  topic: null,
  token: null,
  enabled: false,
  delayMinutes: DEFAULT_PUSH_DELAY_MINUTES,
  noProjectNames: false,
  savedAt: new Date(0).toISOString(),
  lastTest: null,
};

export class PushStore {
  readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = path.join(dataDir, PUSH_FILE);
  }

  /** Reads the file. A missing or damaged file counts as the defaults, and the next save replaces it. */
  get(): PushRecord {
    if (!existsSync(this.file)) return EMPTY_RECORD;
    try {
      return cleanRecord(JSON.parse(readFileSync(this.file, 'utf8'))) ?? EMPTY_RECORD;
    } catch {
      return EMPTY_RECORD;
    }
  }

  /** Writes a temp file with mode 0600 and renames it over the settings file. */
  private write(rec: PushRecord): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, ...rec }, null, 2) + '\n', { mode: 0o600 });
      // The umask can't widen the mode, but a chmod makes the mode certain.
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    chmodSync(this.file, 0o600);
  }

  /**
   * Saves the settings. A field left undefined keeps its saved value, except
   * that `token: null` clears a saved token (for a server with no auth).
   */
  save(input: {
    serverUrl?: string;
    topic?: string;
    token?: string | null;
    enabled?: boolean;
    delayMinutes?: number;
    noProjectNames?: boolean;
  }): PushRecord {
    const current = this.get();
    const serverUrl = input.serverUrl !== undefined ? validateServerUrl(input.serverUrl) : current.serverUrl;
    const topic = input.topic !== undefined ? validateTopic(input.topic) : current.topic;
    const token = input.token === null ? null : input.token !== undefined ? validateToken(input.token) : current.token;
    const delayMinutes = input.delayMinutes !== undefined ? validateDelayMinutes(input.delayMinutes) : current.delayMinutes;
    const changed =
      (input.topic !== undefined && topic !== current.topic) ||
      (input.token !== undefined && token !== current.token) ||
      (input.serverUrl !== undefined && serverUrl !== current.serverUrl);
    const rec: PushRecord = {
      serverUrl,
      topic,
      token,
      enabled: input.enabled ?? current.enabled,
      delayMinutes,
      noProjectNames: input.noProjectNames ?? current.noProjectNames,
      savedAt: changed ? this.now().toISOString() : current.savedAt,
      lastTest: changed ? null : current.lastTest,
    };
    this.write(rec);
    return rec;
  }

  setLastTest(lastTest: PushLastTest): void {
    const rec = this.get();
    this.write({ ...rec, lastTest });
  }

  remove(): boolean {
    if (!existsSync(this.file)) return false;
    rmSync(this.file, { force: true });
    return true;
  }

  /** The settings without the topic or the token. */
  status(): PushStatus {
    const rec = this.get();
    return {
      configured: Boolean(rec.topic),
      enabled: rec.enabled,
      serverUrl: rec.serverUrl,
      topicConfigured: Boolean(rec.topic),
      topicLast3: rec.topic ? rec.topic.slice(-3) : null,
      tokenConfigured: Boolean(rec.token),
      delayMinutes: rec.delayMinutes,
      noProjectNames: rec.noProjectNames,
      savedAt: rec.topic ? rec.savedAt : null,
      lastTest: rec.lastTest,
    };
  }
}
