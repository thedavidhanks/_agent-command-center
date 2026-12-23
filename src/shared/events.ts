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

import type { IndexRunStats } from './types.js';

export interface ServerEventMap {
  /** Sent to each browser when its WebSocket connects. */
  hello: { instance: string; version: string };
  'index.started': { reason: string };
  'index.progress': { done: number; total: number };
  'index.finished': { stats: IndexRunStats };
  'index.failed': { error: string };
  'project.updated': { projectId: number };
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
