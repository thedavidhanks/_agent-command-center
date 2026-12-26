// The conversion of a Phase 7 instance to accounts (Phase 8 spec section 5.6).
// Each test builds a real Phase 7 database from migrations 001 to 012, fills it
// with invented data, and then starts ACC on it.
import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AsanaAccountSettings, BitbucketAccountSettings } from '../src/shared/account-model.js';
import { convertAccounts, prepareConversion } from '../src/server/accounts/migrate.js';
import { AccountsStore, type StoredAccount } from '../src/server/accounts/store.js';
import { ASANA_TOKEN_FILE, BITBUCKET_FILE } from '../src/server/accounts/token-file.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { migrate, MIGRATIONS_DIR, openDatabase, type Db } from '../src/server/db/index.js';
import { parsePrivateDefaults, type PrivateDefaultsFile } from '../src/server/settings.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const ASANA_WORK = 'test-asana-token-work-not-real-111';
const ASANA_HOME = 'test-asana-token-home-not-real-222';
const BB_TOKEN = 'ATATT3xFakeMigrationToken0123456789';
const SECRETS = [ASANA_WORK, ASANA_HOME, BB_TOKEN];
const AT = '2026-12-20T10:00:00.000Z';

const IDENTITIES = {
  personal: { login: 'octo-home', name: 'Jane Example', email: 'jane@home.invalid' },
  work: { login: 'octo-office', name: 'Jane W Example', email: 'jane@work.invalid' },
};
const PLACEHOLDERS = {
  personal: { login: 'your-personal-login', name: 'Your Name', email: 'you@example.com' },
  work: { login: 'your-work-login', name: 'Your Name', email: 'you@work.example' },
};
const NAS_ROWS = { 'nas.host': 'nas.example.invalid', 'nas.user': 'jane', 'nas.port': 2222, 'nas.basePath': '/volume1/git' };

type OldAccount = 'personal' | 'work' | 'none';
interface OldProject {
  name: string;
  account: OldAccount;
  remote?: string | null;
  removed?: boolean;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Builds a Phase 7 data folder: the database at migration 012 and the version 1 token files. */
function phase7(opts: { projects?: OldProject[]; settings?: Record<string, unknown>; asana?: boolean; bitbucket?: boolean } = {}): Fixture {
  const f = makeFixture();
  cleanups.push(() => f.cleanup());
  const old = path.join(f.root, 'old-migrations');
  mkdirSync(old);
  for (const file of readdirSync(MIGRATIONS_DIR)) if (Number(file.slice(0, 3)) <= 12) copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(old, file));
  mkdirSync(path.dirname(f.config.dbPath), { recursive: true });
  const db = new Database(f.config.dbPath);
  db.pragma('foreign_keys = ON');
  expect(migrate(db, old).at(-1)).toBe(12);
  const insert = db.prepare(
    `INSERT INTO projects (slug, name, rel_path, kind, container_path, git_remote, account, description, removed_at, discovered_at, last_seen_at, created_at, updated_at)
     VALUES (@name, @name, @name, 'repo', @path, @remote, @account, 'Kept text.', @removed, @at, @at, @at, @at)`,
  );
  for (const p of opts.projects ?? []) {
    insert.run({ name: p.name, path: path.join(f.workspace, p.name), remote: p.remote ?? null, account: p.account, removed: p.removed ? AT : null, at: AT });
  }
  const setting = db.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)');
  for (const [k, v] of Object.entries(opts.settings ?? {})) setting.run(k, JSON.stringify(v), AT);
  db.close();
  if (opts.asana) {
    writeFileSync(
      path.join(f.dataDir, ASANA_TOKEN_FILE),
      JSON.stringify({
        version: 1,
        accounts: {
          work: { token: ASANA_WORK, workspaceGid: '1001', workspaceName: 'Example Co', savedAt: AT, lastTest: { ok: true, at: AT, message: 'It worked.' } },
          personal: { token: ASANA_HOME, workspaceGid: null, workspaceName: null, savedAt: AT, lastTest: null },
        },
      }),
      { mode: 0o600 },
    );
  }
  if (opts.bitbucket) {
    writeFileSync(
      path.join(f.dataDir, BITBUCKET_FILE),
      JSON.stringify({ token: BB_TOKEN, email: 'jane@work.invalid', workspace: 'team-ws', projectKey: 'OPS', savedAt: AT, lastTest: null }),
      { mode: 0o600 },
    );
  }
  return f;
}

/** Starts ACC on the data folder, as the upgraded daily instance does. */
function start(f: Fixture, privateDefaults: PrivateDefaultsFile | null = null): AppContext {
  const ctx = createContext(f.config, { describer: new FakeDescriber(), privateDefaults });
  let open = true;
  const close = ctx.close.bind(ctx);
  ctx.close = async () => {
    if (open) await close();
    open = false;
  };
  cleanups.push(() => ctx.close());
  return ctx;
}

const accountsOf = (db: Db): StoredAccount[] => new AccountsStore(db).list();
const byKind = (db: Db, kind: string, label?: string | null) => accountsOf(db).find((a) => a.kind === kind && (label === undefined || a.label === label));
const project = (ctx: AppContext, name: string) => ctx.store.getByRelPath(name)!;
const readJson = (f: Fixture, file: string) => JSON.parse(readFileSync(path.join(f.dataDir, file), 'utf8')) as { version: number; accounts: Record<string, { token: string }>; migration?: unknown };
const hasOldColumn = (db: Db) => (db.pragma('table_info(projects)') as { name: string }[]).some((c) => c.name === 'account');

/** The daily instance of the spec: every kind, and a project of every sort. */
const FULL = {
  asana: true,
  bitbucket: true,
  settings: {
    'accounts.identities': IDENTITIES,
    'accounts.ownerMap': { 'Octo-Home': 'personal', 'octo-office': 'work', 'team-ws': 'work' },
    ...NAS_ROWS,
    'models.haiku': 'claude-kept',
  },
  projects: [
    { name: 'home-gh', account: 'personal', remote: 'https://github.com/octo-home/a.git' },
    { name: 'work-gh', account: 'work', remote: 'git@github.com:octo-office/b.git' },
    { name: 'work-bb', account: 'work', remote: 'https://bitbucket.org/team-ws/c.git' },
    { name: 'home-nas', account: 'personal', remote: 'ssh://jane@nas.example.invalid:2222/volume1/git/d.git' },
    { name: 'work-nas', account: 'work', remote: 'ssh://jane@nas.example.invalid:2222/volume1/git/e.git' },
    { name: 'work-nas-2', account: 'work', remote: 'ssh://jane@nas.example.invalid:2222/volume1/git/f.git' },
    { name: 'work-local', account: 'work' },
    { name: 'elsewhere', account: 'work', remote: 'https://git.other.invalid/x/y.git' },
    { name: 'plain', account: 'none', remote: 'https://github.com/someone/z.git' },
    { name: 'gone', account: 'personal', remote: 'https://github.com/octo-home/g.git', removed: true },
  ] as OldProject[],
};

describe('converting a Phase 7 instance', () => {
  it('makes one account per login and keeps the volume names and the NAS key folder', () => {
    const f = phase7(FULL);
    const { db } = start(f);
    expect(accountsOf(db)).toHaveLength(6);
    expect(byKind(db, 'github', 'Personal')).toMatchObject({ identifier: 'octo-home', commitName: 'Jane Example', commitEmail: 'jane@home.invalid', loginStore: 'gh-config-personal' });
    expect(byKind(db, 'github', 'Work')).toMatchObject({ identifier: 'octo-office', commitEmail: 'jane@work.invalid', loginStore: 'gh-config-work' });
    expect(byKind(db, 'bitbucket')).toMatchObject({
      label: 'Work',
      loginStore: 'bitbucket-config',
      commitEmail: 'jane@work.invalid',
      settings: { email: 'jane@work.invalid', workspace: 'team-ws', projectKey: 'OPS' } satisfies BitbucketAccountSettings,
    });
    expect(byKind(db, 'nas')).toMatchObject({
      label: null,
      identifier: 'jane@nas.example.invalid:2222',
      loginStore: '.',
      // Most NAS projects were work projects.
      commitEmail: 'jane@work.invalid',
      settings: { host: 'nas.example.invalid', user: 'jane', port: 2222, basePath: '/volume1/git' },
    });
    expect(byKind(db, 'asana', 'Work')).toMatchObject({
      identifier: '1001',
      settings: { workspaceGid: '1001', workspaceName: 'Example Co' } satisfies AsanaAccountSettings,
      lastCheck: { ok: true, at: AT, message: 'It worked.' },
    });
    expect(byKind(db, 'asana', 'Personal')).toMatchObject({ settings: { workspaceGid: null }, lastCheck: null });
    // Each ID is new, and no ID is an old name.
    for (const a of accountsOf(db)) expect(a.id).toMatch(/^[a-z0-9]{8}$/);
  });

  it("gives each project the account that fits its remote, and the old name's Asana account", () => {
    const f = phase7(FULL);
    const ctx = start(f);
    const { db } = ctx;
    const id = (kind: string, label?: string | null) => byKind(db, kind, label)!.id;
    const want: Record<string, [string | null, string | null]> = {
      'home-gh': [id('github', 'Personal'), id('asana', 'Personal')],
      'work-gh': [id('github', 'Work'), id('asana', 'Work')],
      'work-bb': [id('bitbucket'), id('asana', 'Work')],
      'home-nas': [id('nas'), id('asana', 'Personal')],
      'work-nas': [id('nas'), id('asana', 'Work')],
      'work-local': [id('github', 'Work'), id('asana', 'Work')],
      // ACC does not know that host, so the project keeps its old GitHub account.
      elsewhere: [id('github', 'Work'), id('asana', 'Work')],
      plain: [null, null],
    };
    for (const [name, [vc, asana]] of Object.entries(want)) {
      expect(project(ctx, name), name).toMatchObject({ vcAccountId: vc, asanaAccountId: asana, description: 'Kept text.' });
      // The kind always matches the remote (Phase 8 spec section 5.4, item 2).
      expect(ctx.accounts.mismatch(ctx.accounts.vcFrom(vc), project(ctx, name).gitRemote), name).toBeNull();
    }
    const gone = db.prepare("SELECT vc_account_id AS vc FROM projects WHERE name = 'gone'").get() as { vc: string };
    expect(gone.vc).toBe(id('github', 'Personal'));
    expect(hasOldColumn(db)).toBe(false);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('moves the owner map, drops the old settings, and marks setup as complete', () => {
    const f = phase7(FULL);
    const ctx = start(f);
    const { db } = ctx;
    expect(ctx.accounts.ownerMap()).toEqual({
      'octo-home': byKind(db, 'github', 'Personal')!.id,
      'octo-office': byKind(db, 'github', 'Work')!.id,
      // A project of this owner is on Bitbucket, so the owner needs the Bitbucket account.
      'team-ws': byKind(db, 'bitbucket')!.id,
    });
    const keys = (db.prepare('SELECT key FROM settings ORDER BY key').all() as { key: string }[]).map((r) => r.key);
    expect(keys).toEqual(['accounts.ownerMap', 'models.haiku', 'setup.complete']);
    expect(ctx.settings.get('setup.complete')).toBe(true);
    expect(ctx.settings.get('models.haiku')).toBe('claude-kept');
  });

  it('moves both token files to version 2 with mode 600, and puts no token in SQLite or in a response', async () => {
    const f = phase7(FULL);
    const ctx = start(f);
    const asana = readJson(f, ASANA_TOKEN_FILE);
    expect(asana).toEqual({
      version: 2,
      accounts: {
        [byKind(ctx.db, 'asana', 'Work')!.id]: { token: ASANA_WORK, savedAt: AT },
        [byKind(ctx.db, 'asana', 'Personal')!.id]: { token: ASANA_HOME, savedAt: AT },
      },
    });
    expect(readJson(f, BITBUCKET_FILE)).toEqual({ version: 2, accounts: { [byKind(ctx.db, 'bitbucket')!.id]: { token: BB_TOKEN, savedAt: AT } } });
    for (const file of [ASANA_TOKEN_FILE, BITBUCKET_FILE]) expect(statSync(path.join(f.dataDir, file)).mode & 0o777).toBe(0o600);
    expect(readdirSync(f.dataDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    const list = JSON.stringify(ctx.accounts.list());
    expect(ctx.accounts.list().filter((a) => a.kind !== 'nas' && !a.secretConfigured)).toEqual([]);
    await ctx.close();
    const bytes = readdirSync(path.dirname(f.config.dbPath))
      .filter((n) => n.startsWith(path.basename(f.config.dbPath)))
      .map((n) => readFileSync(path.join(path.dirname(f.config.dbPath), n)).toString('latin1'))
      .join('');
    expect(bytes.length).toBeGreaterThan(0);
    for (const secret of SECRETS) {
      expect(bytes.includes(secret)).toBe(false);
      expect(list.includes(secret)).toBe(false);
    }
  });

  it('changes nothing at the second start', async () => {
    const f = phase7(FULL);
    const first = start(f);
    const accounts = accountsOf(first.db);
    const projects = first.db.prepare('SELECT * FROM projects').all();
    // Dave can turn a later choice around, and a restart keeps it.
    first.settings.set('setup.complete', false);
    await first.close();
    const second = start(f, parsePrivateDefaults({ accounts: IDENTITIES }));
    expect(accountsOf(second.db)).toEqual(accounts);
    expect(second.db.prepare('SELECT * FROM projects').all()).toEqual(projects);
    expect(second.settings.get('setup.complete')).toBe(false);
  });
});

describe('a crash during the conversion', () => {
  const run = (f: Fixture, db: Db) => convertAccounts(db, { dataDir: f.dataDir, privateDefaults: null });

  it('rolls the database back, keeps every token, and finishes with the same IDs at the next start', () => {
    const f = phase7(FULL);
    const db = openDatabase(f.config.dbPath);
    // The last write of the transaction fails, after the token files moved.
    db.exec("CREATE TRIGGER crash BEFORE INSERT ON settings WHEN NEW.key = 'setup.complete' BEGIN SELECT RAISE(ABORT, 'crash'); END");
    expect(() => run(f, db)).toThrow(/crash/);
    expect(accountsOf(db)).toEqual([]);
    expect(hasOldColumn(db)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'accounts.identities'").get()).toEqual({ n: 1 });
    const moved = readJson(f, ASANA_TOKEN_FILE);
    expect(moved.version).toBe(2);
    expect(Object.values(moved.accounts).map((a) => a.token).sort()).toEqual([ASANA_HOME, ASANA_WORK].sort());
    // The note for the next run never repeats a token.
    expect(moved.migration).toBeDefined();
    for (const s of SECRETS) expect(JSON.stringify(moved.migration)).not.toContain(s);

    db.exec('DROP TRIGGER crash');
    db.close();
    const ctx = start(f);
    const asanaIds = accountsOf(ctx.db).filter((a) => a.kind === 'asana').map((a) => a.id);
    expect(asanaIds.sort()).toEqual(Object.keys(moved.accounts).sort());
    expect(readJson(f, ASANA_TOKEN_FILE)).toEqual({ version: 2, accounts: moved.accounts });
    expect(byKind(ctx.db, 'asana', 'Work')).toMatchObject({ settings: { workspaceGid: '1001', workspaceName: 'Example Co' } });
    expect(byKind(ctx.db, 'bitbucket')).toMatchObject({ settings: { workspace: 'team-ws' } });
    expect(ctx.settings.get('setup.complete')).toBe(true);
  });

  it('finishes when only the first token file moved', () => {
    const f = phase7(FULL);
    const db = openDatabase(f.config.dbPath);
    db.exec("CREATE TRIGGER crash BEFORE INSERT ON accounts BEGIN SELECT RAISE(ABORT, 'crash'); END");
    const bitbucketV1 = readFileSync(path.join(f.dataDir, BITBUCKET_FILE));
    expect(() => run(f, db)).toThrow(/crash/);
    writeFileSync(path.join(f.dataDir, BITBUCKET_FILE), bitbucketV1);
    db.exec('DROP TRIGGER crash');
    expect(run(f, db)).toEqual({ converted: true });
    expect(accountsOf(db)).toHaveLength(6);
    expect(Object.keys(readJson(f, BITBUCKET_FILE).accounts)).toEqual([byKind(db, 'bitbucket')!.id]);
    expect(run(f, db)).toEqual({ converted: false });
    db.close();
  });

  it('drops the notes of a run that stopped after the database part', () => {
    const f = phase7(FULL);
    const db = openDatabase(f.config.dbPath);
    run(f, db);
    db.close();
    const file = path.join(f.dataDir, ASANA_TOKEN_FILE);
    const data = readJson(f, ASANA_TOKEN_FILE);
    writeFileSync(file, JSON.stringify({ ...data, migration: { work: { id: 'x', fields: {} } } }));
    const ctx = start(f);
    const id = byKind(ctx.db, 'asana', 'Work')!.id;
    expect(ctx.asana.tokens.get(id)).toBe(ASANA_WORK);
    ctx.asana.tokens.set(id, `${ASANA_WORK}-next`);
    expect(readJson(f, ASANA_TOKEN_FILE).migration).toBeUndefined();
  });
});

describe('values that never become accounts', () => {
  it('turns no placeholder into an account', () => {
    const f = phase7({
      settings: { 'accounts.identities': PLACEHOLDERS, 'nas.host': 'your-nas-host', 'nas.user': 'your-nas-user', 'accounts.ownerMap': { x: 'personal' } },
      projects: [{ name: 'a', account: 'none', remote: 'https://github.com/x/a.git' }],
    });
    const ctx = start(f);
    expect(accountsOf(ctx.db)).toEqual([]);
    expect(project(ctx, 'a')).toMatchObject({ vcAccountId: null, asanaAccountId: null });
    expect(ctx.accounts.ownerMap()).toEqual({});
    // A project without any account keeps the setup screen.
    expect(ctx.settings.get('setup.complete')).toBe(false);
  });

  it('makes one account from two names with the same login', () => {
    const f = phase7({
      settings: { 'accounts.identities': { personal: IDENTITIES.personal, work: { ...IDENTITIES.work, login: 'Octo-Home' } } },
      projects: [
        { name: 'a', account: 'personal' },
        { name: 'b', account: 'work' },
      ],
    });
    const ctx = start(f);
    expect(accountsOf(ctx.db)).toHaveLength(1);
    expect(project(ctx, 'b').vcAccountId).toBe(project(ctx, 'a').vcAccountId);
  });

  it('drops only the identity that is a placeholder', () => {
    const f = phase7({
      settings: { 'accounts.identities': { ...IDENTITIES, work: PLACEHOLDERS.work } },
      projects: [
        { name: 'a', account: 'personal' },
        { name: 'b', account: 'work', removed: true },
      ],
    });
    const ctx = start(f);
    expect(accountsOf(ctx.db).map((a) => a.label)).toEqual(['Personal']);
    expect(project(ctx, 'a').vcAccountId).not.toBeNull();
    expect(ctx.settings.get('setup.complete')).toBe(true);
  });

  it('leaves setup open for an instance with accounts and no project', () => {
    const f = phase7({ settings: { 'accounts.identities': IDENTITIES }, projects: [{ name: 'gone', account: 'personal', removed: true }] });
    const ctx = start(f);
    expect(accountsOf(ctx.db)).toHaveLength(2);
    expect(ctx.settings.get('setup.complete')).toBe(false);
  });

  it('survives an empty Phase 7 database, a damaged token file, and a damaged setting', () => {
    const f = phase7({ settings: { 'accounts.identities': 'nonsense', 'nas.host': 'nas; rm -rf /', 'nas.user': 'jane' } });
    writeFileSync(path.join(f.dataDir, ASANA_TOKEN_FILE), '{ damaged');
    const ctx = start(f);
    expect(accountsOf(ctx.db)).toEqual([]);
    // ACC leaves the damaged file for Dave.
    expect(readFileSync(path.join(f.dataDir, ASANA_TOKEN_FILE), 'utf8')).toBe('{ damaged');
  });
});

describe('the private defaults file', () => {
  const file = parsePrivateDefaults({
    accounts: IDENTITIES,
    ownerMap: { 'octo-home': 'personal' },
    nas: { host: 'nas.example.invalid', user: 'jane', port: 22, basePath: '/volume1/git' },
  });

  it('fills in values that a Phase 7 instance never saved', () => {
    const f = phase7({ projects: [{ name: 'a', account: 'personal', remote: 'https://github.com/octo-home/a.git' }] });
    const ctx = start(f, file);
    expect(accountsOf(ctx.db).map((a) => [a.kind, a.identifier])).toEqual([
      ['github', 'octo-home'],
      ['github', 'octo-office'],
      ['nas', 'jane@nas.example.invalid:22'],
    ]);
    expect(project(ctx, 'a').vcAccountId).toBe(byKind(ctx.db, 'github', 'Personal')!.id);
    expect(ctx.accounts.ownerMap()).toEqual({ 'octo-home': byKind(ctx.db, 'github', 'Personal')!.id });
    expect(ctx.accounts.prefills()).toEqual([]);
  });

  it('makes no account on a fresh database, at the first start or a later one', async () => {
    const f = makeFixture();
    cleanups.push(() => f.cleanup());
    for (let i = 0; i < 2; i++) {
      const ctx = start(f, file);
      expect(accountsOf(ctx.db)).toEqual([]);
      expect(hasOldColumn(ctx.db)).toBe(false);
      expect(ctx.settings.get('setup.complete')).toBe(false);
      expect(ctx.accounts.prefills().map((p) => [p.kind, p.label])).toEqual([
        ['github', 'Personal'],
        ['github', 'Work'],
        ['nas', null],
      ]);
      await ctx.close();
    }
  });

  it('knows a fresh database even when its first start stopped before the conversion', () => {
    const f = makeFixture();
    cleanups.push(() => f.cleanup());
    openDatabase(f.config.dbPath).close();
    const ctx = start(f, file);
    expect(accountsOf(ctx.db)).toEqual([]);
    expect(hasOldColumn(ctx.db)).toBe(false);
  });
});

describe('before the conversion', () => {
  const PROJECTS: OldProject[] = [
    { name: 'garden', account: 'personal' },
    { name: 'office', account: 'work' },
    { name: 'gone', account: 'work', removed: true },
  ];
  /** Everything in the data folder that the conversion could change. */
  const snapshot = (f: Fixture) => {
    const db = new Database(f.config.dbPath, { readonly: true });
    const dump = ['projects', 'settings', 'schema_migrations'].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
    db.close();
    return JSON.stringify([dump, ...[ASANA_TOKEN_FILE, BITBUCKET_FILE].map((n) => readFileSync(path.join(f.dataDir, n), 'utf8'))]);
  };
  const backups = (f: Fixture) => (existsSync(path.join(f.dataDir, 'backups')) ? readdirSync(path.join(f.dataDir, 'backups')) : []);

  it.each([
    ['is missing', null, /does not exist/],
    ['is not valid JSON', '{ broken', /could not read it/],
  ])('refuses to start and changes nothing when the private defaults file %s', (_name, content, why) => {
    const f = phase7({ projects: PROJECTS, asana: true, bitbucket: true });
    const file = path.join(f.dataDir, 'private-defaults.json');
    if (content !== null) writeFileSync(file, content);
    const before = snapshot(f);
    const error = (() => {
      try {
        start(f);
      } catch (err) {
        return (err as Error).message;
      }
      return '';
    })();
    expect(error).toMatch(/did not start and changed nothing/);
    expect(error).toContain(file);
    expect(error).toMatch(why);
    expect(error).toMatch(/"personal", which these projects use: garden/);
    expect(error).toMatch(/"work", which these projects use: office\b/);
    expect(error).not.toContain('gone');
    expect(snapshot(f)).toBe(before);
    expect(backups(f)).toEqual([]);

    // The fix that the message describes works.
    const ctx = start(f, parsePrivateDefaults({ accounts: IDENTITIES }));
    expect(project(ctx, 'office').vcAccountId).toBe(byKind(ctx.db, 'github', 'Work')!.id);
  });

  it('refuses when only one of the two logins is known', () => {
    const f = phase7({ projects: PROJECTS, settings: { 'accounts.identities': { ...IDENTITIES, work: PLACEHOLDERS.work } } });
    expect(() => start(f)).toThrow(/login of "work", which these projects use: office\./);
  });

  it('starts without any login when every project has the account "none" or is removed', () => {
    const f = phase7({ projects: [{ name: 'a', account: 'none' }, { name: 'gone', account: 'work', removed: true }] });
    const ctx = start(f);
    expect(accountsOf(ctx.db)).toEqual([]);
    expect(hasOldColumn(ctx.db)).toBe(false);
  });

  it('reads the logins and the NAS from the new list of accounts', () => {
    const f = phase7({ projects: PROJECTS });
    const ctx = start(
      f,
      parsePrivateDefaults({
        accounts: [
          { kind: 'bitbucket', label: 'Work', email: 'jane@work.invalid', workspace: 'team-ws' },
          { kind: 'github', label: 'PERSONAL', login: 'octo-home', commitName: 'Jane Example', commitEmail: 'jane@home.invalid' },
          { kind: 'github', label: 'work', login: 'octo-office' },
          { kind: 'github', label: 'Volunteer', login: 'octo-volunteer' },
          { kind: 'nas', host: 'nas.example.invalid', user: 'jane', port: 22, basePath: '/volume1/git' },
        ],
      }),
    );
    expect(accountsOf(ctx.db).map((a) => [a.kind, a.identifier, a.commitEmail])).toEqual([
      ['github', 'octo-home', 'jane@home.invalid'],
      ['github', 'octo-office', null],
      ['nas', 'jane@nas.example.invalid:22', 'jane@home.invalid'],
    ]);
    expect(project(ctx, 'garden').vcAccountId).toBe(byKind(ctx.db, 'github', 'Personal')!.id);
    expect(project(ctx, 'office').vcAccountId).toBe(byKind(ctx.db, 'github', 'Work')!.id);
  });

  it('backs up the old database and both token files with mode 600', async () => {
    const f = phase7(FULL);
    const tokens = [ASANA_TOKEN_FILE, BITBUCKET_FILE].map((n) => [n, readFileSync(path.join(f.dataDir, n), 'utf8')] as const);
    const ctx = start(f);
    expect(backups(f)).toHaveLength(1);
    expect(backups(f)[0]).toMatch(/^before-accounts-\d{4}-\d\d-\d\dT/);
    const dir = path.join(f.dataDir, 'backups', backups(f)[0]!);
    expect(readdirSync(dir).sort()).toEqual(['acc.db', ASANA_TOKEN_FILE, BITBUCKET_FILE].sort());
    for (const n of readdirSync(dir)) expect(statSync(path.join(dir, n)).mode & 0o777, n).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const [n, text] of tokens) expect(readFileSync(path.join(dir, n), 'utf8')).toBe(text);
    // The copy is the Phase 7 database, from before any new migration.
    const old = new Database(path.join(dir, 'acc.db'), { readonly: true });
    expect(old.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: 12 });
    expect(old.prepare("SELECT account FROM projects WHERE name = 'work-gh'").get()).toEqual({ account: 'work' });
    expect(old.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'accounts.identities'").get()).toEqual({ n: 1 });
    old.close();
    await ctx.close();
    await start(f).close();
    expect(backups(f)).toHaveLength(1);
  });

  it('refuses to start and changes nothing when the backup fails', () => {
    const f = phase7(FULL);
    writeFileSync(path.join(f.dataDir, 'backups'), 'a file where the folder should be');
    const before = snapshot(f);
    expect(() => start(f)).toThrow(/could not back up/);
    expect(snapshot(f)).toBe(before);
  });

  it('keeps one copy when the same start fails again and again', () => {
    const f = phase7(FULL);
    const db = new Database(f.config.dbPath);
    const run = (second: number) =>
      prepareConversion(db, { dataDir: f.dataDir, privateDefaults: null, defaultsPath: 'x', now: () => new Date(Date.UTC(2026, 11, 24, 1, 0, second)) }).backup;
    const first = run(1);
    expect(run(2)).toBe(first);
    expect(backups(f)).toHaveLength(1);
    db.exec("UPDATE projects SET description = 'changed'");
    expect(run(3)).not.toBe(first);
    expect(backups(f)).toHaveLength(2);
    db.close();
  });

  it('gives a personal Bitbucket project no account, and names it in the log', () => {
    const f = phase7({ ...FULL, projects: [{ name: 'home-bb', account: 'personal', remote: 'https://bitbucket.org/octo-home/x.git' }] });
    const db = openDatabase(f.config.dbPath);
    const logs: string[] = [];
    convertAccounts(db, { dataDir: f.dataDir, privateDefaults: null, log: (m) => logs.push(m) });
    expect(db.prepare('SELECT vc_account_id AS vc FROM projects').get()).toEqual({ vc: null });
    expect(byKind(db, 'bitbucket')).toBeDefined();
    expect(logs.join(' ')).toContain('home-bb');
    // The owner of that repo does not point to the work account either.
    const map = db.prepare("SELECT value_json AS v FROM settings WHERE key = 'accounts.ownerMap'").get() as { v: string };
    expect(JSON.parse(map.v)).not.toHaveProperty('octo-home');
    db.close();
  });
});
