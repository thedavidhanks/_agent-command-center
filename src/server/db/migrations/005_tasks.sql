-- Migration 005: task worktrees and links (spec sections 5, item 3, 6.13,
-- and 6.20, items 2 and 11).
--
-- Migration 001 created the tasks table. These columns add what the task
-- service needs. The old work_in_main_checkout column stays in sync with
-- work_mode, so code that reads it keeps working.

-- Where the task's conversations work (spec section 6.13, items 5, 9, and 10).
ALTER TABLE tasks ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'worktree'
  CHECK (work_mode IN ('worktree', 'main_checkout', 'project_folder'));

-- The worktree folder relative to the project root, such as
-- ".claude/worktrees/issue-3-fix". worktree_path keeps the path that ACC's
-- container sees.
ALTER TABLE tasks ADD COLUMN worktree_rel_path TEXT;

-- Set when Dave removes the worktree after the task is done (item 11).
-- The branch always stays.
ALTER TABLE tasks ADD COLUMN worktree_removed_at TEXT;

-- The runtime's git version that chose relative or absolute paths (items 8b and 8c).
ALTER TABLE tasks ADD COLUMN runtime_git_version TEXT;

-- A GitHub issue link (item 1.3) and an Asana link (item 1.2). A task can
-- hold both, so they don't share the source_ref and source_url columns.
ALTER TABLE tasks ADD COLUMN issue_number INTEGER;
ALTER TABLE tasks ADD COLUMN issue_url TEXT;
ALTER TABLE tasks ADD COLUMN asana_url TEXT;

CREATE INDEX tasks_project_created ON tasks(project_id, created_at);
