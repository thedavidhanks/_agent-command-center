// Types for conversations and prompts that the server and the browser share
// (spec sections 6.6 and 6.7). This file also adds the session and prompt
// events to the event bus.

/** Spec section 6.6, item 9, and section 6.8, item 1. */
export type ConversationState = 'running' | 'waiting' | 'idle' | 'needs_signin' | 'error' | 'interrupted' | 'in_vscode';

export interface ConversationTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  numTurns: number;
  durationMs: number;
}

/** Token use for one model, summed over the conversation (spec section 6.6, item 8). */
export interface ModelUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

export interface Conversation {
  id: number;
  projectId: number;
  taskId: number | null;
  origin: 'acc' | 'outside' | 'imported';
  sdkSessionId: string | null;
  runtimeContainer: string | null;
  /** The working folder inside the runtime. */
  cwd: string | null;
  state: ConversationState;
  model: string | null;
  title: string | null;
  firstPrompt: string | null;
  totals: ConversationTotals;
  modelUsage: Record<string, ModelUsageTotals>;
  activeHelpers: number;
  lastError: string | null;
  /** True when ACC holds a live Claude process for this conversation. */
  live: boolean;
  /** True when Dave can resume the conversation with one click (spec section 6.6, item 9). */
  canResume: boolean;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string | null;
}

/** Where a stored message came from. */
export type MessageOrigin = 'sdk' | 'dave' | 'acc';

export interface ConversationMessage {
  id: number;
  conversationId: number;
  seq: number;
  origin: MessageOrigin;
  type: string;
  subtype: string | null;
  parentToolUseId: string | null;
  /** The SDK message as Claude Code sent it, or ACC's own note. */
  content: unknown;
  createdAt: string;
}

export type PromptKind = 'permission' | 'question';
export type PromptStatus = 'open' | 'allowed' | 'denied' | 'answered' | 'answer_in_vscode' | 'closed_elsewhere' | 'cancelled';

export interface Prompt {
  id: number;
  source: 'acc' | 'outside';
  kind: PromptKind;
  projectId: number | null;
  conversationId: number | null;
  toolName: string | null;
  toolUseId: string | null;
  /** Set when a helper agent asked. */
  agentId: string | null;
  input: Record<string, unknown>;
  /** Claude Code's suggested permission updates, as it sent them. */
  suggestions: unknown[];
  decisionReason: string | null;
  helpersActive: boolean;
  status: PromptStatus;
  answer: PromptAnswer | null;
  createdAt: string;
  answeredAt: string | null;
}

/**
 * Dave's answer to a prompt (spec section 6.7, items 3 and 4).
 *
 * 1. A permission prompt takes `allow_once`, `allow_always`, or `deny`.
 * 2. `allow_always` may name the rule, such as `Bash(npm test:*)`. Without one,
 *    ACC uses Claude Code's suggested rule.
 * 3. A deny needs a reason, which the agent sees.
 * 4. A question takes `answers`, keyed by the exact question text. A
 *    multi-select answer may be a list of labels.
 */
export type PromptAnswer =
  | { decision: 'allow_once' }
  | { decision: 'allow_always'; rule?: string }
  | { decision: 'deny'; message: string }
  | { decision: 'answer'; answers: Record<string, string | string[]>; notes?: Record<string, string> };

/** A usage record for one helper call (spec section 6.20, item 12). */
export interface HelperUsage {
  id: number;
  conversationId: number;
  toolUseId: string;
  agentType: string | null;
  model: string | null;
  description: string | null;
  status: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number | null;
  toolUses: number | null;
  durationMs: number | null;
  costUsd: number | null;
}

declare module './events.js' {
  interface ServerEventMap {
    'conversation.created': { conversation: Conversation };
    'conversation.state': {
      conversationId: number;
      projectId: number;
      state: ConversationState;
      previous: ConversationState;
      error: string | null;
    };
    'conversation.message': { conversationId: number; message: ConversationMessage };
    'conversation.usage': {
      conversationId: number;
      totals: ConversationTotals;
      modelUsage: Record<string, ModelUsageTotals>;
      activeHelpers: number;
    };
    /** For the alerts module (spec section 6.8, item 1). */
    'conversation.needs_signin': {
      conversationId: number;
      projectId: number;
      container: string | null;
      error: string;
    };
    /** The PreToolUse hook blocked a command (spec section 6.7, item 18). */
    'conversation.baseline_blocked': { conversationId: number; command: string; reason: string };
    /** For the alerts module and the browser (spec section 6.7, item 2). */
    'prompt.created': { prompt: Prompt };
    'prompt.answered': { prompt: Prompt };
    'usage.helper': { usage: HelperUsage };
  }
}
