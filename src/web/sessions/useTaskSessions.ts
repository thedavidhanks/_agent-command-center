// Loads a task's conversations, the selected conversation's messages and
// helpers, and the task's open prompts, and keeps them fresh from /ws events
// (spec sections 6.6 and 6.7).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerEvent } from '../../shared/events';
import { subscribeEvents } from '../api';
import { mergeMessages } from '../lib/chat-logic';
import { asSessionEvent, sessionsApi, SessionsUnavailableError } from './api';
import type { Conversation, ConversationMessage, HelperUsage, Prompt } from './types';

export type SessionsState = 'loading' | 'ready' | 'unavailable' | 'error';

export interface TaskSessions {
  state: SessionsState;
  error: string | null;
  /** A failed load of the selected conversation's messages. The rest of the panel keeps working. */
  messagesError: string | null;
  conversations: Conversation[];
  selected: Conversation | null;
  select: (id: number) => void;
  messages: ConversationMessage[];
  helpers: HelperUsage[];
  prompts: Prompt[];
  reloadPrompts: () => void;
  /** Sends a message. Without a selected conversation it creates one. */
  send: (text: string) => Promise<void>;
  startNew: () => void;
  stop: () => Promise<void>;
  resume: () => Promise<void>;
}

export function useTaskSessions(projectId: number, taskId: number): TaskSessions {
  const [state, setState] = useState<SessionsState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draftNew, setDraftNew] = useState(false);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [helpers, setHelpers] = useState<HelperUsage[]>([]);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const convIds = useRef<Set<number>>(new Set());

  const fail = useCallback((e: unknown) => {
    if (e instanceof SessionsUnavailableError) setState('unavailable');
    else {
      setError((e as Error).message);
      setState('error');
    }
  }, []);

  const loadConversations = useCallback(
    () =>
      sessionsApi.conversations({ taskId }).then((list) => {
        const sorted = [...list].sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
        convIds.current = new Set(sorted.map((c) => c.id));
        setConversations(sorted);
        setSelectedId((cur) => (cur !== null && sorted.some((c) => c.id === cur) ? cur : (sorted[0]?.id ?? null)));
        return sorted;
      }),
    [taskId],
  );

  const reloadPrompts = useCallback(() => {
    sessionsApi.prompts({ projectId, status: 'open' }).then(
      (list) => setPrompts(list.filter((p) => p.conversationId !== null && convIds.current.has(p.conversationId))),
      () => {},
    );
  }, [projectId]);

  useEffect(() => {
    let live = true;
    sessionsApi.available().then((ok) => {
      if (!live) return;
      if (!ok) {
        setState('unavailable');
        return;
      }
      loadConversations().then(() => {
        if (!live) return;
        setState('ready');
        reloadPrompts();
      }, fail);
    });
    return () => {
      live = false;
    };
  }, [loadConversations, reloadPrompts, fail]);

  // Load the selected conversation's messages and helpers.
  // Live messages that arrive during the fetch merge with its result, so none is lost.
  useEffect(() => {
    setMessages([]);
    setHelpers([]);
    setMessagesError(null);
    if (selectedId === null || state !== 'ready') return;
    let live = true;
    sessionsApi.messages(selectedId).then(
      (m) => {
        if (live) setMessages((cur) => mergeMessages(cur, m));
      },
      (e: Error) => {
        if (live) setMessagesError(`ACC could not load the messages: ${e.message}`);
      },
    );
    sessionsApi.conversation(selectedId).then((r) => live && setHelpers(r.helpers), () => {});
    return () => {
      live = false;
    };
  }, [selectedId, state]);

  // Live updates.
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  useEffect(() => {
    if (state !== 'ready') return;
    return subscribeEvents((raw: ServerEvent) => {
      const e = asSessionEvent(raw);
      switch (e.type) {
        case 'hello':
          void loadConversations().then(reloadPrompts, () => {});
          if (selectedRef.current !== null) {
            const id = selectedRef.current;
            sessionsApi.messages(id).then(
              (m) => {
                if (selectedRef.current === id) setMessages((cur) => mergeMessages(cur, m));
              },
              () => {},
            );
          }
          break;
        case 'conversation.created':
          if (e.data.conversation.taskId === taskId) void loadConversations();
          break;
        case 'conversation.message':
          if (e.data.conversationId === selectedRef.current) setMessages((list) => mergeMessages(list, [e.data.message]));
          break;
        case 'conversation.state':
        case 'conversation.helpers':
          if (convIds.current.has(e.data.conversationId)) void loadConversations();
          break;
        case 'conversation.usage':
          if (convIds.current.has(e.data.conversationId)) {
            setConversations((list) =>
              list.map((c) =>
                c.id === e.data.conversationId ? { ...c, totals: e.data.totals, modelUsage: e.data.modelUsage, activeHelpers: e.data.activeHelpers } : c,
              ),
            );
          }
          break;
        case 'usage.helper':
          if (e.data.usage.conversationId === selectedRef.current) {
            setHelpers((list) => [...list.filter((h) => h.id !== e.data.usage.id), e.data.usage]);
          }
          break;
        case 'prompt.created':
        case 'prompt.updated':
        case 'prompt.answered':
          reloadPrompts();
          break;
      }
    });
  }, [state, taskId, loadConversations, reloadPrompts]);

  const selected = draftNew ? null : (conversations.find((c) => c.id === selectedId) ?? null);

  const send = useCallback(
    async (text: string) => {
      if (selected) {
        const m = await sessionsApi.send(selected.id, text);
        setMessages((list) => mergeMessages(list, [m]));
        return;
      }
      const r = await sessionsApi.create(projectId, { taskId, message: text });
      setDraftNew(false);
      await loadConversations();
      setSelectedId(r.conversation.id);
    },
    [selected, projectId, taskId, loadConversations],
  );

  return {
    state,
    error,
    messagesError,
    conversations,
    selected,
    select: (id) => {
      setDraftNew(false);
      setSelectedId(id);
    },
    messages: selected ? messages : [],
    helpers: selected ? helpers : [],
    prompts,
    reloadPrompts,
    send,
    startNew: () => setDraftNew(true),
    stop: async () => {
      if (selected) await sessionsApi.stop(selected.id);
      await loadConversations();
    },
    resume: async () => {
      if (selected) await sessionsApi.resume(selected.id);
      await loadConversations();
    },
  };
}
