// Migration 011 (milestone M19) adds the project storage columns and rebuilds
// project_creations so that it accepts the remote kind "bitbucket". The
// rebuild must keep every existing creation row.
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

/** A database at migration 010 with one project and one creation row. */
function dbAt010(): Database.Database {
  const old = mkdtempSync(path.join(os.tmpdir(), 'acc-m011-'));
  dirs.push(old);
  for (const f of readdirSync(MIGRATIONS_DIR)) if (Number(f.slice(0, 3)) <= 10) copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(old, f));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  expect(migrate(db, old).at(-1)).toBe(10);
  const now = '2026-12-20T10:00:00.000Z';
  db.prepare(
    "INSERT INTO projects (id, slug, name, rel_path, kind, container_path, discovered_at, last_seen_at, created_at, updated_at) VALUES (1, 'garden', 'garden', '_agent-command-center/projects/garden', 'created', '/w/garden', ?, ?, ?, ?)",
  ).run(now, now, now, now);
  db.prepare(
    `INSERT INTO project_creations (id, project_id, slug, name, form_json, remote_kind, remote_url, status, steps_json, error, created_at, updated_at)
     VALUES (1, 1, 'garden', 'Garden', '{"name":"Garden"}', 'nas', 'ssh://nas/garden.git', 'created', '[{"step":"git","ok":true}]', NULL, ?, ?)`,
  ).run(now, now);
  return db;
}

describe('migration 011', () => {
  it('keeps the creation rows and accepts the bitbucket remote kind', () => {
    const db = dbAt010();
    expect(() =>
      db
        .prepare(
          "INSERT INTO project_creations (slug, name, form_json, remote_kind, status, created_at, updated_at) VALUES ('x', 'x', '{}', 'bitbucket', 'created', 'now', 'now')",
        )
        .run(),
    ).toThrow(/CHECK constraint/);

    expect(migrate(db)).toContain(11);

    expect(db.prepare('SELECT * FROM project_creations').all()).toEqual([
      {
        id: 1,
        project_id: 1,
        slug: 'garden',
        name: 'Garden',
        form_json: '{"name":"Garden"}',
        remote_kind: 'nas',
        remote_url: 'ssh://nas/garden.git',
        status: 'created',
        steps_json: '[{"step":"git","ok":true}]',
        error: null,
        created_at: '2026-12-20T10:00:00.000Z',
        updated_at: '2026-12-20T10:00:00.000Z',
      },
    ]);
    db.prepare(
      "INSERT INTO project_creations (slug, name, form_json, remote_kind, remote_url, status, created_at, updated_at) VALUES ('shifts', 'Shifts', '{}', 'bitbucket', 'https://bitbucket.org/team-ws/shifts.git', 'created', 'now', 'now')",
    ).run();
    expect(() =>
      db
        .prepare("INSERT INTO project_creations (slug, name, form_json, remote_kind, status, created_at, updated_at) VALUES ('y', 'y', '{}', 'gitlab', 'created', 'now', 'now')")
        .run(),
    ).toThrow(/CHECK constraint/);
    // The foreign key to projects still works after the rebuild.
    db.prepare('DELETE FROM projects WHERE id = 1').run();
    expect(db.prepare('SELECT project_id FROM project_creations WHERE id = 1').get()).toEqual({ project_id: null });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('gives existing projects workspace storage and refuses an unknown storage', () => {
    const db = dbAt010();
    migrate(db);
    expect(db.prepare('SELECT storage, volume_name, removed_at FROM projects WHERE id = 1').get()).toEqual({
      storage: 'workspace',
      volume_name: null,
      removed_at: null,
    });
    db.prepare(
      "INSERT INTO projects (slug, name, rel_path, kind, container_path, storage, volume_name, discovered_at, last_seen_at, created_at, updated_at) VALUES ('demo', 'demo', ':volume/acc-project-demo', 'repo', '/workspaces/demo', 'volume', 'acc-project-demo', 'now', 'now', 'now', 'now')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO projects (slug, name, rel_path, kind, container_path, storage, discovered_at, last_seen_at, created_at, updated_at) VALUES ('bad', 'bad', 'bad', 'repo', '/w/bad', 'cloud', 'now', 'now', 'now', 'now')",
        )
        .run(),
    ).toThrow(/CHECK constraint/);
  });
});
