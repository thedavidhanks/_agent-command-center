// Connects the phone push channel to the alert service's events (Phase 7,
// milestone M25, GitHub issue #1, items 3 and 4). It imports no code from the
// modules that raise alerts, the same rule that src/server/alerts/wiring.ts
// follows.
//
// Rules this file enforces:
//   1. A push goes out only for a fresh `alert.raised` event. A raise that
//      updates an existing open alert (a dedupe repeat, or a reminder bump)
//      publishes `alert.updated` instead, so it is never seen here.
//   2. "Push after" delay (Dave's decision of 2026-12-23): ACC waits
//      `delayMinutes` (2 by default, adjustable) after the alert is raised,
//      then pushes only when the alert is still open and not postponed. 0
//      minutes means at once. An alert that Dave answers or postpones within
//      the delay is resolved or postponed by the time the check runs, so it
//      sends nothing.
//   3. A push also needs the per-project "Phone alerts" switch on, in
//      addition to the global switch (Dave's decision of 2026-12-23). An
//      alert with no project follows the global switch only. Both switches
//      are checked again when the delay expires, not only when the alert is
//      raised, so that turning a project's switch off during the delay stops
//      the push.
//   4. A burst of alerts that become push-worthy close together is batched
//      into one message by PushBatcher, which also enforces the rate limit.
import { DEFAULT_PROJECT_PHONE_ALERTS } from '../../shared/types.js';
import type { EventBus } from '../../shared/events.js';
import type { AlertService } from '../alerts/alert-service.js';
import type { ProjectsStore } from '../projects-store.js';
import { PushBatcher } from './batcher.js';
import { buildPushMessage, type PushItem } from './messages.js';
import type { PushService } from './service.js';

export interface PushWiringDeps {
  bus: EventBus;
  alerts: AlertService;
  push: PushService;
  store?: ProjectsStore;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Overrides the batcher's collect window, for tests. */
  collectWindowMs?: number;
  /** Overrides the batcher's rate limit, for tests. */
  minIntervalMs?: number;
}

/** Subscribes to the bus. Returns a function that unsubscribes and clears every pending timer. */
export function connectPushEvents(deps: PushWiringDeps): () => void {
  const { bus, alerts, push, store } = deps;
  const pending = new Map<number, ReturnType<typeof setTimeout>>();

  const projectName = (id: number | null | undefined): string | null => {
    if (id === null || id === undefined) return null;
    // The project's display name, never its relPath, so a push never carries a path.
    return store?.get(id)?.name ?? null;
  };

  const batcher = new PushBatcher<PushItem>({
    collectWindowMs: deps.collectWindowMs,
    minIntervalMs: deps.minIntervalMs,
    log: deps.log,
    send: async (items) => {
      const settings = push.status();
      await push.send(buildPushMessage(items, settings.noProjectNames));
    },
  });

  const unsubscribe = bus.subscribe((event) => {
    if (event.type !== 'alert.raised') return;
    const alert = event.data.alert;
    const settings = push.status();
    if (!settings.enabled || !settings.configured) return;

    const fire = (): void => {
      pending.delete(alert.id);
      const settingsNow = push.status();
      if (!settingsNow.enabled || !settingsNow.configured) return;
      const current = alerts.get(alert.id);
      if (!current || current.status !== 'open' || current.postponed) return;
      if (current.projectId !== null) {
        // A missing project (removed, or not found) falls back to the single default.
        const project = store?.get(current.projectId);
        const projectEnabled = project ? project.phoneAlertsEnabled : DEFAULT_PROJECT_PHONE_ALERTS;
        if (!projectEnabled) return;
      }
      batcher.add({ kind: current.kind, projectName: projectName(current.projectId) });
    };

    const delayMs = Math.max(0, settings.delayMinutes) * 60_000;
    pending.set(alert.id, setTimeout(fire, delayMs));
  });

  return () => {
    unsubscribe();
    for (const t of pending.values()) clearTimeout(t);
    pending.clear();
    batcher.stop();
  };
}
