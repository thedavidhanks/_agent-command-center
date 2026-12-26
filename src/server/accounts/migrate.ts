// Converts the "personal" and "work" data of an existing instance to
// accounts (Phase 8 spec section 5.6). Migration 013 added the empty table and
// columns, and this code fills them.
//
// prepareConversion runs first, before any migration. It refuses to start when
// a project would lose its account for good, and it backs everything up.
//
// Crash safety:
//   1. projects.account exists until the conversion is done, so a start that
//      finds it runs the conversion again.
//   2. The two token files move to version 2 first, each with a temp file and a
//      rename. A moved file notes which account ID each old entry got, so a
//      second run reuses the same IDs.
//   3. Everything in SQLite then happens in one transaction, which also drops
//      projects.account.
//   4. The notes leave the token files last. A note without the old column has
//      no effect, and the next save of a token removes it as well.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AccountCheckResult, VcKind } from '../../shared/account-model.js';
import { validateNasSettings } from '../creation/nas.js';
import { FRESH_ACCOUNTS_VERSION, type Db } from '../db/index.js';
import { isPlaceholderLogin, type PrivateDefaultsFile } from '../settings.js';
import { GITHUB_LOGIN } from './gh-volumes.js';
import { accountMismatch, remoteKind, remoteOwner } from './remote.js';
import { AccountsStore, newAccountId, type NewAccount, type VcAccount } from './store.js';
import { ASANA_TOKEN_FILE, BITBUCKET_FILE, readJsonFile, writeTokenFile, type MigrationNote, type TokenFileData } from './token-file.js';

/** The volume names that older versions used. A migrated account keeps its volume. */
export const LEGACY_VOLUMES = { personal: 'gh-config-personal', work: 'gh-config-work', bitbucket: 'bitbucket-config' } as const;
/** The key folder of a migrated NAS account: ACC's SSH folder itself. */
export const LEGACY_NAS_STORE = '.';

const OLD_NAMES = ['personal', 'work'] as const;
type OldName = (typeof OLD_NAMES)[number];
const LABELS: Record<OldName, string> = { personal: 'Personal', work: 'Work' };
const OLD_KEYS = ['accounts.identities', 'accounts.ownerMap', 'nas.host', 'nas.user', 'nas.port', 'nas.basePath'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export interface ConvertOptions {
  dataDir: string;
  privateDefaults: PrivateDefaultsFile | null;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => Date;
}

function hasColumn(db: Db, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
}

const hasOldColumn = (db: Db): boolean => hasColumn(db, 'projects', 'account');

/** A saved setting, or undefined when it is missing or damaged. */
function savedSetting(db: Db, key: string): unknown {
  if (!hasColumn(db, 'settings', 'value_json')) return undefined;
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return undefined;
  }
}

interface OldIdentity {
  /** The GitHub login, or null when none is known. */
  login: string | null;
  commitName: string | null;
  commitEmail: string | null;
}

/**
 * The old personal and work identities. A login that Dave saved wins over the
 * private defaults file, which may use its older shape or the list of accounts
 * with the labels "Personal" and "Work".
 */
function oldIdentities(db: Db, file: PrivateDefaultsFile | null): Record<OldName, OldIdentity> {
  const saved = savedSetting(db, 'accounts.identities');
  const read = (v: unknown): OldIdentity => {
    const o = isObject(v) ? v : {};
    const login = text(o.login);
    const commitName = text(o.name ?? o.commitName);
    const commitEmail = text(o.email ?? o.commitEmail);
    return {
      login: GITHUB_LOGIN.test(login) && !isPlaceholderLogin(login) ? login : null,
      commitName: commitName && commitName !== 'Your Name' ? commitName : null,
      commitEmail: commitEmail && !['you@example.com', 'you@work.example'].includes(commitEmail) ? commitEmail : null,
    };
  };
  const inFile = (name: OldName): unknown =>
    Array.isArray(file?.accounts) ? file.accounts.find((a) => a.kind === 'github' && a.label?.toLowerCase() === name)?.fields : file?.accounts?.[name];
  const of = (name: OldName): OldIdentity => {
    const own = read(isObject(saved) ? saved[name] : null);
    const other = read(inFile(name));
    // The parts of one identity never mix, except that a saved identity without a login may still know the commit identity.
    if (own.login) return own;
    return other.login ? other : { login: null, commitName: own.commitName ?? other.commitName, commitEmail: own.commitEmail ?? other.commitEmail };
  };
  return { personal: of('personal'), work: of('work') };
}

/** Whether this database comes from a version before the accounts and still waits for its conversion. */
function needsConversion(db: Db): boolean {
  return hasOldColumn(db) && (db.pragma('user_version', { simple: true }) as number) < FRESH_ACCOUNTS_VERSION;
}

/**
 * Runs before any migration touches an older database. It throws, and so stops
 * the start, when a project uses "personal" or "work" and ACC can't find that
 * login, or when the backup fails. Nothing has changed at that point.
 */
export function prepareConversion(db: Db, opts: ConvertOptions & { defaultsPath: string }): { backup: string | null } {
  if (!needsConversion(db)) return { backup: null };
  const identities = oldIdentities(db, opts.privateDefaults);
  const live = hasColumn(db, 'projects', 'removed_at') ? 'removed_at IS NULL' : '1 = 1';
  const missing = OLD_NAMES.flatMap((name) => {
    const users = identities[name].login ? [] : (db.prepare(`SELECT name FROM projects WHERE account = ? AND ${live} ORDER BY name COLLATE NOCASE`).all(name) as { name: string }[]);
    return users.length > 0 ? [{ name, users: users.map((u) => u.name).join(', ') }] : [];
  });
  if (missing.length > 0) {
    const state = opts.privateDefaults ? 'does not name them' : existsSync(opts.defaultsPath) ? 'exists, but ACC could not read it' : 'does not exist';
    const example = JSON.stringify({ accounts: missing.map(({ name }) => ({ kind: 'github', label: LABELS[name], login: '<GitHub login>', commitName: '<name>', commitEmail: '<email>' })) });
    throw new Error(
      [
        `ACC did not start and changed nothing. It turns the old names "personal" and "work" into accounts now, and it can't find the GitHub login of ${missing.map((m) => `"${m.name}", which these projects use: ${m.users}`).join('; and of ')}.`,
        `ACC found no login in its saved settings, and the private defaults file ${opts.defaultsPath} ${state}.`,
        `To fix it, make sure that this file exists, that ACC can read it, and that its "accounts" list has these entries with the real values, then start ACC again: ${example}`,
      ].join(' '),
    );
  }
  return { backup: backUp(db, opts) };
}

/** Copies the database and both token files into a dated folder in the data folder. It throws when anything fails. */
function backUp(db: Db, opts: ConvertOptions): string {
  const root = path.join(opts.dataDir, 'backups');
  const prefix = 'before-accounts-';
  const stamp = (opts.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const partial = path.join(root, `.${prefix}${stamp}.partial`);
  let dir = path.join(root, `${prefix}${stamp}`);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (let n = 2; existsSync(dir); n++) dir = path.join(root, `${prefix}${stamp}-${n}`);
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { mode: 0o700 });
    db.prepare('VACUUM INTO ?').run(path.join(partial, 'acc.db'));
    for (const file of [ASANA_TOKEN_FILE, BITBUCKET_FILE]) {
      const from = path.join(opts.dataDir, file);
      if (existsSync(from)) copyFileSync(from, path.join(partial, file));
    }
    const files = readdirSync(partial);
    for (const file of files) chmodSync(path.join(partial, file), 0o600);
    // A start that fails again and again must not fill the disk with equal copies.
    const last = readdirSync(root).filter((d) => d.startsWith(prefix)).sort().at(-1);
    const same = (file: string) => existsSync(path.join(root, last!, file)) && readFileSync(path.join(root, last!, file)).equals(readFileSync(path.join(partial, file)));
    if (last && readdirSync(path.join(root, last)).length === files.length && files.every(same)) {
      rmSync(partial, { recursive: true, force: true });
      return path.join(root, last);
    }
    renameSync(partial, dir);
  } catch (err) {
    try {
      rmSync(partial, { recursive: true, force: true });
    } catch {
      // The folder itself is the problem, and the message below names it.
    }
    throw new Error(`ACC did not start and changed nothing, because it could not back up its database and token files to ${root}. Fix that folder, then start ACC again. ${(err as Error).message}`);
  }
  opts.log?.('backed up the database and the token files before the conversion to accounts', { folder: dir });
  return dir;
}

/** Turns an old test result into a check result. */
function oldCheck(v: unknown): AccountCheckResult | null {
  return isObject(v) && typeof v.ok === 'boolean' && text(v.at) ? { ok: v.ok, at: text(v.at), message: text(v.message) } : null;
}

/** Everything in an old token entry except the token. */
function notSecret(entry: Record<string, unknown>): Record<string, unknown> {
  const { token: _token, ...fields } = entry;
  return fields;
}

/**
 * Moves one token file to version 2 and returns what each old entry became.
 * A file that an earlier run already moved gives the same answer again.
 */
function moveTokenFile(file: string, entriesOf: (data: Record<string, unknown>) => Record<string, unknown>, now: string): Record<string, MigrationNote> {
  const data = readJsonFile(file);
  if (!data) return {};
  if (data.version === 2) return isObject(data.migration) ? (data.migration as Record<string, MigrationNote>) : {};
  const next: TokenFileData & { migration: Record<string, MigrationNote> } = { version: 2, accounts: {}, migration: {} };
  for (const [name, entry] of Object.entries(entriesOf(data))) {
    if (!isObject(entry) || !text(entry.token)) continue;
    const id = newAccountId();
    next.accounts[id] = { token: text(entry.token), savedAt: text(entry.savedAt) || now };
    next.migration[name] = { id, fields: notSecret(entry) };
  }
  writeTokenFile(file, next);
  return next.migration;
}

/** Drops the migration notes once the database holds the accounts. */
function dropNotes(file: string): void {
  const data = readJsonFile(file);
  if (data?.version !== 2 || data.migration === undefined) return;
  writeTokenFile(file, { version: 2, accounts: data.accounts as TokenFileData['accounts'] });
}

interface OldProject {
  id: number;
  name: string;
  account: string;
  git_remote: string | null;
  removed_at: string | null;
}

/**
 * Runs the conversion when this database still has projects.account. A
 * database that was born with the accounts table only loses the column, so a
 * private defaults file never creates an account on a fresh instance.
 */
export function convertAccounts(db: Db, opts: ConvertOptions): { converted: boolean } {
  if (!hasOldColumn(db)) return { converted: false };
  if (!needsConversion(db)) {
    db.exec('ALTER TABLE projects DROP COLUMN account');
    return { converted: false };
  }
  const now = (opts.now?.() ?? new Date()).toISOString();
  const asanaFile = path.join(opts.dataDir, ASANA_TOKEN_FILE);
  const bitbucketFile = path.join(opts.dataDir, BITBUCKET_FILE);
  const asanaNotes = moveTokenFile(asanaFile, (d) => (isObject(d.accounts) ? Object.fromEntries(OLD_NAMES.map((n) => [n, (d.accounts as Record<string, unknown>)[n]])) : {}), now);
  const bitbucketNotes = moveTokenFile(bitbucketFile, (d) => ({ work: d }), now);

  const accounts = new AccountsStore(db);
  const run = db.transaction(() => {
    const saved = (key: string): unknown => savedSetting(db, key);
    const file = opts.privateDefaults;
    const identities = oldIdentities(db, file);
    const insert = (a: NewAccount) => accounts.insert(a, now);
    const projects = db.prepare('SELECT id, name, account, git_remote, removed_at FROM projects').all() as OldProject[];

    // 1. GitHub. One login never becomes two accounts, so both names then share it.
    const github: Partial<Record<OldName, VcAccount>> = {};
    for (const name of OLD_NAMES) {
      const { login, commitName, commitEmail } = identities[name];
      if (!login) continue;
      if (name === 'work' && github.personal?.identifier.toLowerCase() === login.toLowerCase()) {
        github.work = github.personal;
        continue;
      }
      github[name] = insert({
        id: newAccountId(),
        kind: 'github',
        label: LABELS[name],
        identifier: login,
        commitName,
        commitEmail,
        settings: null,
        loginStore: LEGACY_VOLUMES[name],
        // ACC never recorded whether Dave filled the volume. The next check tells.
        loginFilled: true,
      }) as VcAccount;
    }

    // 2. Bitbucket, with the work commit identity.
    let bitbucket: VcAccount | null = null;
    const bb = bitbucketNotes.work;
    if (bb) {
      const email = text(bb.fields.email);
      bitbucket = insert({
        id: bb.id,
        kind: 'bitbucket',
        label: 'Work',
        // The API returns the username at the next check. The email stands in until then.
        identifier: email || 'unknown',
        commitName: identities.work.commitName,
        commitEmail: identities.work.commitEmail,
        settings: { email, workspace: text(bb.fields.workspace), projectKey: text(bb.fields.projectKey) || null },
        loginStore: LEGACY_VOLUMES.bitbucket,
        loginFilled: true,
        lastCheck: oldCheck(bb.fields.lastTest),
      }) as VcAccount;
    }

    // 3. The NAS. It had no commit identity of its own, so it takes the one that
    // most of its projects used.
    let nas: VcAccount | null = null;
    const fileNas = file?.nas ?? (Array.isArray(file?.accounts) ? file.accounts.find((a) => a.kind === 'nas')?.fields : undefined);
    const nasValue = (field: 'host' | 'user' | 'port' | 'basePath') => saved(`nas.${field}`) ?? fileNas?.[field];
    const host = text(nasValue('host'));
    const user = text(nasValue('user'));
    if (host && user && host !== 'your-nas-host' && user !== 'your-nas-user') {
      let settings = null;
      try {
        settings = validateNasSettings({ host, user, port: Number(nasValue('port') ?? 22), basePath: text(nasValue('basePath')) || '/volume1/git-workspace' });
      } catch {
        opts.log?.('the saved NAS settings are not valid, so ACC made no NAS account from them');
      }
      if (settings) {
        const count = (name: OldName) =>
          projects.filter((p) => p.removed_at === null && p.account === name && remoteKind(p.git_remote, [settings.host]).kind === 'nas').length;
        const ranked = count('work') > count('personal') ? identities.work : identities.personal;
        const identity = ranked.commitEmail ? ranked : identities.personal.commitEmail ? identities.personal : identities.work;
        nas = insert({
          id: newAccountId(),
          kind: 'nas',
          label: null,
          identifier: `${settings.user}@${settings.host}:${settings.port}`,
          commitName: identity.commitName,
          commitEmail: identity.commitEmail,
          settings,
          loginStore: LEGACY_NAS_STORE,
        }) as VcAccount;
      }
    }

    // 4. Asana.
    for (const name of OLD_NAMES) {
      const note = asanaNotes[name];
      if (!note) continue;
      const workspaceGid = text(note.fields.workspaceGid) || null;
      insert({
        id: note.id,
        kind: 'asana',
        label: LABELS[name],
        identifier: workspaceGid ?? '',
        commitName: null,
        commitEmail: null,
        settings: { workspaceGid, workspaceName: workspaceGid ? text(note.fields.workspaceName) || null : null },
        loginStore: null,
        lastCheck: oldCheck(note.fields.lastTest),
      });
    }

    // 5. Projects. The remote decides the kind, so the account always fits it.
    const nasHosts = accounts.nasHosts();
    const setProject = db.prepare('UPDATE projects SET vc_account_id = ?, asana_account_id = ? WHERE id = ?');
    let dropped = 0;
    for (const p of projects) {
      const name = OLD_NAMES.find((n) => n === p.account);
      if (!name) continue;
      const need = remoteKind(p.git_remote, nasHosts);
      // The Bitbucket token was always the work one, so a personal project never gets it.
      const byKind: Record<VcKind, VcAccount | null> = { github: github[name] ?? null, bitbucket: name === 'work' ? bitbucket : null, nas };
      if (need.kind === 'bitbucket' && name === 'personal') {
        opts.log?.(`the personal project "${p.name}" is on Bitbucket, and ACC has only a work Bitbucket account, so the project now has no version control account`, { projectId: p.id });
      }
      const wanted = byKind[need.kind ?? 'github'];
      const vc = wanted && !accountMismatch(wanted, p.git_remote, nasHosts) ? wanted : null;
      if (!vc) dropped++;
      setProject.run(vc?.id ?? null, asanaNotes[name]?.id ?? null, p.id);
    }

    // 6. The owner map. A Bitbucket owner now needs a Bitbucket account.
    const savedMap = saved('accounts.ownerMap');
    const oldMap: Record<string, unknown> = isObject(savedMap) ? savedMap : (file?.ownerMap ?? {});
    const bitbucketOwners = new Set(projects.filter((p) => remoteKind(p.git_remote, nasHosts).kind === 'bitbucket').map((p) => remoteOwner(p.git_remote)));
    const map: Record<string, string> = {};
    for (const [owner, value] of Object.entries(oldMap)) {
      const name = OLD_NAMES.find((n) => n === text(value).toLowerCase());
      if (!name) continue;
      const own = github[name] ?? null;
      const teams = name === 'work' ? bitbucket : null;
      const target = bitbucketOwners.has(owner.toLowerCase()) ? teams : (own ?? teams);
      if (target) map[owner.toLowerCase()] = target.id;
    }
    for (const key of OLD_KEYS) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    const save = db.prepare('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)');
    if (Object.keys(map).length > 0) save.run('accounts.ownerMap', JSON.stringify(map), now);

    // 7. An instance in use never sees the setup screen.
    const made = accounts.list().length;
    const inUse = projects.some((p) => p.removed_at === null);
    if (made > 0 && inUse) save.run('setup.complete', 'true', now);

    db.exec('ALTER TABLE projects DROP COLUMN account');
    return { made, dropped };
  });
  const { made, dropped } = run();
  for (const file of [asanaFile, bitbucketFile]) dropNotes(file);
  opts.log?.('converted the personal and work settings to accounts', { accounts: made, projectsWithoutAccount: dropped });
  return { converted: true };
}
