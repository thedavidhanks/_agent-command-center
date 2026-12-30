// Types for host conversations and the VS Code handoff that the server and the
// browser share (spec section 6.15). This file also adds the history events
// to the event bus.

import type { Conversation, ConversationMessage } from './sessions.js';

/**
 * Where a listed conversation record lives.
 *
 * 1. `host` records sit in the host's `~/.claude/projects`, which ACC mounts
 *    read-only (spec section 6.15, item 1).
 * 2. `container` records sit in the shared `claude-code-config` volume under a
 *    container's own path (spec section 6.15, item 3a).
 */
export type HistorySource = 'host' | 'container';

/** One outside conversation on the project page (spec section 6.15, item 2). */
export interface HistoryEntry {
  /** `<source>:<sessionId>`. Unique within one project's list. */
  key: string;
  source: HistorySource;
  sessionId: string;
  /** The first prompt that Dave typed, without IDE context blocks. */
  firstPrompt: string | null;
  /** Claude Code's own title for the conversation, when the record holds one. */
  title: string | null;
  /** The time of the first record line, or null when no line has a time. */
  startedAt: string | null;
  /** The record file's modification time. */
  updatedAt: string;
  sizeBytes: number;
  /** The working folder that the record names. */
  cwd: string | null;
  /** Claude Code's entrypoint, such as `cli` or `claude-vscode`. */
  entrypoint: string | null;
  /** True when the record changed in the last 10 minutes or a hook prompt waits (spec 6.15, item 4). */
  live: boolean;
  /** Full sentences that say why the conversation counts as live. */
  liveReasons: string[];
  /** The ACC conversation that continues this record, when Dave already continued it. */
  continuedConversationId: number | null;
  /**
   * For container records, true when more than one project uses the same
   * folder path inside its container. The shared volume can't tell those
   * projects apart, so the list may show another project's conversation.
   */
  sharedPath: boolean;
}

/** An outside conversation on Home (spec section 6.16, item 1.7). */
export interface OutsideSummary extends HistoryEntry {
  projectId: number;
  projectName: string;
  /** The newest typed prompt or agent text in the record, cut to length. */
  latest: { who: 'dave' | 'agent'; text: string } | null;
  /** Open outside prompts of this session. Their alerts put the row under "Needs you". */
  openPromptIds: number[];
}

export interface OutsideList {
  /** How far back the list reaches. */
  days: number;
  conversations: OutsideSummary[];
}

/** One outside conversation's messages, read-only (spec section 6.16, item 1.7). */
export interface OutsideTranscript {
  entry: OutsideSummary;
  /** The messages in the same form as stored ones, so the chat renders them alike. Each ID is the byte offset of its line plus one, so it stays the same as the record grows. */
  messages: ConversationMessage[];
  /** True when ACC left out older messages of a very long record. */
  truncated: boolean;
}

export interface HistoryList {
  projectId: number;
  /** False when the folder is missing or unreadable. */
  hostAvailable: boolean;
  containerAvailable: boolean;
  conversations: HistoryEntry[];
}

/** The answer when a conversation is live and Dave must confirm (spec 6.15, items 4 and 9.1). */
export interface LiveWarning {
  code: 'live';
  error: string;
  needsConfirmation: true;
  reasons: string[];
}

/**
 * The VS Code link for a handoff (spec section 6.15, item 6.3).
 *
 * Dave has not tested these link formats yet (spike 8, item 5). The browser
 * must show `note` next to the link.
 */
export interface VscodeLink {
  kind: 'dev-container' | 'attached-container';
  url: string;
  /** An older link form that some Dev Containers versions accept. */
  alternateUrl: string | null;
  /** The folder inside the container that the link opens. */
  folder: string;
  containerName: string;
  verified: false;
  note: string;
}

export interface VscodeHandoff {
  conversation: Conversation;
  vscode: VscodeLink;
  /** `claude --resume <sessionId>`, for the copy button (spec section 6.15, item 6.4). */
  resumeCommand: string;
  /**
   * The same command with the full path of ACC's Claude binary. It is set
   * when the container has no `claude` on its PATH, as in ACC containers.
   */
  resumeCommandFallback: string | null;
}

declare module './events.js' {
  interface ServerEventMap {
    /** ACC stored messages from a Claude record in a conversation. The browser reloads the chat. */
    'conversation.history_imported': { conversationId: number; count: number; source: 'host' | 'container' | 'vscode' };
  }
}
