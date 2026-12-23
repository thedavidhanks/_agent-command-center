import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listMigrations, migrate, MIGRATIONS_DIR, openDatabase } from '../src/server/db/index.js';
import { Settings, DEFAULT_SETTINGS } from '../src/server/settings.js';

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'acc-db-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const TABLES = [
  'projects',
  'project_index',
  'tasks',
  'conversations',
  'messages',
  'prompts',
  'alerts',
  'settings',
  'project_rules',
  'project_permission_rules',
  'usage_records',
];

describe('migrations', () => {
  it('creates every core table, with WAL and foreign keys on', () => {
    const db = openDatabase(path.join(tmp(), 'a.db'));
    const names = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as { name: string }[]).map((r) => r.name),
    );
    for (const t of TABLES) expect(names.has(t), t).toBe(true);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    db.close();
  });

  it('applies each migration once and records it', () => {
    const file = path.join(tmp(), 'b.db');
    const db = openDatabase(file);
    expect(migrate(db)).toEqual([]);
    const rows = db.prepare('SELECT version, name FROM schema_migrations').all();
    // Every migration in the folder, in order. Later milestones add more.
    const expected = listMigrations().map((m) => ({ version: m.version, name: m.name }));
    expect(expected[0]).toEqual({ version: 1, name: 'core' });
    expect(rows).toEqual(expected);
    db.close();
    const again = openDatabase(file);
    expect(again.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: expected.length });
    again.close();
  });

  it('applies later migrations in numeric order', () => {
    const dir = tmp();
    copyFileSync(path.join(MIGRATIONS_DIR, '001_core.sql'), path.join(dir, '001_core.sql'));
    writeFileSync(path.join(dir, '010_later.sql'), 'CREATE TABLE later_b (id INTEGER);');
    writeFileSync(path.join(dir, '002_next.sql'), 'CREATE TABLE later_a (id INTEGER);');
    writeFileSync(path.join(dir, 'README.txt'), 'ignored');
    expect(listMigrations(dir).map((m) => m.version)).toEqual([1, 2, 10]);
    const db = openDatabase(path.join(tmp(), 'c.db'), dir);
    expect((db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[]).map((r) => r.version)).toEqual([1, 2, 10]);
    db.close();
  });

  it('rolls back a failing migration', () => {
    const dir = tmp();
    copyFileSync(path.join(MIGRATIONS_DIR, '001_core.sql'), path.join(dir, '001_core.sql'));
    writeFileSync(path.join(dir, '002_bad.sql'), 'CREATE TABLE half (id INTEGER); SELECT * FROM no_such_table;');
    const file = path.join(tmp(), 'd.db');
    expect(() => openDatabase(file, dir)).toThrow();
    const db = openDatabase(file);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeUndefined();
    db.close();
  });

  it('enforces foreign keys and check constraints', () => {
    const db = openDatabase(path.join(tmp(), 'e.db'));
    const now = new Date().toISOString();
    expect(() =>
      db.prepare('INSERT INTO tasks (project_id, title, created_at, updated_at) VALUES (999, ?, ?, ?)').run('t', now, now),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db
        .prepare(`INSERT INTO projects (slug, name, rel_path, kind, container_path, discovered_at, last_seen_at, created_at, updated_at)
          VALUES ('s', 'n', 'r', 'bogus', '/w', ?, ?, ?, ?)`)
        .run(now, now, now, now),
    ).toThrow(/CHECK/);
    db.close();
  });
});

describe('Settings', () => {
  it('returns defaults and stores overrides', () => {
    const db = openDatabase(path.join(tmp(), 's.db'));
    const s = new Settings(db);
    expect(s.get('models.haiku')).toBe(DEFAULT_SETTINGS['models.haiku']);
    s.set('models.haiku', 'claude-haiku-test');
    expect(s.get('models.haiku')).toBe('claude-haiku-test');
    expect(s.all()['indexer.intervalMinutes']).toBe(10);
    db.close();
  });
});
