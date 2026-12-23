-- Migration 009: catching problems and improving agents (milestone M12).
--
-- Spec sections 6.18, item 2, 6.19, and 6.20, items 1 and 3. Migration 001
-- already created project_rules, project_permission_rules, and usage_records.
-- This migration adds warning signs, findings, applied changes, project agents
-- and skills, the correction classifier's cache, the judge's schedule, and
-- the judge's runs. It changes no earlier table.

-- Warning signs (spec section 6.19, items 4 and 5). Each sign names the
-- conversation, the kind, and the message that shows it. The dedupe key makes
-- detection idempotent: running the check again finds the same keys.
CREATE TABLE warning_signs (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'interrupted', 'corrected', 'denied', 'needless_question',
    'repeated_failure', 'outlier', 'restarted', 'compacted'
  )),
  -- The message that shows the sign. Null only when the message is gone.
  message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  -- Such as "denied:prompt:12" or "outlier". Unique within a conversation.
  dedupe_key TEXT NOT NULL,
  -- One plain-English sentence about the sign.
  detail TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (conversation_id, dedupe_key)
);
CREATE INDEX warning_signs_project ON warning_signs(project_id, kind, created_at);

-- One correction classification per message of Dave's (spec section 6.19,
-- item 4.2). A message is classified once.
CREATE TABLE message_classifications (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  is_correction INTEGER NOT NULL,
  reason TEXT,
  model TEXT,
  created_at TEXT NOT NULL
);

-- Review state for each measured conversation: when it last went idle, when
-- the signs were last checked, and the judge's schedule (spec section 6.19,
-- item 8). The due time lives here, so the schedule survives a restart.
CREATE TABLE review_conversations (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  last_idle_at TEXT,
  signs_checked_at TEXT,
  judge_status TEXT NOT NULL DEFAULT 'none' CHECK (judge_status IN ('none', 'due', 'running', 'done', 'failed')),
  judge_due_at TEXT,
  judged_at TEXT,
  judge_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX review_conversations_due ON review_conversations(judge_status, judge_due_at);

-- Each judge run (spec section 6.19, items 8 to 12). The daily limit counts
-- these rows. The cost also goes to usage_records with agent_type 'judge'.
CREATE TABLE judge_runs (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  findings_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX judge_runs_started ON judge_runs(started_at);

-- Findings (spec section 6.19, items 7, 10, 13, 18, and 22 to 25, and
-- section 6.20, item 3).
--   1. source 'dave' is a Went wrong flag. 'judge' comes from the judge.
--      'always_allow' is a proposal after five equal approvals.
--   2. status 'open' waits for Dave. 'awaiting_check' waits for Dave to make
--      a change by hand in a global file. 'answered' means a judge finding
--      took over a flag. 'applied' and 'dismissed' are final.
--   3. later_at records the Later button. The finding stays open.
CREATE TABLE findings (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('dave', 'judge', 'always_allow')),
  -- The message where Dave pressed Went wrong.
  message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  -- Dave's short reason for a flag.
  reason TEXT,
  -- What went wrong, in one or two sentences.
  summary TEXT NOT NULL,
  -- The IDs of the messages that show it, as a JSON list.
  evidence_json TEXT NOT NULL DEFAULT '[]',
  cause TEXT CHECK (cause IN (
    'missing_instruction', 'wrong_instruction', 'missing_tool_or_permission', 'ignored_rule', 'unclear_request'
  )),
  -- The warning sign that the finding is about (spec section 6.19, item 19).
  sign_kind TEXT,
  -- The proposed change as JSON, or null for "no change".
  proposal_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'awaiting_check', 'answered', 'applied', 'dismissed')),
  dismiss_reason TEXT,
  -- For a flag that a judge finding took over.
  answered_by INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  judge_run_id INTEGER REFERENCES judge_runs(id) ON DELETE SET NULL,
  -- Keeps one always-allow proposal per project and kind of permission.
  dedupe_key TEXT UNIQUE,
  later_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX findings_status ON findings(status, created_at);
CREATE INDEX findings_conversation ON findings(conversation_id);

-- Applied changes (spec section 6.19, items 14 to 21). applied_at and
-- sign_kind feed the before and after comparison.
CREATE TABLE applied_changes (
  id INTEGER PRIMARY KEY,
  finding_id INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  target_kind TEXT NOT NULL,
  -- What ACC changed, such as "project_rules:4", "bundle:2", or "task:9".
  target_ref TEXT,
  sign_kind TEXT,
  description TEXT NOT NULL,
  before_text TEXT,
  after_text TEXT,
  applied_at TEXT NOT NULL
);
CREATE INDEX applied_changes_project ON applied_changes(project_id, applied_at);

-- ACC project agents and skills (spec section 6.19, items 13.3 and 15). ACC
-- keeps them in its database, and the project's repo stays unchanged.
CREATE TABLE project_agents (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'skill')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  -- The agent's system prompt, or the skill's instructions.
  prompt TEXT NOT NULL,
  tools_json TEXT,
  model TEXT,
  source TEXT NOT NULL DEFAULT 'dave' CHECK (source IN ('dave', 'finding', 'suggestion')),
  finding_id INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, kind, name)
);
