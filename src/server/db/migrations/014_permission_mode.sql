-- Dave decided on 2026-12-26 that each conversation has its own permission
-- mode (main spec section 6.7, item 16). `default` is Claude Code's name for
-- the mode that the app calls Manual. Every older conversation keeps
-- `acceptEdits`, the mode that every session had before.
--
-- `mode_after_plan` holds the mode that returns once Dave approves a plan.
ALTER TABLE conversations ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'acceptEdits'
  CHECK (permission_mode IN ('acceptEdits', 'plan', 'default', 'auto'));
ALTER TABLE conversations ADD COLUMN mode_after_plan TEXT NOT NULL DEFAULT 'acceptEdits'
  CHECK (mode_after_plan IN ('acceptEdits', 'default', 'auto'));
