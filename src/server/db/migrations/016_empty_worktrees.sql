-- Migration 016: empty worktrees that ACC removes and recreates (spec section
-- 6.13, items 13 to 18).

-- The commit that the task's branch started from. ACC sets it only when ACC
-- created the branch. NULL means that ACC never deletes the branch.
ALTER TABLE tasks ADD COLUMN branch_start_commit TEXT;

-- Set when ACC removed the empty branch together with its worktree. The next
-- message recreates both and clears it. It stays NULL when Dave removed only
-- the worktree (item 11).
ALTER TABLE tasks ADD COLUMN branch_removed_at TEXT;
