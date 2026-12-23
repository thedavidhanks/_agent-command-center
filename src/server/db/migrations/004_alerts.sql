-- Migration 004: alerts and sign-in (spec sections 5 item 10, 6.8, and 6.9).
--
-- 001 created the alerts table. This migration adds the columns that the
-- alert service needs. It changes no other table.

-- The runtime that an alert is about, such as a container name. A sign-in
-- alert names the runtime whose terminal fixes it (spec section 6.8, item 3).
ALTER TABLE alerts ADD COLUMN runtime_id TEXT;

-- For a permission prompt: 1 while a helper of the conversation is still
-- working. The "needs you" list ranks such a prompt lower (spec 6.9, item 5).
ALTER TABLE alerts ADD COLUMN helpers_active INTEGER NOT NULL DEFAULT 0;

-- Details that differ by kind, such as the runtimes that share one sign-in,
-- the reminder variant, or "answer in VS Code" (spec section 6.7, item 11).
ALTER TABLE alerts ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';

-- The last time Dave opened the alert. Opening a postponed alert ends the
-- postponement (spec section 6.9, item 11).
ALTER TABLE alerts ADD COLUMN opened_at TEXT;

CREATE INDEX alerts_conversation ON alerts(conversation_id, status);
