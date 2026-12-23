// Stores the Bitbucket API token and its settings (milestone M19, spec
// section 6.10, item 6).
//
// The settings live in <dataDir>/bitbucket.json, a file in the acc-data
// volume, exactly like the Asana tokens. The token never goes into SQLite and
// never leaves the server. The file has mode 0600, and every write goes to a
// temp file first and then replaces the file with a rename.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BitbucketLastTest, BitbucketStatus } from '../../shared/bitbucket.js';
import { InvalidInputError } from '../git/errors.js';

export const BITBUCKET_FILE = 'bitbucket.json';
const TOKEN_MAX = 1000;

export interface BitbucketRecord {
  token: string;
  email: string;
  workspace: string;
  projectKey: string | null;
  savedAt: string;
  lastTest: BitbucketLastTest | null;
}

/** Checks a token loosely. The message never quotes the token. */
export function validateBitbucketToken(token: unknown): string {
  if (typeof token !== 'string') throw new InvalidInputError('The Bitbucket token must be text.');
  const t = token.trim();
  if (!t) throw new InvalidInputError('The Bitbucket token is empty.');
  if (t.length > TOKEN_MAX) throw new InvalidInputError(`The Bitbucket token is longer than ${TOKEN_MAX} characters.`);
  if (/[\s\p{C}]/u.test(t)) throw new InvalidInputError('The Bitbucket token has a space or a control character in it.');
  return t;
}

/** A workspace ID, as it appears in bitbucket.org/<workspace>/<repo>. */
export function validateWorkspace(v: unknown): string {
  const w = typeof v === 'string' ? v.trim() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,61}$/i.test(w)) {
    throw new InvalidInputError('The Bitbucket workspace may hold only letters, digits, "-", and "_", as in bitbucket.org/<workspace>.');
  }
  return w;
}

export function validateProjectKey(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const k = typeof v === 'string' ? v.trim() : '';
  if (!k) return null;
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) throw new InvalidInputError('The Bitbucket project key may hold only letters, digits, and "_", and it starts with a letter.');
  return k.toUpperCase();
}

export function validateEmail(v: unknown): string {
  const e = typeof v === 'string' ? v.trim() : '';
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new InvalidInputError('Type the email address of the Atlassian account that owns the token.');
  return e;
}

function cleanRecord(raw: unknown): BitbucketRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.token !== 'string' || !r.token) return null;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const lt = r.lastTest as Record<string, unknown> | null | undefined;
  return {
    token: r.token,
    email: text(r.email),
    workspace: text(r.workspace),
    projectKey: typeof r.projectKey === 'string' && r.projectKey ? r.projectKey : null,
    savedAt: text(r.savedAt) || new Date(0).toISOString(),
    lastTest:
      lt && typeof lt === 'object' && typeof lt.ok === 'boolean' ? { ok: lt.ok, at: String(lt.at ?? ''), message: String(lt.message ?? '') } : null,
  };
}

export class BitbucketStore {
  readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = path.join(dataDir, BITBUCKET_FILE);
  }

  /** Reads the file. A missing or damaged file counts as empty, and the next save replaces it. */
  get(): BitbucketRecord | null {
    if (!existsSync(this.file)) return null;
    try {
      return cleanRecord(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      return null;
    }
  }

  /** Writes a temp file with mode 0600 and renames it over the settings file. */
  private write(rec: BitbucketRecord): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, ...rec }, null, 2) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    chmodSync(this.file, 0o600);
  }

  /**
   * Saves the settings. The first save needs the token, the email, and the
   * workspace. A later save without a token keeps the saved token.
   */
  save(input: { token?: string; email?: string; workspace?: string; projectKey?: string | null }): BitbucketRecord {
    const current = this.get();
    const token = input.token !== undefined ? validateBitbucketToken(input.token) : current?.token;
    if (!token) throw new InvalidInputError('Paste the Bitbucket API token first.');
    const email = input.email !== undefined ? validateEmail(input.email) : current?.email;
    if (!email) throw new InvalidInputError('Type the email address of the Atlassian account that owns the token.');
    const workspace = input.workspace !== undefined ? validateWorkspace(input.workspace) : current?.workspace;
    if (!workspace) throw new InvalidInputError('Type the Bitbucket workspace that new repos go in.');
    const projectKey = input.projectKey !== undefined ? validateProjectKey(input.projectKey) : (current?.projectKey ?? null);
    const tokenChanged = input.token !== undefined && token !== current?.token;
    const rec: BitbucketRecord = {
      token,
      email,
      workspace,
      projectKey,
      savedAt: tokenChanged || !current ? this.now().toISOString() : current.savedAt,
      // A new token or account has not been tested yet.
      lastTest: tokenChanged || email !== current?.email ? null : (current?.lastTest ?? null),
    };
    this.write(rec);
    return rec;
  }

  setLastTest(lastTest: BitbucketLastTest): void {
    const rec = this.get();
    if (!rec) return;
    rec.lastTest = lastTest;
    this.write(rec);
  }

  remove(): boolean {
    if (!existsSync(this.file)) return false;
    rmSync(this.file, { force: true });
    return true;
  }

  /** The settings without the token. */
  status(): BitbucketStatus {
    const rec = this.get();
    return {
      configured: Boolean(rec),
      email: rec?.email || null,
      workspace: rec?.workspace || null,
      projectKey: rec?.projectKey ?? null,
      savedAt: rec?.savedAt ?? null,
      lastTest: rec?.lastTest ?? null,
    };
  }
}
