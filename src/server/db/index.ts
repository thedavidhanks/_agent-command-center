// SQLite access and the migration runner (spec section 6.18).
//
// Migrations live in src/server/db/migrations as NNN_name.sql. The runner
// applies them in numeric order inside one transaction each and records each
// one in the schema_migrations table. Later milestones add 002 and up.
import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type Db = Database.Database;

export const MIGRATIONS_DIR = path.join(import.meta.dirname, 'migrations');

/**
 * What PRAGMA user_version holds in a database that was born with the
 * accounts table (Phase 8 spec section 5.6). Older databases hold 0, so the
 * account conversion can tell an existing instance from a fresh one, even
 * when a first start stopped halfway.
 */
export const FRESH_ACCOUNTS_VERSION = 8;
const ACCOUNTS_MIGRATION = 13;

const MIGRATION_FILE = /^(\d{3})_([a-z0-9_]+)\.sql$/;

export interface Migration {
  version: number;
  name: string;
  file: string;
}

export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir)) {
    const m = MIGRATION_FILE.exec(file);
    if (!m) continue;
    migrations.push({ version: Number(m[1]), name: m[2]!, file: path.join(dir, file) });
  }
  migrations.sort((a, b) => a.version - b.version);
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new Error(`Two migrations share version ${migrations[i]!.version}`);
    }
  }
  return migrations;
}

/** Applies every migration that the database has not applied yet. Returns the versions applied. */
export function migrate(db: Db, dir: string = MIGRATIONS_DIR): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => (r as { version: number }).version),
  );
  const done: number[] = [];
  const all = listMigrations(dir);
  if (applied.size === 0 && all.some((m) => m.version === ACCOUNTS_MIGRATION)) db.pragma(`user_version = ${FRESH_ACCOUNTS_VERSION}`);
  for (const m of all) {
    if (applied.has(m.version)) continue;
    const sql = readFileSync(m.file, 'utf8');
    const apply = db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, new Date().toISOString());
    });
    apply();
    done.push(m.version);
  }
  return done;
}

/**
 * Opens the database, turns on WAL and foreign keys, and applies migrations.
 * `beforeMigrate` sees the database as the older version left it. When it
 * throws, no migration runs and the database closes again.
 */
export function openDatabase(file: string, migrationsDir: string = MIGRATIONS_DIR, beforeMigrate?: (db: Db) => void): Db {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  try {
    beforeMigrate?.(db);
    migrate(db, migrationsDir);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
