// Migration 010 rebuilds the findings table to add the "adoption" source
// (spec section 6.20, item 32). The rebuild must keep every reference to a
// finding, because dropping the old table sets them to null.
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrate, MIGRATIONS_DIR } from '../src/server/db/index.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('migration 010', () => {
  it('keeps finding references and accepts the adoption source', () => {
    const old = mkdtempSync(path.join(os.tmpdir(), 'acc-m010-'));
    dirs.push(old);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (Number(f.slice(0, 3)) < 10) copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(old, f));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, old);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO projects (id, slug, name, rel_path, kind, container_path, discovered_at, last_seen_at, created_at, updated_at) VALUES (1, 'a', 'a', 'a', 'repo', '/w/a', ?, ?, ?, ?)",
    ).run(now, now, now, now);
    db.prepare("INSERT INTO findings (id, project_id, source, summary, created_at, updated_at) VALUES (1, 1, 'dave', 'x', ?, ?)").run(now, now);
    db.prepare("INSERT INTO findings (id, project_id, source, summary, answered_by, dedupe_key, created_at, updated_at) VALUES (2, 1, 'judge', 'y', 1, 'k', ?, ?)").run(now, now);
    db.prepare("INSERT INTO applied_changes (finding_id, project_id, target_kind, description, applied_at) VALUES (2, 1, 'project_rule', 'd', ?)").run(now);
    db.prepare(
      "INSERT INTO project_agents (project_id, kind, name, description, prompt, source, finding_id, created_at, updated_at) VALUES (1, 'agent', 'n', 'd', 'p', 'finding', 2, ?, ?)",
    ).run(now, now);

    expect(migrate(db)).toEqual([10]);

    expect(db.prepare('SELECT id, answered_by, dedupe_key FROM findings ORDER BY id').all()).toEqual([
      { id: 1, answered_by: null, dedupe_key: null },
      { id: 2, answered_by: 1, dedupe_key: 'k' },
    ]);
    expect(db.prepare('SELECT finding_id FROM applied_changes').all()).toEqual([{ finding_id: 2 }]);
    expect(db.prepare('SELECT finding_id FROM project_agents').all()).toEqual([{ finding_id: 2 }]);
    db.prepare("INSERT INTO findings (project_id, source, summary, created_at, updated_at) VALUES (1, 'adoption', 'z', ?, ?)").run(now, now);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // The references still point at the rebuilt table.
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'applied_changes'").get() as { sql: string }).sql;
    expect(sql).toContain('REFERENCES findings(id)');
    db.prepare('DELETE FROM findings WHERE id = 2').run();
    expect(db.prepare('SELECT finding_id FROM applied_changes').all()).toEqual([{ finding_id: null }]);
    db.close();
  });
});
