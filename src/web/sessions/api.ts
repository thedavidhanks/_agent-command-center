// The browser's client for the session manager's API (milestone M3, spec
// sections 6.6 and 6.7). Every chat, prompt, and usage panel goes through this
// module. The routes and their bodies are described in docs/build/DEVELOPING.md,
// section "Conversation and prompt API".
import type { Conversation, ConversationMessage, HelperUsage, PermissionMode, Prompt, PromptAnswer } from '../../shared/sessions';

/** A failed call. `status` is the HTTP status, and the message is the server's own error text. */
export class SessionsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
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
  /** `taskId: 'none'` lists the project's conversations without a task (spec section 6.16, item 2). */
  conversations: (filter: { projectId?: number; taskId?: number | 'none'; limit?: number }) =>
    call<{ conversations: Conversation[] }>('GET', `/api/conversations${qs(filter)}`).then((r) => r.conversations),
  conversation: (id: number) => call<{ conversation: Conversation; helpers: HelperUsage[] }>('GET', `/api/conversations/${id}`),
  create: (projectId: number, input: { taskId?: number; title?: string; model?: string; permissionMode?: PermissionMode; message?: string }) =>
    call<{ conversation: Conversation; message: ConversationMessage | null }>('POST', `/api/projects/${projectId}/conversations`, input),
  messages: (id: number, after = 0) =>
    call<{ messages: ConversationMessage[] }>('GET', `/api/conversations/${id}/messages${qs({ after })}`).then((r) => r.messages),
  send: (id: number, text: string) =>
    call<{ message: ConversationMessage }>('POST', `/api/conversations/${id}/messages`, { text }).then((r) => r.message),
  /** The permission modes that a new conversation can start in. */
  permissionModes: (projectId: number, taskId: number | null) =>
    call<{ permissionModes: PermissionMode[] }>('GET', `/api/projects/${projectId}/permission-modes${qs({ taskId: taskId ?? undefined })}`).then((r) => r.permissionModes),
  /** `notice` says why ACC chose another mode, such as when the model has no auto mode. */
  setPermissionMode: (id: number, permissionMode: PermissionMode) =>
    call<{ conversation: Conversation; notice: string | null }>('PUT', `/api/conversations/${id}/permission-mode`, { permissionMode }),
  stop: (id: number) => call<{ conversation: Conversation }>('POST', `/api/conversations/${id}/stop`).then((r) => r.conversation),
  resume: (id: number, text?: string) =>
    call<{ message: ConversationMessage }>('POST', `/api/conversations/${id}/resume`, text ? { text } : {}).then((r) => r.message),

  prompts: (filter: { conversationId?: number; projectId?: number; status?: string } = {}) =>
    call<{ prompts: Prompt[] }>('GET', `/api/prompts${qs(filter)}`).then((r) => r.prompts),
  prompt: (id: number) => call<{ prompt: Prompt }>('GET', `/api/prompts/${id}`).then((r) => r.prompt),
  answer: (id: number, answer: PromptAnswer) =>
    call<{ prompt: Prompt }>('POST', `/api/prompts/${id}/answer`, answer).then((r) => r.prompt),
};
