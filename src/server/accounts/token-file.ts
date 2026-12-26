// The files that hold API tokens, version 2 (Phase 8 spec section 5.1, item 2).
//
// Asana and Bitbucket each keep one file in the data folder, keyed by account
// ID. Tokens never go into SQLite. A file has mode 0600, and every write goes
// to a temp file first and then replaces the file with a rename. Everything
// about an account that is not secret lives in the accounts table instead.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const ASANA_TOKEN_FILE = 'asana-tokens.json';
export const BITBUCKET_FILE = 'bitbucket.json';

export interface TokenEntry {
  token: string;
  savedAt: string;
}

/**
 * What the migration needs to finish after a crash between the file and the
 * database (Phase 8 spec section 5.6, item 8). It never holds a token.
 */
export interface MigrationNote {
  /** The account ID that the old entry became. */
  id: string;
  /** The old entry's fields that are not secret. */
  fields: Record<string, unknown>;
}

export interface TokenFileData {
  version: 2;
  accounts: Record<string, TokenEntry>;
  /** Keyed by the old account name. Present only until the migration's database part is done. */
  migration?: Record<string, MigrationNote>;
}

/** Reads a JSON file. A missing or damaged file gives null. */
export function readJsonFile(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Writes a temp file with mode 0600 and renames it over the token file. */
export function writeTokenFile(file: string, data: TokenFileData): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    // The umask can't widen the mode, but a chmod makes the mode certain.
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export class TokenFile {
  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Reads the file. A missing or damaged file counts as empty, and the next save replaces it. */
  read(): TokenFileData {
    const data = readJsonFile(this.file);
    const out: TokenFileData = { version: 2, accounts: {} };
    if (data?.version !== 2) return out;
    for (const [id, raw] of Object.entries((data.accounts ?? {}) as Record<string, Partial<TokenEntry> | null>)) {
      if (raw && typeof raw.token === 'string' && raw.token) {
        out.accounts[id] = { token: raw.token, savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date(0).toISOString() };
      }
    }
    if (data.migration && typeof data.migration === 'object') out.migration = data.migration as Record<string, MigrationNote>;
    return out;
  }

  has(id: string): boolean {
    return Object.hasOwn(this.read().accounts, id);
  }

  get(id: string): string | null {
    const { accounts } = this.read();
    return Object.hasOwn(accounts, id) ? accounts[id]!.token : null;
  }

  set(id: string, token: string): void {
    const { accounts } = this.read();
    accounts[id] = { token, savedAt: this.now().toISOString() };
    writeTokenFile(this.file, { version: 2, accounts });
  }

  /** Removes one account's token. It returns false when there was none. */
  remove(id: string): boolean {
    const { accounts } = this.read();
    if (!Object.hasOwn(accounts, id)) return false;
    delete accounts[id];
    writeTokenFile(this.file, { version: 2, accounts });
    return true;
  }
}

/** Checks a token loosely. The message never quotes the token. */
export function cleanToken(token: unknown, name: string, max: number): string | { problem: string } {
  const t = typeof token === 'string' ? token.trim() : '';
  if (!t) return { problem: `The ${name} token is empty.` };
  if (t.length > max) return { problem: `The ${name} token is longer than ${max} characters.` };
  // Spaces, control characters, and other invisible characters never appear in a token.
  if (/[\s\p{C}]/u.test(t)) return { problem: `The ${name} token has a space or a control character in it.` };
  return t;
}
