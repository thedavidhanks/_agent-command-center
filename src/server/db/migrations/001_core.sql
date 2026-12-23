-- Migration 001: the core schema (spec section 6.18).
--
-- This migration creates the tables that milestone M1 and the core app need.
-- Later migrations add catalog items, permission bundles, warning signs,
-- findings, applied changes, agent suggestions, and trials.
--
-- Conventions:
--   1. Times are ISO 8601 text in UTC.
--   2. Booleans are INTEGER 0 or 1.
--   3. Columns that end in _json hold JSON text.

-- Projects (spec sections 5, 6.2, 6.4, 6.10, 6.14).
CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  -- Used for acc-<slug> container names (spec section 6.4).
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- Path relative to the workspace, with forward slashes.
  rel_path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'topic', 'created')),
  container_path TEXT NOT NULL,
  -- Null when HOST_WORKSPACE_DIR is unset.
  host_path TEXT,
  -- The nearest enclosing project, for nested projects.
  parent_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  has_devcontainer INTEGER NOT NULL DEFAULT 0,
  has_git INTEGER NOT NULL DEFAULT 0,
  -- The origin URL with any user name or token removed.
  git_remote TEXT,
  account TEXT NOT NULL DEFAULT 'none' CHECK (account IN ('personal', 'work', 'none')),
  -- Null means the default Vertex provider, or the dev container's own
  -- provider for a repo dev container (spec section 6.14).
  provider_json TEXT,
  runtime TEXT CHECK (runtime IN ('devcontainer', 'acc')),
  -- ACC container template and add-ons (spec section 6.4).
  runtime_template TEXT,
  runtime_addons_json TEXT NOT NULL DEFAULT '[]',
  -- Set when a project with an ACC container gains its own dev container.
  container_choice_pending INTEGER NOT NULL DEFAULT 0,
  -- A model pin overrides the model rules (spec section 6.20, item 11).
  model_pin TEXT,
  -- Production targets, such as Salesforce org aliases (spec section 6.7).
  production_targets_json TEXT NOT NULL DEFAULT '[]',
  description TEXT,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  -- Dave edited the description or keywords (spec section 6.3, item 5).
  description_locked INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT,
  index_error TEXT,
  -- Set when a later discovery run no longer finds the folder.
  missing INTEGER NOT NULL DEFAULT 0,
  discovered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Full-text search over name, description, and keywords (spec section 6.3).
-- The rowid equals projects.id. The app keeps this table in sync.
CREATE VIRTUAL TABLE project_index USING fts5(
  name,
  description,
  keywords,
  tokenize = 'porter unicode61 remove_diacritics 2',
  prefix = '2 3 4'
);

-- Tasks (spec sections 5 and 6.13).
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  -- "What does done look like?" (spec section 6.20, item 2).
  done_criteria TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'waiting', 'done')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'asana', 'github_issue')),
  -- Asana task ID or GitHub issue number.
  source_ref TEXT,
  source_url TEXT,
  branch TEXT,
  base_branch TEXT,
  -- Container path of the task worktree.
  worktree_path TEXT,
  worktree_relative INTEGER NOT NULL DEFAULT 0,
  work_in_main_checkout INTEGER NOT NULL DEFAULT 0,
  model_pin TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX tasks_project ON tasks(project_id, status);

-- Conversations (spec sections 5, 6.6, 6.15).
CREATE TABLE conversations (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  origin TEXT NOT NULL DEFAULT 'acc' CHECK (origin IN ('acc', 'outside', 'imported')),
  sdk_session_id TEXT,
  -- Container name or ID that runs the conversation.
  runtime_container TEXT,
  -- Working folder inside the runtime.
  cwd TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN (
    'running', 'waiting', 'idle', 'needs_signin', 'error', 'interrupted', 'in_vscode'
  )),
  model TEXT,
  title TEXT,
  first_prompt TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  num_turns INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  active_helpers INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_activity_at TEXT
);
CREATE INDEX conversations_project ON conversations(project_id, updated_at);
CREATE INDEX conversations_task ON conversations(task_id);
CREATE UNIQUE INDEX conversations_session ON conversations(sdk_session_id) WHERE sdk_session_id IS NOT NULL;

-- Every SDK message, so the browser can replay a conversation (spec 6.6, item 7).
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  sdk_uuid TEXT,
  type TEXT NOT NULL,
  subtype TEXT,
  -- Set on messages from helper agents (spec section 6.6, item 8).
  parent_tool_use_id TEXT,
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);

-- Pending and answered prompts (spec sections 5 and 6.7).
CREATE TABLE prompts (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('acc', 'outside')),
  kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
  -- Outside sessions (spec section 6.7, item 7).
  outside_session_id TEXT,
  outside_cwd TEXT,
  transcript_path TEXT,
  tool_name TEXT,
  tool_use_id TEXT,
  input_json TEXT NOT NULL DEFAULT '{}',
  -- Whether a helper was still working when the prompt opened (spec 6.9).
  helpers_active INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
    'open', 'allowed', 'denied', 'answered', 'answer_in_vscode', 'closed_elsewhere', 'cancelled'
  )),
  answer_json TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX prompts_open ON prompts(status, created_at);

-- Alerts for the "needs you" list (spec sections 5, 6.8, 6.9).
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'signin', 'signin_reminder', 'question', 'permission',
    'runtime_failed', 'conversation_error', 'container_choice', 'task_done'
  )),
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  prompt_id INTEGER REFERENCES prompts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT,
  -- The command that fixes a sign-in (spec section 6.8, item 3).
  fix_command TEXT,
  -- One sign-in alert covers runtimes that share a volume (spec 6.8, item 4).
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  postponed INTEGER NOT NULL DEFAULT 0,
  postponed_at TEXT,
  created_at TEXT NOT NULL,
  -- Raised again by an hourly reminder repeat (spec section 6.8, item 10).
  raised_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX alerts_open ON alerts(status, postponed, kind, raised_at);
CREATE UNIQUE INDEX alerts_dedupe ON alerts(dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'open';

-- Key-value settings. Values are JSON (spec sections 6.8, 6.19, 6.20).
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ACC project rules, added to the system prompt of every ACC session in the
-- project (spec section 6.19, item 13.1).
CREATE TABLE project_rules (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'dave' CHECK (source IN ('dave', 'finding')),
  -- A findings table arrives in a later migration.
  finding_id INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX project_rules_project ON project_rules(project_id);

-- ACC project permission rules (spec sections 6.7, item 3, and 6.19).
CREATE TABLE project_permission_rules (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  behavior TEXT NOT NULL CHECK (behavior IN ('allow', 'deny')),
  -- A Claude Code permission rule, such as "Bash(npm test:*)".
  rule TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'prompt' CHECK (source IN ('prompt', 'dave', 'finding', 'suggestion')),
  created_at TEXT NOT NULL,
  UNIQUE (project_id, behavior, rule)
);

-- Usage records (spec section 6.20, items 12 and 13). ACC's own model calls,
-- such as indexer calls, use kind 'acc_call'.
CREATE TABLE usage_records (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('helper', 'task', 'conversation', 'acc_call')),
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  -- Helper agent type, or the ACC purpose such as 'indexer'.
  agent_type TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  duration_ms INTEGER,
  interactions INTEGER,
  -- What happened next for a helper call (spec section 6.20, item 12.4).
  outcome TEXT CHECK (outcome IN ('used', 'rerun', 'corrected')),
  created_at TEXT NOT NULL
);
CREATE INDEX usage_records_kind ON usage_records(kind, created_at);
