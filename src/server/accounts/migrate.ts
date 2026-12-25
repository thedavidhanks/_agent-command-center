// Converts the "personal" and "work" data of an existing instance to
// accounts (Phase 8 spec section 5.6). Migration 013 added the empty table and
// columns, and this code fills them.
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

function hasOldColumn(db: Db): boolean {
  return (db.pragma('table_info(projects)') as { name: string }[]).some((c) => c.name === 'account');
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
  if ((db.pragma('user_version', { simple: true }) as number) >= FRESH_ACCOUNTS_VERSION) {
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
    const saved = (key: string): unknown => {
      const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
      if (!row) return undefined;
      try {
        return JSON.parse(row.value_json);
      } catch {
        return undefined;
      }
    };
    const file = opts.privateDefaults;
    const fileIdentities = file?.accounts && !Array.isArray(file.accounts) ? file.accounts : {};
    const savedIdentities = saved('accounts.identities');
    const identityOf = (name: OldName) => {
      const s = isObject(savedIdentities) && isObject(savedIdentities[name]) ? (savedIdentities[name] as Record<string, unknown>) : fileIdentities[name];
      const commitName = text(s?.name);
      const commitEmail = text(s?.email);
      return {
        login: text(s?.login),
        commitName: commitName && commitName !== 'Your Name' ? commitName : null,
        commitEmail: commitEmail && !['you@example.com', 'you@work.example'].includes(commitEmail) ? commitEmail : null,
      };
    };
    const identities = { personal: identityOf('personal'), work: identityOf('work') };
    const insert = (a: NewAccount) => accounts.insert(a, now);
    const projects = db.prepare('SELECT id, account, git_remote, removed_at FROM projects').all() as OldProject[];

    // 1. GitHub. One login never becomes two accounts, so both names then share it.
    const github: Partial<Record<OldName, VcAccount>> = {};
    for (const name of OLD_NAMES) {
      const { login, commitName, commitEmail } = identities[name];
      if (!GITHUB_LOGIN.test(login) || isPlaceholderLogin(login)) continue;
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
    const nasValue = (field: 'host' | 'user' | 'port' | 'basePath') => saved(`nas.${field}`) ?? file?.nas?.[field];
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
      const byKind: Record<VcKind, VcAccount | null> = { github: github[name] ?? null, bitbucket, nas };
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
      const target = bitbucketOwners.has(owner.toLowerCase()) ? bitbucket : (own ?? (name === 'work' ? bitbucket : null));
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
