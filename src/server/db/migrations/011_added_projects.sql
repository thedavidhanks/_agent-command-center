-- Milestone M19: projects are added, never scanned.
--
-- 1. A project lives either in a workspace folder or in its own Docker volume
--    that ACC manages. A cloned project lives in a volume, so it works on a
--    computer without a ~/workspace mount (Dave's decision of 2026-12-23).
-- 2. Dave can remove a project from ACC. A removed project keeps its row, so
--    its tasks and history stay, and adding it again brings it back.
-- 3. A created project may use Bitbucket as its origin, so project_creations
--    accepts the remote kind "bitbucket". SQLite can't change a CHECK
--    constraint, so the table is rebuilt.
ALTER TABLE projects ADD COLUMN storage TEXT NOT NULL DEFAULT 'workspace' CHECK (storage IN ('workspace', 'volume'));
ALTER TABLE projects ADD COLUMN volume_name TEXT;
ALTER TABLE projects ADD COLUMN removed_at TEXT;

CREATE TABLE project_creations_m011 (
  id INTEGER PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  form_json TEXT NOT NULL,
  remote_kind TEXT NOT NULL CHECK (remote_kind IN ('nas', 'github', 'bitbucket')),
  remote_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('created', 'partial', 'failed')),
  steps_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO project_creations_m011 (id, project_id, slug, name, form_json, remote_kind, remote_url, status, steps_json, error, created_at, updated_at)
  SELECT id, project_id, slug, name, form_json, remote_kind, remote_url, status, steps_json, error, created_at, updated_at FROM project_creations;
DROP TABLE project_creations;
ALTER TABLE project_creations_m011 RENAME TO project_creations;
