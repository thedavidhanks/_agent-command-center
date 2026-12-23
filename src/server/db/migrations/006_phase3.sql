-- Migration 006: Phase 3 (spec sections 5 items 7 and 8, 6.11, 6.12, and 8).
--
-- This migration adds the catalog, permission bundles, and project creation
-- records. Asana tokens never live here. They live in a file in the data
-- folder (spec section 6.10, item 9).

-- Catalog items (spec section 5, item 7, and section 6.12, items 1 and 2).
CREATE TABLE catalog_items (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('plugin', 'skill', 'agent', 'mcp_server')),
  -- A stable key, such as "github-workflow@github-workflows",
  -- "github-workflow@github-workflows/skill/next-issue", or "mcp/user/playwright".
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- The plugin key for a skill, an agent, or a plugin's MCP server.
  plugin_key TEXT,
  marketplace TEXT,
  description TEXT,
  version TEXT,
  -- Where ACC found the item, as ACC's container sees it.
  source_path TEXT,
  -- Details that differ by kind. An MCP server keeps only the names of its
  -- environment variables and headers, never their values.
  details_json TEXT NOT NULL DEFAULT '{}',
  review_state TEXT NOT NULL DEFAULT 'unreviewed'
    CHECK (review_state IN ('unreviewed', 'approved', 'rejected')),
  review_note TEXT,
  reviewed_at TEXT,
  -- 0 when the last scan no longer found the item. Its review state stays.
  present INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX catalog_items_kind ON catalog_items(kind, review_state);
CREATE INDEX catalog_items_plugin ON catalog_items(plugin_key);

-- Permission bundles (spec section 5, item 8, and section 6.12, item 3).
CREATE TABLE permission_bundles (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  allow_json TEXT NOT NULL DEFAULT '[]',
  deny_json TEXT NOT NULL DEFAULT '[]',
  -- A built-in bundle can't be deleted or renamed, such as "trial-safe".
  built_in INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The seeded bundles. A migration runs once, so a bundle that Dave deletes
-- stays deleted. "trial-safe" is built in (spec section 6.20, item 24).
INSERT INTO permission_bundles (name, description, allow_json, deny_json, built_in, created_at, updated_at) VALUES (
  'read-only',
  'Agents can read and search files and run read-only git commands. They can''t edit files, commit, or push.',
  '["Read","Glob","Grep","WebSearch","Bash(git status:*)","Bash(git diff:*)","Bash(git log:*)","Bash(git show:*)","Bash(git branch:*)","Bash(ls:*)"]',
  '["Edit","Write","NotebookEdit","Bash(git commit:*)","Bash(git push:*)","Bash(rm:*)"]',
  0,
  '2026-12-23T00:00:00.000Z',
  '2026-12-23T00:00:00.000Z'
);
INSERT INTO permission_bundles (name, description, allow_json, deny_json, built_in, created_at, updated_at) VALUES (
  'trial-safe',
  'Agent trials use this bundle (spec section 6.20, item 24). It allows edits inside the scratch worktree. It denies every git push, every gh command that writes, every Salesforce deploy or data change, and network tools that can write. The trial runner also passes only the MCP servers that Dave enabled for the trial.',
  '["Read(./**)","Edit(./**)","Write(./**)","Glob","Grep","Bash(git status:*)","Bash(git diff:*)","Bash(git log:*)","Bash(git show:*)","Bash(git add:*)","Bash(git commit:*)"]',
  '["Bash(git push)","Bash(git push:*)","Bash(gh api:*)","Bash(gh pr create:*)","Bash(gh pr merge:*)","Bash(gh pr edit:*)","Bash(gh pr comment:*)","Bash(gh pr review:*)","Bash(gh pr close:*)","Bash(gh pr reopen:*)","Bash(gh issue create:*)","Bash(gh issue edit:*)","Bash(gh issue comment:*)","Bash(gh issue close:*)","Bash(gh issue reopen:*)","Bash(gh issue delete:*)","Bash(gh repo create:*)","Bash(gh repo edit:*)","Bash(gh repo delete:*)","Bash(gh repo fork:*)","Bash(gh release:*)","Bash(gh workflow run:*)","Bash(gh secret:*)","Bash(gh variable:*)","Bash(gh label:*)","Bash(sf project deploy:*)","Bash(sf deploy:*)","Bash(sf data:*)","Bash(sf apex run:*)","Bash(sf org delete:*)","Bash(sfdx:*)","Bash(curl:*)","Bash(wget:*)","Bash(ssh:*)","Bash(scp:*)","Bash(rsync:*)"]',
  1,
  '2026-12-23T00:00:00.000Z',
  '2026-12-23T00:00:00.000Z'
);

-- Projects that ACC created (spec section 6.11). The row stays after the
-- project is indexed, so the settings page can show how the remote was made.
CREATE TABLE project_creations (
  id INTEGER PRIMARY KEY,
  -- Set once the indexer has added the project.
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- The normalized creation form as JSON.
  form_json TEXT NOT NULL,
  remote_kind TEXT NOT NULL CHECK (remote_kind IN ('nas', 'github')),
  -- The origin URL without any user name or token.
  remote_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('created', 'partial', 'failed')),
  -- One entry per step with its outcome, as JSON.
  steps_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
