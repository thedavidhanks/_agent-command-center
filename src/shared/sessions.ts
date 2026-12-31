// Types for conversations and prompts that the server and the browser share
// (spec sections 6.6 and 6.7). This file also adds the session and prompt
// events to the event bus.

import type { ConversationState } from './events.js';

export type { ConversationState };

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

/**
 * A conversation's permission mode (spec section 6.7, item 16). The values are
 * the Agent SDK's own names. The app shows `default` as Manual.
 */
export type PermissionMode = 'acceptEdits' | 'plan' | 'default' | 'auto';

/** The order in which Shift+Tab goes through the modes. */
export const PERMISSION_MODES: readonly PermissionMode[] = ['acceptEdits', 'plan', 'default', 'auto'];

/** The mode that a new conversation starts in, when its model offers it. Dave decided on 2026-12-31 that this is Auto. */
export const DEFAULT_PERMISSION_MODE = 'auto' satisfies PermissionMode;

/** The mode that ACC uses instead of Auto, when the model has no auto mode. */
export const FALLBACK_PERMISSION_MODE = 'acceptEdits' satisfies PermissionMode;

/** The mode that a new conversation starts in, given the modes that its model offers. */
export function startingMode(modes: readonly PermissionMode[]): typeof DEFAULT_PERMISSION_MODE | typeof FALLBACK_PERMISSION_MODE {
  return modes.includes(DEFAULT_PERMISSION_MODE) ? DEFAULT_PERMISSION_MODE : FALLBACK_PERMISSION_MODE;
}

export const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  acceptEdits: 'Accept edits',
  plan: 'Plan',
  default: 'Manual',
  auto: 'Auto',
};

/**
 * Whether Claude Code offers auto mode for a model. Claude 4.6 and later have
 * it, and Claude 4.5 and earlier do not. A probe of Claude Code confirmed this
 * on 2026-12-26. Claude Code also accepts auto for a model ID that it does not
 * know, so any other ID counts as able.
 */
export function modelHasAutoMode(model: string | null): boolean {
  const id = model ?? '';
  if (/claude-(?:\d|instant)/.test(id)) return false; // The older name order, such as claude-3-5-sonnet.
  const m = /claude-[a-z]+-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(id);
  if (!m) return true;
  const major = Number(m[1]);
  return major > 4 || (major === 4 && Number(m[2] ?? 0) >= 6);
}

export function isPermissionMode(v: unknown): v is PermissionMode {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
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
  permissionMode: PermissionMode;
  /** The modes that the conversation's model offers. A model without auto mode leaves it out. */
  permissionModes: PermissionMode[];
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

/** One model that Dave can pick for a conversation (spec section 6.20, item 11a). */
export interface ModelChoice {
  /** The full model ID. */
  value: string;
  label: string;
}

/** A slash command that the message box offers (spec section 6.6, item 10). */
export interface SlashCommandInfo {
  /** The name without the slash. */
  name: string;
  description: string;
  argumentHint: string;
  aliases: string[];
}

/** What a conversation in a project can use, before and after it starts. */
export interface SessionOptions {
  permissionModes: PermissionMode[];
  models: ModelChoice[];
  /** The model that a new conversation starts with. Null when only the project's container can tell. */
  defaultModel: string | null;
  commands: SlashCommandInfo[];
  /** False until a session in the project has listed its commands. */
  commandsKnown: boolean;
}

/** A question or permission request that waits, in one line. */
export interface WaitingPrompt {
  id: number;
  kind: PromptKind;
  text: string;
}

/** One row of the conversation list on Home (spec section 6.16, item 1). */
export interface ConversationSummary {
  id: number;
  projectId: number;
  projectName: string;
  taskId: number | null;
  taskName: string | null;
  finished: boolean;
  title: string | null;
  state: ConversationState;
  activeHelpers: number;
  lastActivityAt: string;
  /** The latest words in the conversation, exactly as written, cut to a few lines. */
  latest: { who: 'agent' | 'dave' | 'acc'; text: string } | null;
  /**
   * The question that ends the agent's last reply, in full, while the
   * conversation waits for Dave. `latest.text` then holds the words before it.
   */
  question: string | null;
  prompt: WaitingPrompt | null;
}

export interface ConversationSummaries {
  conversations: ConversationSummary[];
  /** How many conversations of finished tasks each project has, by project ID. */
  finishedCounts: Record<string, number>;
}

/** A short one-line summary of a tool call, such as the command it runs. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : null);
  if (name === 'AskUserQuestion') {
    const q = (i.questions as { question?: string }[] | undefined)?.[0]?.question;
    return q ?? 'asked a question';
  }
  const value =
    pick('command') ??
    pick('file_path') ??
    pick('notebook_path') ??
    pick('pattern') ??
    pick('url') ??
    pick('query') ??
    pick('description') ??
    pick('prompt') ??
    pick('path');
  const line = (value ?? '').split('\n')[0]!.trim();
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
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
  /** Details of a prompt from the outside-session hook (spec section 6.7, items 7 and 8). Null for ACC prompts. */
  outside?: OutsidePromptInfo | null;
  /** ACC's own explanation of a permission prompt's call (spec section 6.7, items 23 to 25). */
  explanation?: PromptExplanationInfo;
  /**
   * Why the agent asks (spec section 6.7, item 26). The server fills it in
   * for open prompts only, because it reads the messages or the transcript.
   */
  context?: PromptContext | null;
}

/**
 * The state of ACC's explanation (spec section 6.7, items 23 and 24).
 *   1. none: ACC doesn't explain this prompt, such as a question or a plan.
 *   2. pending: ACC's Claude is still writing it.
 *   3. ready: `explanation` holds it.
 *   4. failed: `error` says why ACC could not explain the call.
 */
export interface PromptExplanationInfo {
  state: 'none' | 'pending' | 'ready' | 'failed';
  explanation: PromptExplanation | null;
  error: string | null;
}

/** The four parts of ACC's explanation (spec section 6.7, item 23). */
export interface PromptExplanation {
  /** What the call does, in plain words. */
  does: string;
  /** What the call changes. A call that only reads says so. */
  changes: string;
  /** Any risk. Empty when ACC's Claude saw none. */
  risks: string;
  /** What the call does that the agent's description leaves out or contradicts. Empty when it matches. */
  mismatch: string;
}

/** Why the agent asks (spec section 6.7, item 26). */
export interface PromptContext {
  /** The task's title, else the conversation's title. Null for an outside session. */
  title: { kind: 'task' | 'conversation'; text: string } | null;
  /**
   * The agent's last words before the call, exactly as it wrote them, cut to
   * their last 1,500 characters or so (items 26.2 and 27).
   */
  lastWords: string | null;
  /** True when ACC kept only the end of the last words. */
  lastWordsClipped: boolean;
  /**
   * 1. said: `lastWords` holds the agent's words.
   * 2. silent: the agent wrote nothing before the call (item 26.4).
   * 3. unreadable: ACC could not read the outside session's transcript (item 26.3).
   */
  lastWordsState: 'said' | 'silent' | 'unreadable';
  /** Why ACC could not read the transcript, when it could not. */
  unreadableReason: string | null;
}

/** Where an outside-session prompt came from (spec section 6.7, items 7, 8, and 15). */
export interface OutsidePromptInfo {
  sessionId: string | null;
  cwd: string | null;
  transcriptPath: string | null;
  location: 'container' | 'host' | null;
  /** The container's name, when the hook ran in a container that the app found. */
  container: string | null;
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

// Main's events.ts defines prompt.created, prompt.updated, prompt.answered,
// conversation.state, conversation.helpers, and task.done, which the alerts
// module consumes. The events below add what the browser needs to show a
// conversation live.
declare module './events.js' {
  interface ServerEventMap {
    'conversation.created': { conversation: Conversation };
    'conversation.message': { conversationId: number; message: ConversationMessage };
    /** The permission mode changed, by Dave or by Claude Code (spec section 6.7, item 16). */
    'conversation.mode': { conversationId: number; permissionMode: PermissionMode; permissionModes: PermissionMode[] };
    /** The model changed, by Dave or by Claude Code (spec section 6.20, item 11a). */
    'conversation.model': { conversationId: number; model: string | null; permissionMode: PermissionMode; permissionModes: PermissionMode[] };
    /** A session listed its models or slash commands (spec section 6.6, item 10). */
    'session.options': { projectId: number };
    'conversation.usage': {
      conversationId: number;
      totals: ConversationTotals;
      modelUsage: Record<string, ModelUsageTotals>;
      activeHelpers: number;
    };
    /** The PreToolUse hook blocked a command (spec section 6.7, item 18). */
    'conversation.baseline_blocked': { conversationId: number; command: string; reason: string };
    'usage.helper': { usage: HelperUsage };
  }
}
