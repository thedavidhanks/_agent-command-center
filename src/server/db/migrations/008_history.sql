-- Migration 008: host conversations and the VS Code handoff (milestone M11).
--
-- Spec sections 6.15 and 6.19, item 2. Migration 001 already allows the
-- conversation origin 'imported' and the state 'in_vscode'. This migration
-- adds one row per conversation whose Claude record ACC tracks.
--
-- 1. A continued host or dev container conversation gets a row when ACC
--    imports it (spec section 6.15, items 3 and 3a).
-- 2. Any conversation gets a row when Dave hands it to VS Code (items 5 to 9).

CREATE TABLE conversation_records (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  -- Where the record came from: the host's ~/.claude/projects, the shared
  -- claude-code-config volume, or a conversation that ACC started itself.
  source TEXT NOT NULL CHECK (source IN ('host', 'container', 'acc')),
  session_id TEXT NOT NULL,
  -- The record's path as ACC's own container sees it, for host and volume records.
  source_path TEXT,
  -- The record's path inside the runtime container.
  runtime_record_path TEXT,
  -- 1 when ACC copied the record into the runtime's Claude storage.
  copied INTEGER NOT NULL DEFAULT 0,
  -- Messages that ACC imported from the record, over all imports.
  imported_messages INTEGER NOT NULL DEFAULT 0,
  -- Bytes of the runtime record that ACC has already read. Bringing a
  -- conversation back reads only the bytes after this offset.
  record_offset INTEGER NOT NULL DEFAULT 0,
  -- The last handoff to VS Code and the last return from it.
  vscode_at TEXT,
  -- The link and commands that ACC showed for the last handoff, as JSON.
  vscode_link_json TEXT,
  back_at TEXT,
  handoffs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX conversation_records_session ON conversation_records(session_id);

-- The live check looks up open outside prompts by session ID (spec 6.15, item 4).
CREATE INDEX IF NOT EXISTS prompts_outside_session ON prompts(outside_session_id, status);
