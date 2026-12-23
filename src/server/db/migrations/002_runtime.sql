-- Migration 002: runtime state for milestone M2 (spec sections 6.4 and 6.17).
--
-- The projects table from 001 already holds the container choice (runtime),
-- the template (runtime_template), the add-ons (runtime_addons_json), and
-- the pending choice flag (container_choice_pending). This table holds what
-- the runtime manager learns about each project's container.

CREATE TABLE project_runtimes (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT CHECK (kind IN ('devcontainer', 'acc')),
  state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN (
    'unknown', 'missing', 'stopped', 'starting', 'building', 'running', 'failed'
  )),
  container_id TEXT,
  container_name TEXT,
  remote_user TEXT,
  remote_home TEXT,
  workspace_folder TEXT,
  project_folder TEXT,
  arch TEXT CHECK (arch IN ('x64', 'arm64')),
  libc TEXT CHECK (libc IN ('glibc', 'musl')),
  git_version TEXT,
  -- The container's State.StartedAt when this instance started it. A later
  -- start by anyone else changes StartedAt, so the container then counts as
  -- not started by ACC (spec section 6.4, "Idle containers").
  acc_started_at TEXT,
  -- The acc.config-hash label of the ACC container that ACC last ran.
  config_hash TEXT,
  -- The last capability check result as JSON (spec section 6.4).
  capability_json TEXT,
  capability_container_id TEXT,
  recommended TEXT CHECK (recommended IN ('devcontainer', 'acc')),
  last_error TEXT,
  -- A plain-English next step, such as "open it once in VS Code".
  hint TEXT,
  started_at TEXT,
  last_activity_at TEXT,
  updated_at TEXT NOT NULL
);
