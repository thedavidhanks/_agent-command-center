// Stores the Asana personal access tokens (spec section 6.10, item 9).
//
// The tokens live in <dataDir>/asana-tokens.json, a file in the acc-data
// volume. They never go into SQLite. The file has mode 0600, and every write
// goes to a temp file first and then replaces the file with a rename.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ASANA_ACCOUNTS, type AsanaAccount, type AsanaLastTest } from '../../shared/asana.js';
import { InvalidInputError } from '../git/errors.js';

export const ASANA_TOKEN_FILE = 'asana-tokens.json';
const TOKEN_MAX = 500;

export interface AsanaTokenRecord {
  token: string;
  workspaceGid: string | null;
  workspaceName: string | null;
  savedAt: string;
  lastTest: AsanaLastTest | null;
}

/** One account's settings without the token. */
export interface AsanaTokenSummary {
  account: AsanaAccount;
  configured: boolean;
  workspaceGid: string | null;
  workspaceName: string | null;
  savedAt: string | null;
  lastTest: AsanaLastTest | null;
}

interface TokenFile {
  version: 1;
  accounts: Partial<Record<AsanaAccount, AsanaTokenRecord>>;
}

/** Checks a token loosely. The message never quotes the token. */
export function validateAsanaToken(token: unknown): string {
  if (typeof token !== 'string') throw new InvalidInputError('The Asana token must be text.');
  const t = token.trim();
  if (!t) throw new InvalidInputError('The Asana token is empty.');
  if (t.length > TOKEN_MAX) throw new InvalidInputError(`The Asana token is longer than ${TOKEN_MAX} characters.`);
  // Spaces, control characters, and other invisible characters never appear in a token.
  if (/[\s\p{C}]/u.test(t)) throw new InvalidInputError('The Asana token has a space or a control character in it.');
  return t;
}

function cleanRecord(raw: unknown): AsanaTokenRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.token !== 'string' || !r.token) return null;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const lt = r.lastTest as Record<string, unknown> | null | undefined;
  return {
    token: r.token,
    workspaceGid: text(r.workspaceGid),
    workspaceName: text(r.workspaceName),
    savedAt: text(r.savedAt) ?? new Date(0).toISOString(),
    lastTest:
      lt && typeof lt === 'object' && typeof lt.ok === 'boolean'
        ? { ok: lt.ok, at: String(lt.at ?? ''), message: String(lt.message ?? '') }
        : null,
  };
}

export class AsanaTokenStore {
  readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = path.join(dataDir, ASANA_TOKEN_FILE);
  }

  /** Reads the file. A missing or damaged file counts as empty, and the next save replaces it. */
  private read(): TokenFile {
    const empty: TokenFile = { version: 1, accounts: {} };
    if (!existsSync(this.file)) return empty;
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return empty;
    }
    const accounts = (data as { accounts?: unknown } | null)?.accounts;
    if (!accounts || typeof accounts !== 'object') return empty;
    const out: TokenFile = { version: 1, accounts: {} };
    for (const account of ASANA_ACCOUNTS) {
      const rec = cleanRecord((accounts as Record<string, unknown>)[account]);
      if (rec) out.accounts[account] = rec;
    }
    return out;
  }

  /** Writes a temp file with mode 0600 and renames it over the token file. */
  private write(data: TokenFile): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      // The umask can't widen the mode, but a chmod makes the mode certain.
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    chmodSync(this.file, 0o600);
  }

  get(account: AsanaAccount): AsanaTokenRecord | null {
    return this.read().accounts[account] ?? null;
  }

  save(account: AsanaAccount, input: { token: string; workspaceGid?: string | null; workspaceName?: string | null }): AsanaTokenRecord {
    const token = validateAsanaToken(input.token);
    const data = this.read();
    const rec: AsanaTokenRecord = {
      token,
      workspaceGid: input.workspaceGid ?? null,
      workspaceName: input.workspaceGid ? (input.workspaceName ?? null) : null,
      savedAt: this.now().toISOString(),
      lastTest: null,
    };
    data.accounts[account] = rec;
    this.write(data);
    return rec;
  }

  /** Sets or clears the account's workspace. It returns false when the account has no token. */
  setWorkspace(account: AsanaAccount, gid: string | null, name: string | null): boolean {
    const data = this.read();
    const rec = data.accounts[account];
    if (!rec) return false;
    rec.workspaceGid = gid;
    rec.workspaceName = gid ? name : null;
    this.write(data);
    return true;
  }

  /** Records the result of a token test. The result never holds the token. */
  setLastTest(account: AsanaAccount, lastTest: AsanaLastTest): void {
    const data = this.read();
    const rec = data.accounts[account];
    if (!rec) return;
    rec.lastTest = lastTest;
    this.write(data);
  }

  /** Removes the account's token. It returns false when there was none. */
  remove(account: AsanaAccount): boolean {
    const data = this.read();
    if (!data.accounts[account]) return false;
    delete data.accounts[account];
    this.write(data);
    return true;
  }

  /** Every account's settings, without the tokens. */
  status(): AsanaTokenSummary[] {
    const data = this.read();
    return ASANA_ACCOUNTS.map((account) => {
      const rec = data.accounts[account];
      return {
        account,
        configured: Boolean(rec),
        workspaceGid: rec?.workspaceGid ?? null,
        workspaceName: rec?.workspaceName ?? null,
        savedAt: rec?.savedAt ?? null,
        lastTest: rec?.lastTest ?? null,
      };
    });
  }
}
