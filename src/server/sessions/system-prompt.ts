// The text that ACC appends to the Claude Code system prompt (spec sections
// 6.19, item 13.1, and 6.20, items 2 and 8).

/** The default model guidance for the lead agent (spec section 6.20, item 8). */
export const DEFAULT_MODEL_GUIDANCE = [
  'When you start helper agents, pick the model that fits the job.',
  '1. Use Haiku helpers for searching and reading.',
  '2. Use Sonnet helpers for routine edits and tests.',
  '3. Use Opus helpers for planning and hard debugging.',
  'Helpers use Sonnet when you name no model.',
].join('\n');

export interface SystemPromptInput {
  modelGuidance: string;
  projectRules: string[];
  /** The task's "What does done look like?" answer. */
  doneCriteria: string | null;
}

export function buildSystemPromptAppend(input: SystemPromptInput): string {
  const parts: string[] = [];
  parts.push('# Agent Command Center');
  parts.push('Dave started this session from Agent Command Center (ACC). He reads and answers it in a browser.');

  if (input.modelGuidance.trim()) {
    parts.push('## Helper models');
    parts.push(input.modelGuidance.trim());
  }

  const rules = input.projectRules.map((r) => r.trim()).filter(Boolean);
  if (rules.length) {
    parts.push('## Project rules from ACC');
    parts.push('Follow these rules in this project. Dave set them in ACC.');
    parts.push(rules.map((r, i) => `${i + 1}. ${r}`).join('\n'));
  }

  if (input.doneCriteria?.trim()) {
    parts.push('## What does done look like?');
    parts.push('Dave described the finished task like this:');
    parts.push(input.doneCriteria.trim());
    parts.push('Check your work against this description before you report that the task is done.');
  }

  return parts.join('\n\n');
}
