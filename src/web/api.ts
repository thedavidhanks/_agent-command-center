// Browser helpers for the ACC API and the /ws event stream.
import type { ServerEvent } from '../shared/events';
import type { IndexStatus, Project, SearchResult } from '../shared/types';

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url} failed with ${res.status}`);
  return (await res.json()) as T;
}

export const api = {
  projects: () => getJson<{ projects: Project[] }>('/api/projects').then((r) => r.projects),
  search: (q: string) =>
    getJson<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}`).then((r) => r.results),
  indexStatus: () => getJson<IndexStatus>('/api/index'),
  reindex: () => getJson<{ started: boolean }>('/api/index', { method: 'POST' }),
};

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
