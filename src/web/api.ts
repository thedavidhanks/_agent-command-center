// Browser helpers for the ACC API and the /ws event stream.
import type { Alert, AlertCounts, AlertList } from '../shared/alerts';
import type { ServerEvent } from '../shared/events';
import type { IndexStatus, Project, SearchResult } from '../shared/types';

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
  resolveAlert: (id: number) =>
    getJson<{ alert: Alert; nextAlertId: number | null; counts: AlertCounts }>(`/api/alerts/${id}/resolve`, { method: 'POST' }),
  signin: () => getJson<SigninSnapshot>('/api/settings/signin'),
  saveSignin: (patch: Partial<SigninSettingsValues>) =>
    getJson<SigninSnapshot>('/api/settings/signin', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  signedIn: () => getJson<SigninSnapshot>('/api/settings/signin/signed-in', { method: 'POST' }),
  checkSignins: () => getJson<SigninSnapshot>('/api/settings/signin/check', { method: 'POST' }),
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

/** Connects to /ws and reconnects after a drop. Returns a function that disconnects. */
export function subscribeEvents(onEvent: (e: ServerEvent) => void): () => void {
  let socket: WebSocket | null = null;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const connect = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws`);
    socket.onmessage = (msg) => {
      try {
        onEvent(JSON.parse(String(msg.data)) as ServerEvent);
      } catch {
        // Ignore a malformed message.
      }
    };
    socket.onclose = () => {
      if (!stopped) retry = setTimeout(connect, 2000);
    };
  };
  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  };
}
