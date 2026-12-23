// The browser's client for the session manager's API (milestone M3, spec
// sections 6.6 and 6.7). Every chat, prompt, and usage panel goes through this
// module, so the M3 integration stays a change to this file and types.ts.
//
// Main does not serve these routes yet. A 404 from a route that does not
// exist turns into SessionsUnavailableError, and the panels show an honest
// "sessions are not available yet" state instead of failing.
import type { ServerEvent } from '../../shared/events';
import type { Conversation, ConversationMessage, HelperUsage, Prompt, PromptAnswer, SessionEventMap } from './types';

/** The session manager is not part of this build. */
export class SessionsUnavailableError extends Error {
  constructor() {
    super('Sessions are not available yet.');
  }
}

export class SessionsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * M3 answers a missing conversation or prompt with an error such as
 * "Prompt not found". A route that does not exist answers with Fastify's
 * generic "Not found" body instead.
 */
function isMissingRoute(status: number, body: { error?: unknown; message?: unknown } | null): boolean {
  if (status !== 404) return false;
  const text = typeof body?.error === 'string' ? body.error : '';
  return text === 'Not found' || text === 'Not Found' || (typeof body?.message === 'string' && body.message.startsWith('Route '));
}

let availability: Promise<boolean> | null = null;

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (isMissingRoute(res.status, data)) {
    availability = Promise.resolve(false);
    throw new SessionsUnavailableError();
  }
  if (!res.ok) throw new SessionsApiError(data?.error ?? `${method} ${url} failed with ${res.status}`, res.status);
  return data as T;
}

const qs = (params: Record<string, string | number | undefined>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

export const sessionsApi = {
  /** True when the server has the session manager. The answer is cached for the page's life. */
  available(): Promise<boolean> {
    availability ??= call<{ prompts: Prompt[] }>('GET', '/api/prompts?status=open').then(
      () => true,
      (e: unknown) => (e instanceof SessionsUnavailableError ? false : true),
    );
    return availability;
  },

  conversations: (filter: { projectId?: number; taskId?: number; limit?: number }) =>
    call<{ conversations: Conversation[] }>('GET', `/api/conversations${qs(filter)}`).then((r) => r.conversations),
  conversation: (id: number) => call<{ conversation: Conversation; helpers: HelperUsage[] }>('GET', `/api/conversations/${id}`),
  create: (projectId: number, input: { taskId?: number; title?: string; model?: string; message?: string }) =>
    call<{ conversation: Conversation; message: ConversationMessage | null }>('POST', `/api/projects/${projectId}/conversations`, input),
  messages: (id: number, after = 0) =>
    call<{ messages: ConversationMessage[] }>('GET', `/api/conversations/${id}/messages${qs({ after })}`).then((r) => r.messages),
  send: (id: number, text: string) =>
    call<{ message: ConversationMessage }>('POST', `/api/conversations/${id}/messages`, { text }).then((r) => r.message),
  stop: (id: number) => call<{ conversation: Conversation }>('POST', `/api/conversations/${id}/stop`).then((r) => r.conversation),
  resume: (id: number, text?: string) =>
    call<{ message: ConversationMessage }>('POST', `/api/conversations/${id}/resume`, text ? { text } : {}).then((r) => r.message),

  prompts: (filter: { conversationId?: number; projectId?: number; status?: string } = {}) =>
    call<{ prompts: Prompt[] }>('GET', `/api/prompts${qs(filter)}`).then((r) => r.prompts),
  prompt: (id: number) => call<{ prompt: Prompt }>('GET', `/api/prompts/${id}`).then((r) => r.prompt),
  answer: (id: number, answer: PromptAnswer) =>
    call<{ prompt: Prompt }>('POST', `/api/prompts/${id}/answer`, answer).then((r) => r.prompt),
};

/** A server event, including the session events that main's event map does not list yet. */
export type AnyEvent =
  | ServerEvent
  | { [K in keyof SessionEventMap]: { type: K; at: string; data: SessionEventMap[K] } }[keyof SessionEventMap];

/** Narrows a server event to one of M3's session events. */
export function asSessionEvent(e: ServerEvent): AnyEvent {
  return e as unknown as AnyEvent;
}
