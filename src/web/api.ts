// Browser helpers for the ACC API and the /ws event stream.
import type { Alert, AlertCounts, AlertList } from '../shared/alerts';
import type { ServerEvent } from '../shared/events';
import type { CapabilityResult, IndexStatus, Project, RuntimeKind, RuntimeStatus, SearchResult } from '../shared/types';

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const detail = await res.json().then((b: { error?: unknown }) => (typeof b.error === 'string' ? `: ${b.error}` : ''), () => '');
    throw new Error(`${init?.method ?? 'GET'} ${url} failed with ${res.status}${detail}`);
  }
  return (await res.json()) as T;
}

export const api = {
  projects: () => getJson<{ projects: Project[] }>('/api/projects').then((r) => r.projects),
  search: (q: string) =>
    getJson<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}`).then((r) => r.results),
  indexStatus: () => getJson<IndexStatus>('/api/index'),
  reindex: () => getJson<{ started: boolean }>('/api/index', { method: 'POST' }),
  alerts: () => getJson<AlertList>('/api/alerts'),
  openAlert: (id: number) => getJson<{ alert: Alert; counts: AlertCounts }>(`/api/alerts/${id}/open`, { method: 'POST' }),
  laterAlert: (id: number) =>
    getJson<{ alert: Alert; nextAlertId: number | null; counts: AlertCounts }>(`/api/alerts/${id}/later`, { method: 'POST' }),
  /** `force` dismisses a prompt alert that ACC cannot answer (spec section 6.9). */
  resolveAlert: (id: number, opts: { force?: boolean } = {}) =>
    getJson<{ alert: Alert; nextAlertId: number | null; counts: AlertCounts }>(
      `/api/alerts/${id}/resolve${opts.force ? '?force=1' : ''}`,
      { method: 'POST' },
    ),
  signin: () => getJson<SigninSnapshot>('/api/settings/signin'),
  saveSignin: (patch: Partial<SigninSettingsValues>) =>
    getJson<SigninSnapshot>('/api/settings/signin', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  signedIn: () => getJson<SigninSnapshot>('/api/settings/signin/signed-in', { method: 'POST' }),
  checkSignins: () => getJson<SigninSnapshot>('/api/settings/signin/check', { method: 'POST' }),
  runtime: (projectId: number) =>
    getJson<{ status: RuntimeStatus }>(`/api/projects/${projectId}/runtime`).then((r) => r.status),
  checkCapability: (projectId: number) =>
    getJson<{ capability: CapabilityResult }>(`/api/projects/${projectId}/runtime/capability`, { method: 'POST' }).then(
      (r) => r.capability,
    ),
  startRuntime: (projectId: number) =>
    getJson<{ status: RuntimeStatus }>(`/api/projects/${projectId}/runtime/start`, { method: 'POST' }).then((r) => r.status),
  chooseRuntime: (projectId: number, choice: RuntimeKind) =>
    getJson<{ status: RuntimeStatus }>(`/api/projects/${projectId}/runtime/choice`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choice }),
    }).then((r) => r.status),
};

/** Mirrors SigninSettingsValues in src/server/auth/signin-settings.ts. */
export interface SigninSettingsValues {
  lifetimeHours: number;
  eveningTime: string;
  morningTime: string;
  timeZone: string;
  checkIntervalMinutes: number;
}

export interface SigninCheckOutcome {
  runtimeId: string;
  check: string;
  target: string | null;
  status: 'pass' | 'fail' | 'absent' | 'error';
  detail: string;
  at: string;
}

/** The body of GET /api/settings/signin. */
export interface SigninSnapshot {
  settings: SigninSettingsValues;
  effectiveTimeZone: string;
  systemTimeZone: string;
  lastSignInAt: string | null;
  signInEndsAt: string | null;
  reminder: Alert | null;
  monitor: { running: boolean; lastRunAt: string | null; outcomes: SigninCheckOutcome[] };
}

export type LiveStatus = 'connecting' | 'live' | 'reconnecting';

type EventListener = (e: ServerEvent) => void;

/**
 * One WebSocket to /ws, shared by every subscriber in the page. It reconnects
 * after a drop, and each reconnect sends a fresh "hello" event, so pages that
 * reload on "hello" catch up on anything they missed.
 */
const hub = {
  socket: null as WebSocket | null,
  retry: null as ReturnType<typeof setTimeout> | null,
  listeners: new Set<EventListener>(),
  statusListeners: new Set<() => void>(),
  status: 'connecting' as LiveStatus,
};

function setStatus(status: LiveStatus): void {
  if (hub.status === status) return;
  hub.status = status;
  for (const l of [...hub.statusListeners]) l();
}

function connect(): void {
  if (hub.socket || typeof WebSocket === 'undefined') return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${proto}//${location.host}/ws`);
  hub.socket = socket;
  socket.onopen = () => setStatus('live');
  socket.onmessage = (msg) => {
    let event: ServerEvent;
    try {
      event = JSON.parse(String(msg.data)) as ServerEvent;
    } catch {
      return;
    }
    for (const l of [...hub.listeners]) {
      try {
        l(event);
      } catch {
        // One faulty listener must not stop the others.
      }
    }
  };
  socket.onclose = () => {
    // A socket closed on purpose may finish closing after a newer one opened.
    if (hub.socket !== socket) return;
    hub.socket = null;
    if (hub.listeners.size === 0) return;
    setStatus('reconnecting');
    hub.retry = setTimeout(() => {
      hub.retry = null;
      connect();
    }, 2000);
  };
}

/** Listens to every server event over the shared /ws connection. Returns a function that stops listening. */
export function subscribeEvents(onEvent: EventListener): () => void {
  hub.listeners.add(onEvent);
  connect();
  return () => {
    hub.listeners.delete(onEvent);
    if (hub.listeners.size === 0) {
      // Close a little later, so a page change that unsubscribes and
      // subscribes again keeps the same connection.
      setTimeout(() => {
        if (hub.listeners.size > 0) return;
        if (hub.retry) clearTimeout(hub.retry);
        hub.retry = null;
        hub.socket?.close();
        hub.socket = null;
      }, 1000);
    }
  };
}

export function subscribeLiveStatus(cb: () => void): () => void {
  hub.statusListeners.add(cb);
  return () => {
    hub.statusListeners.delete(cb);
  };
}

export function liveStatus(): LiveStatus {
  return hub.status;
}
