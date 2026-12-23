-- Migration 003: conversations, prompts, and helper usage (milestone M3).
--
-- Spec sections 6.6, 6.7, and 6.20, item 12. Migration 001 already created
-- the conversations, messages, prompts, project_permission_rules, and
-- usage_records tables. This migration adds the columns that the session
-- manager and the prompt broker need.

-- Who wrote a stored message: the SDK, Dave, or ACC itself.
ALTER TABLE messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'sdk' CHECK (origin IN ('sdk', 'dave', 'acc'));
CREATE INDEX messages_conversation ON messages(conversation_id, seq);

-- Token use per model, summed over the conversation, as JSON.
ALTER TABLE conversations ADD COLUMN model_usage_json TEXT NOT NULL DEFAULT '{}';

-- Prompt details from canUseTool (spec section 6.7, item 1).
ALTER TABLE prompts ADD COLUMN agent_id TEXT;
ALTER TABLE prompts ADD COLUMN suggestions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE prompts ADD COLUMN decision_reason TEXT;
CREATE INDEX prompts_conversation ON prompts(conversation_id, status);

-- Helper usage records join on the Agent tool call's ID (spike section 9).
ALTER TABLE usage_records ADD COLUMN tool_use_id TEXT;
ALTER TABLE usage_records ADD COLUMN description TEXT;
ALTER TABLE usage_records ADD COLUMN status TEXT;
ALTER TABLE usage_records ADD COLUMN total_tokens INTEGER;
ALTER TABLE usage_records ADD COLUMN tool_uses INTEGER;
CREATE UNIQUE INDEX usage_records_helper ON usage_records(conversation_id, tool_use_id)
  WHERE tool_use_id IS NOT NULL;
