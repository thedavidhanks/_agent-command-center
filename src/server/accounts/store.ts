// Reads and writes the accounts table (Phase 8 spec section 5.1). The table
// never holds a secret. The accounts service checks every value before it
// calls this store.
import { randomBytes } from 'node:crypto';
import type {
  AccountCheckResult,
  AccountKind,
  AsanaAccountSettings,
  BitbucketAccountSettings,
  NasAccountSettings,
} from '../../shared/account-model.js';
import type { Db } from '../db/index.js';

interface AccountBase {
  id: string;
  label: string | null;
  identifier: string;
  commitName: string | null;
  commitEmail: string | null;
  /** The Docker volume of a GitHub or Bitbucket login, or a NAS key's folder inside ACC's SSH folder. */
  loginStore: string | null;
  /** Whether ACC filled the login volume or saw a login in it. */
  loginFilled: boolean;
  lastCheck: AccountCheckResult | null;
  createdAt: string;
}

export type GitHubAccount = AccountBase & { kind: 'github'; settings: null; loginStore: string };
export type BitbucketAccount = AccountBase & { kind: 'bitbucket'; settings: BitbucketAccountSettings; loginStore: string };
export type NasAccount = AccountBase & { kind: 'nas'; settings: NasAccountSettings; loginStore: string };
export type AsanaAccount = AccountBase & { kind: 'asana'; settings: AsanaAccountSettings };
export type VcAccount = GitHubAccount | BitbucketAccount | NasAccount;
export type StoredAccount = VcAccount | AsanaAccount;

interface AccountRow {
  id: string;
  kind: AccountKind;
  label: string | null;
  identifier: string;
  commit_name: string | null;
  commit_email: string | null;
  settings_json: string;
  login_store: string | null;
  login_filled: number;
  last_check_at: string | null;
  last_check_result: string | null;
  created_at: string;
}

function toAccount(row: AccountRow): StoredAccount {
  const check = row.last_check_result ? (JSON.parse(row.last_check_result) as { ok: boolean; message: string }) : null;
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    identifier: row.identifier,
    commitName: row.commit_name,
    commitEmail: row.commit_email,
    settings: row.kind === 'github' ? null : JSON.parse(row.settings_json),
    loginStore: row.login_store,
    loginFilled: row.login_filled === 1,
    lastCheck: check && row.last_check_at ? { ok: check.ok, at: row.last_check_at, message: check.message } : null,
    createdAt: row.created_at,
  } as StoredAccount;
}

/** A short random ID in lowercase. Docker volume names use it. */
export function newAccountId(): string {
  const letters = 'abcdefghijkmnpqrstuvwxyz23456789';
  return [...randomBytes(8)].map((b) => letters[b % letters.length]).join('');
}

/** What people see: the label, or else the identifier. An Asana workspace name stands in for its GID. */
export function displayNameOf(a: StoredAccount): string {
  if (a.label) return a.label;
  if (a.kind === 'asana') return a.settings.workspaceName || a.settings.workspaceGid || 'Asana without a workspace';
  return a.identifier;
}

export function isVcAccount(a: StoredAccount): a is VcAccount {
  return a.kind !== 'asana';
}

export type NewAccount = Omit<StoredAccount, 'lastCheck' | 'loginFilled' | 'createdAt'> & {
  loginFilled?: boolean;
  lastCheck?: AccountCheckResult | null;
};
export type AccountUpdate = Partial<Pick<StoredAccount, 'label' | 'identifier' | 'commitName' | 'commitEmail' | 'settings' | 'loginFilled' | 'lastCheck'>>;

export class AccountsStore {
  constructor(private readonly db: Db) {}

  list(): StoredAccount[] {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY created_at, rowid').all() as AccountRow[];
    return rows.map(toAccount);
  }

  get(id: string | null): StoredAccount | null {
    if (id === null) return null;
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  vcAccounts(): VcAccount[] {
    return this.list().filter(isVcAccount);
  }

  /** A version-control account, or null when the ID names none. */
  vc(id: string | null): VcAccount | null {
    const a = this.get(id);
    return a && isVcAccount(a) ? a : null;
  }

  /** The hosts of the NAS accounts in lowercase. A remote on one of them needs a NAS account. */
  nasHosts(): string[] {
    return this.list().flatMap((a) => (a.kind === 'nas' ? [a.settings.host.toLowerCase()] : []));
  }

  insert(a: NewAccount, now: string = new Date().toISOString()): StoredAccount {
    this.db
      .prepare(
        `INSERT INTO accounts (id, kind, label, identifier, commit_name, commit_email, settings_json, login_store, login_filled, last_check_at, last_check_result, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.kind,
        a.label,
        a.identifier,
        a.commitName,
        a.commitEmail,
        JSON.stringify(a.settings ?? {}),
        a.loginStore,
        a.loginFilled ? 1 : 0,
        a.lastCheck?.at ?? null,
        a.lastCheck ? JSON.stringify({ ok: a.lastCheck.ok, message: a.lastCheck.message }) : null,
        now,
      );
    return this.get(a.id)!;
  }

  update(id: string, patch: AccountUpdate): StoredAccount | null {
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE accounts SET label = ?, identifier = ?, commit_name = ?, commit_email = ?, settings_json = ?, login_filled = ?, last_check_at = ?, last_check_result = ?
         WHERE id = ?`,
      )
      .run(
        next.label,
        next.identifier,
        next.commitName,
        next.commitEmail,
        JSON.stringify(next.settings ?? {}),
        next.loginFilled ? 1 : 0,
        next.lastCheck?.at ?? null,
        next.lastCheck ? JSON.stringify({ ok: next.lastCheck.ok, message: next.lastCheck.message }) : null,
        id,
      );
    return this.get(id);
  }

  /** The projects that use an account. A missing project counts, and a removed one does not. */
  projectsUsing(id: string): { id: number; name: string; gitRemote: string | null }[] {
    return this.db
      .prepare(
        `SELECT id, name, git_remote AS gitRemote FROM projects
         WHERE removed_at IS NULL AND (vc_account_id = @id OR asana_account_id = @id) ORDER BY name COLLATE NOCASE`,
      )
      .all({ id }) as { id: number; name: string; gitRemote: string | null }[];
  }

  /** The removed projects that still name an account. Their stopped containers may still mount its volume. */
  removedProjectsOf(id: string): { id: number; name: string }[] {
    return this.db.prepare('SELECT id, name FROM projects WHERE removed_at IS NOT NULL AND vc_account_id = ? ORDER BY name COLLATE NOCASE').all(id) as { id: number; name: string }[];
  }

  /** Deletes an account that no project uses. A removed project that still names it loses the reference. */
  delete(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE projects SET vc_account_id = NULL WHERE vc_account_id = ? AND removed_at IS NOT NULL').run(id);
      this.db.prepare('UPDATE projects SET asana_account_id = NULL WHERE asana_account_id = ? AND removed_at IS NOT NULL').run(id);
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    })();
  }
}
