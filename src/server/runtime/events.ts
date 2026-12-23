// Runtime events on the shared event bus. The WebSocket at /ws forwards them
// to the browser. This file augments ServerEventMap, as src/shared/events.ts
// describes, so the shared file needs no edit.
import type { CapabilityResult, RuntimeKind, RuntimeState } from '../../shared/runtime.js';

declare module '../../shared/events.js' {
  interface ServerEventMap {
    /** A project's container changed state. */
    'runtime.state': {
      projectId: number;
      kind: RuntimeKind;
      state: RuntimeState;
      containerName: string | null;
      error: string | null;
      hint: string | null;
    };
    /** A capability check finished (spec section 6.4). */
    'runtime.capability': { projectId: number; result: CapabilityResult; recommended: RuntimeKind };
    /** Output from a docker build or a devcontainer build. */
    'runtime.log': { projectId: number | null; line: string };
    /** The idle timer stopped a container (spec section 6.4, "Idle containers"). */
    'runtime.idle-stopped': { projectId: number; containerName: string };
    /** Dave changed the container choice, template, or add-ons. */
    'runtime.settings': { projectId: number };
  }
}

export {};
