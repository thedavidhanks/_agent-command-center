// The typed event bus. Server modules publish events here, and the WebSocket
// endpoint at /ws forwards every event to the browser. Spec section 11, item 2,
// leaves the message format to the builder.
//
// A later module adds its own events by augmenting ServerEventMap:
//
//   declare module '../shared/events.js' {
//     interface ServerEventMap {
//       'prompt.opened': { promptId: number };
//     }
//   }

import type { Alert, AlertCounts } from './alerts.js';
import type { IndexRunStats } from './types.js';

export interface ServerEventMap {
  /** Sent to each browser when its WebSocket connects. */
  hello: { instance: string; version: string };
  'index.started': { reason: string };
  'index.progress': { done: number; total: number };
  'index.finished': { stats: IndexRunStats };
  'index.failed': { error: string };
  'project.updated': { projectId: number };

  // Alerts and sign-in (milestone M4). See docs/build/DEVELOPING.md, "Events".
  // M3 publishes the prompt and conversation events, M2 publishes the runtime
  // events, and M5 publishes task.done. The alert service only subscribes.
  'prompt.created': PromptCreatedEvent;
  'prompt.updated': {
    promptId: number;
    helpersActive?: boolean;
    answerInVscode?: boolean;
    /** Set when ACC's explanation became ready or failed (spec section 6.7, item 24). */
    explanation?: 'ready' | 'failed';
  };
  'prompt.answered': { promptId: number; outcome?: PromptOutcome };
  'conversation.state': ConversationStateEvent;
  'conversation.helpers': { conversationId: number; activeHelpers: number };
  'runtime.failed': { runtimeId: string; projectId?: number | null; error: string; fixCommand?: string };
  'runtime.ready': { runtimeId: string; projectId?: number | null };
  'task.done': { taskId: number; projectId: number; title: string };
  /** The agent ended its reply with a question to Dave. */
  'conversation.question': { conversationId: number; projectId: number; taskId: number | null; question: string };
  // The alert service publishes these.
  'alert.raised': { alert: Alert };
  'alert.updated': { alert: Alert };
  'alert.resolved': { alert: Alert; nextAlertId: number | null };
  'alerts.counts': AlertCounts;
  // Phase 8. The browser reads GET /api/setup/status again when a check or the flag changes.
  'setup.changed': { complete: boolean; ready: boolean };
  'signin.recorded': { at: string; source: 'auth_check' | 'terminal' | 'manual' };
}

/** Conversation states from spec section 5, item 4. The conversations table allows these. */
export type ConversationState = 'running' | 'waiting' | 'idle' | 'needs_signin' | 'error' | 'interrupted' | 'in_vscode';

/** How a prompt ended. The prompts table allows these statuses. */
export type PromptOutcome = 'allowed' | 'denied' | 'answered' | 'closed_elsewhere' | 'cancelled';

/** A new prompt from canUseTool or from the outside-session hook (spec section 6.7). */
export interface PromptCreatedEvent {
  promptId: number;
  conversationId: number | null;
  projectId: number | null;
  kind: 'permission' | 'question';
  /** True when a helper of the conversation is still working (spec section 6.9, item 5). */
  helpersActive: boolean;
  source?: 'acc' | 'outside';
  /** A one-line summary, such as the command or the first question. */
  summary?: string;
  toolName?: string;
}

/** A conversation changed state (spec sections 6.6 and 6.8, item 1). */
export interface ConversationStateEvent {
  conversationId: number;
  projectId?: number | null;
  state: ConversationState;
  /** The error text when the state is "error" or "needs_signin". */
  error?: string;
  /** The SDK error code, such as authentication_failed (spec section 6.8, item 1). */
  errorCode?: string;
  runtimeId?: string;
  activeHelpers?: number;
}

export type ServerEventType = keyof ServerEventMap;

export type ServerEvent = {
  [K in ServerEventType]: { type: K; at: string; data: ServerEventMap[K] };
}[ServerEventType];

export type Listener = (event: ServerEvent) => void;

export class EventBus {
  private readonly listeners = new Set<Listener>();

  publish<K extends ServerEventType>(type: K, data: ServerEventMap[K]): ServerEvent {
    const event = { type, at: new Date().toISOString(), data } as ServerEvent;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One faulty listener must not stop the others.
      }
    }
    return event;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.listeners.size;
  }
}
