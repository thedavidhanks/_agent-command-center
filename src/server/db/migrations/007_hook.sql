-- Migration 007: the outside-session hook (milestone M10).
--
-- Spec section 6.7, items 6 to 15, and 6.17, item 4a. Migration 001 already
-- gave the prompts table outside_session_id, outside_cwd, and
-- transcript_path. This migration adds what the hook module needs. It changes
-- no other table.

-- Where the hook ran: 'container' or 'host' (spec section 6.7, item 15).
ALTER TABLE prompts ADD COLUMN outside_location TEXT;
-- The container that the hook ran in, when the app found it.
ALTER TABLE prompts ADD COLUMN outside_container TEXT;
-- The decision that the hook prints, once Dave answers. It survives a restart
-- of the app, so a hook that reconnects still gets the answer.
ALTER TABLE prompts ADD COLUMN hook_decision_json TEXT;
-- Why the hook ended without an answer, such as time_limit or closed_elsewhere.
ALTER TABLE prompts ADD COLUMN hook_released_reason TEXT;

CREATE INDEX prompts_source_status ON prompts(source, status);

-- Key-value state of the hook module. It holds this instance's hook secret
-- and the last test request from each install (spec 6.17, item 4a, and 10,
-- item 6). Each instance has its own database, so each has its own secret.
CREATE TABLE hook_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
