-- Dave decided on 2026-12-26 that every permission prompt says what the tool
-- call does (main spec section 6.7, items 21 to 25). ACC's own Claude writes
-- the explanation once, and ACC stores it with the prompt, so a reload or a
-- second tab doesn't repeat the call (item 25).
--
-- `explanation_state` is:
--   none     ACC doesn't explain this prompt. Questions, plans, and every
--            prompt from before Phase 9 have this state.
--   pending  The call is running.
--   ready    `explanation_json` holds the explanation.
--   failed   `explanation_error` says why ACC could not explain the call.
--
-- The model and token columns record what the call used (spec section 11,
-- item 21).
ALTER TABLE prompts ADD COLUMN explanation_state TEXT NOT NULL DEFAULT 'none'
  CHECK (explanation_state IN ('none', 'pending', 'ready', 'failed'));
ALTER TABLE prompts ADD COLUMN explanation_json TEXT;
ALTER TABLE prompts ADD COLUMN explanation_error TEXT;
ALTER TABLE prompts ADD COLUMN explanation_model TEXT;
ALTER TABLE prompts ADD COLUMN explanation_input_tokens INTEGER;
ALTER TABLE prompts ADD COLUMN explanation_output_tokens INTEGER;
