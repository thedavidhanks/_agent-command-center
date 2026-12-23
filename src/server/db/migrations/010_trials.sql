-- Migration 010: usage records, agent suggestions, and agent trials
-- (milestone M14).
--
-- Spec section 6.20, items 12 to 32, and section 8, item 7. Migration 001
-- created usage_records, and M3 and M12 already write helper rows and ACC's
-- own calls into it. This migration adds:
--   1. Columns on usage_records for the helper's prompt, its final output,
--      the commit that the repo was at when the call started, and the
--      reason for "what happened next".
--   2. One task record per finished task (spec section 6.20, item 13).
--   3. A new finding source, "adoption", for an adopted agent whose live pass
--      signals fall below its trial numbers (spec section 6.20, item 32).
--   4. The advisor's runs and its suggestions (items 14 to 19).
--   5. Trials, their cases, and their runs (items 20 to 30).
--   6. Adopted agents (items 19, 31, and 32).

-- ---------------------------------------------------------------------------
-- 1. Helper calls (spec section 6.20, items 12 and 22).

-- The helper's prompt, from the Agent tool call's input.
ALTER TABLE usage_records ADD COLUMN prompt TEXT;
-- The helper's final output, from the Agent tool's result.
ALTER TABLE usage_records ADD COLUMN result_text TEXT;
-- The commit at HEAD of the conversation's folder when the call started.
-- ACC records it from M14 on. Older rows have none, so they can't be cases.
ALTER TABLE usage_records ADD COLUMN commit_sha TEXT;
-- 1 when the folder had uncommitted changes then (spec section 6.20, item 23b).
ALTER TABLE usage_records ADD COLUMN repo_dirty INTEGER;
-- One sentence that explains the outcome column.
ALTER TABLE usage_records ADD COLUMN outcome_reason TEXT;
ALTER TABLE usage_records ADD COLUMN outcome_at TEXT;

-- 2. One record per finished task (spec section 6.20, item 13).
CREATE UNIQUE INDEX usage_records_task ON usage_records(task_id) WHERE kind = 'task' AND task_id IS NOT NULL;
CREATE INDEX usage_records_agent ON usage_records(kind, agent_type, created_at);

-- ---------------------------------------------------------------------------
-- 3. The findings table gains the source "adoption".
--
-- SQLite can't change a CHECK constraint in place, so the table is rebuilt.
-- Migrations run inside a transaction, where foreign keys can't be turned
-- off. Dropping the old table therefore sets the references in
-- applied_changes, project_agents, and findings.answered_by to null. The
-- migration saves those references first and puts them back afterwards.
CREATE TEMP TABLE m010_applied_refs AS SELECT id, finding_id FROM applied_changes WHERE finding_id IS NOT NULL;
CREATE TEMP TABLE m010_agent_refs AS SELECT id, finding_id FROM project_agents WHERE finding_id IS NOT NULL;
CREATE TEMP TABLE m010_answered_refs AS SELECT id, answered_by FROM findings WHERE answered_by IS NOT NULL;

CREATE TABLE findings_m010 (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('dave', 'judge', 'always_allow', 'adoption')),
  message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  reason TEXT,
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  cause TEXT CHECK (cause IN (
    'missing_instruction', 'wrong_instruction', 'missing_tool_or_permission', 'ignored_rule', 'unclear_request'
  )),
  sign_kind TEXT,
  proposal_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'awaiting_check', 'answered', 'applied', 'dismissed')),
  dismiss_reason TEXT,
  answered_by INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  judge_run_id INTEGER REFERENCES judge_runs(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  later_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
INSERT INTO findings_m010 SELECT * FROM findings;
DROP TABLE findings;
ALTER TABLE findings_m010 RENAME TO findings;
CREATE INDEX findings_status ON findings(status, created_at);
CREATE INDEX findings_conversation ON findings(conversation_id);

UPDATE findings SET answered_by = (SELECT r.answered_by FROM m010_answered_refs r WHERE r.id = findings.id)
  WHERE id IN (SELECT id FROM m010_answered_refs);
UPDATE applied_changes SET finding_id = (SELECT r.finding_id FROM m010_applied_refs r WHERE r.id = applied_changes.id)
  WHERE id IN (SELECT id FROM m010_applied_refs);
UPDATE project_agents SET finding_id = (SELECT r.finding_id FROM m010_agent_refs r WHERE r.id = project_agents.id)
  WHERE id IN (SELECT id FROM m010_agent_refs);
DROP TABLE m010_applied_refs;
DROP TABLE m010_agent_refs;
DROP TABLE m010_answered_refs;

-- ---------------------------------------------------------------------------
-- 4. The advisor (spec section 6.20, items 14 to 17).

-- Each advisor call. Its cost also goes to usage_records with agent_type 'advisor'.
CREATE TABLE advisor_runs (
  id INTEGER PRIMARY KEY,
  trigger TEXT NOT NULL CHECK (trigger IN ('weekly', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  -- How many helper records the advisor read.
  records_read INTEGER NOT NULL DEFAULT 0,
  suggestions_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX advisor_runs_started ON advisor_runs(started_at);

-- Agent suggestions (spec section 6.20, items 15 to 19).
--   1. kind 'new_agent' proposes a new definition. 'model_change' proposes a
--      cheaper model for an existing agent type.
--   2. ACC computes the evidence itself from the usage records that the
--      advisor cited, so the numbers never come from the model.
--   3. A suggestion is applied only after a trial passed (item 18). The
--      trials table records that.
CREATE TABLE agent_suggestions (
  id INTEGER PRIMARY KEY,
  advisor_run_id INTEGER REFERENCES advisor_runs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new_agent', 'model_change')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'dismissed')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  tools_json TEXT,
  model TEXT,
  prompt TEXT NOT NULL,
  -- For a model change: the agent type and the model it uses today.
  target_agent_type TEXT,
  current_model TEXT,
  -- The helper calls that show the pattern: their agent type and model.
  source_agent_type TEXT,
  source_model TEXT,
  rationale TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  example_usage_ids_json TEXT NOT NULL DEFAULT '[]',
  dedupe_key TEXT UNIQUE,
  dismiss_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX agent_suggestions_status ON agent_suggestions(status, created_at);

-- ---------------------------------------------------------------------------
-- 5. Trials (spec section 6.20, items 20 to 30).
--   1. status 'draft' waits for Dave to confirm the cost estimate.
--      'running' runs the cases. 'done', 'failed', and 'stopped' are final.
--   2. confirmed_plan_key is the estimate's plan key that Dave confirmed.
--   3. cleaned_at records when ACC removed every scratch checkout and
--      container of the trial (item 30).
CREATE TABLE trials (
  id INTEGER PRIMARY KEY,
  suggestion_id INTEGER REFERENCES agent_suggestions(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  tools_json TEXT,
  prompt TEXT NOT NULL,
  -- The kind of helper call that the cases come from.
  agent_type TEXT,
  models_json TEXT NOT NULL,
  compare_today INTEGER NOT NULL DEFAULT 1,
  today_model TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'done', 'failed', 'stopped')),
  estimate_json TEXT,
  confirmed_plan_key TEXT,
  confirmed_at TEXT,
  results_json TEXT,
  recommendation_json TEXT,
  -- 1 when the trial passed the rule for Apply (item 18).
  passed INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  cleaned_at TEXT
);
CREATE INDEX trials_status ON trials(status, created_at);
CREATE INDEX trials_suggestion ON trials(suggestion_id);

-- Up to five cases per trial (item 22). Each case is a past helper prompt and
-- the commit that the repo was at.
CREATE TABLE trial_cases (
  id INTEGER PRIMARY KEY,
  trial_id INTEGER NOT NULL REFERENCES trials(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  usage_record_id INTEGER REFERENCES usage_records(id) ON DELETE SET NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  prompt TEXT NOT NULL,
  original_agent_type TEXT,
  original_model TEXT,
  original_output TEXT,
  -- What the lead did next in the original conversation (item 26).
  lead_next TEXT,
  original_outcome TEXT,
  original_cost_usd REAL,
  original_tokens INTEGER,
  original_duration_ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX trial_cases_trial ON trial_cases(trial_id, position);

-- One run per case and model (items 23 and 25), plus "today's way" runs.
CREATE TABLE trial_runs (
  id INTEGER PRIMARY KEY,
  trial_id INTEGER NOT NULL REFERENCES trials(id) ON DELETE CASCADE,
  case_id INTEGER NOT NULL REFERENCES trial_cases(id) ON DELETE CASCADE,
  variant TEXT NOT NULL CHECK (variant IN ('agent', 'today')),
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  scratch_dir TEXT,
  container_name TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER,
  cost_usd REAL,
  duration_ms INTEGER,
  num_turns INTEGER,
  result_subtype TEXT,
  output_text TEXT,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  -- Commands that the trial's permission rules or hook denied, as JSON.
  denied_json TEXT NOT NULL DEFAULT '[]',
  grade TEXT CHECK (grade IN ('pass', 'partial', 'fail')),
  grade_reason TEXT,
  grade_model TEXT,
  grade_cost_usd REAL,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  cleaned_at TEXT
);
CREATE INDEX trial_runs_trial ON trial_runs(trial_id, status);

-- ---------------------------------------------------------------------------
-- 6. Adopted agents (spec section 6.20, items 19, 31, and 32). Each row
-- keeps the trial numbers of the model that Dave adopted, so the Review page
-- can show the live numbers next to them.
CREATE TABLE adopted_agents (
  id INTEGER PRIMARY KEY,
  suggestion_id INTEGER REFERENCES agent_suggestions(id) ON DELETE SET NULL,
  trial_id INTEGER REFERENCES trials(id) ON DELETE SET NULL,
  destination TEXT NOT NULL CHECK (destination IN ('project_agent', 'catalog', 'plugin_task')),
  -- The project for a project agent or a plugin task. Null for the catalog.
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  agent_name TEXT NOT NULL,
  model TEXT,
  -- Such as "project_agents:4", "catalog:acc/agent/ui-evaluator", or "task:9".
  target_ref TEXT,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  trial_pass_rate REAL,
  trial_median_cost_usd REAL,
  trial_median_duration_ms INTEGER,
  trial_median_tokens INTEGER,
  -- The finding that ACC raised when the live pass signals fell (item 32).
  finding_id INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  adopted_at TEXT NOT NULL
);
CREATE INDEX adopted_agents_name ON adopted_agents(agent_name, adopted_at);

-- ---------------------------------------------------------------------------
-- 7. Scope the built-in "trial-safe" bundle's Glob and Grep to the scratch
-- checkout. Migration 006 allowed them with no path, which lets them search
-- anywhere. "Glob(./**)" and "Grep(./**)" use the same form as Read, Edit, and
-- Write. A probe on 2026-12-23 showed that Claude Code accepts this form: in
-- dontAsk mode, a Glob or Grep in the working folder ran, and one on /etc was
-- denied. The trial's PreToolUse guard (trials/guard.ts) still checks every
-- path, so it stays the real control. Only the built-in row changes. Its
-- description and any other rule that Dave changed stay as they are.
UPDATE permission_bundles
SET allow_json = (
      SELECT json_group_array(CASE value WHEN 'Glob' THEN 'Glob(./**)' WHEN 'Grep' THEN 'Grep(./**)' ELSE value END)
      FROM json_each(permission_bundles.allow_json)
    ),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE name = 'trial-safe' AND built_in = 1
  AND json_valid(allow_json)
  AND EXISTS (SELECT 1 FROM json_each(permission_bundles.allow_json) WHERE value IN ('Glob', 'Grep'));
