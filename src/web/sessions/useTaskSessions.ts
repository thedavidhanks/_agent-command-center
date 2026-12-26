// Loads a task's conversations, the selected conversation's messages and
// helpers, and the task's open prompts, and keeps them fresh from /ws events
// (spec sections 6.6 and 6.7).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerEvent } from '../../shared/events';
import { subscribeEvents } from '../api';
import { DEFAULT_PERMISSION_MODE } from '../../shared/sessions';
import { mergeMessages } from '../lib/chat-logic';
import type { Conversation, ConversationMessage, HelperUsage, PermissionMode, Prompt } from '../../shared/sessions';
import { sessionsApi } from './api';
import { useMode, type ModeControl } from './useMode';

export type SessionsState = 'loading' | 'ready' | 'error';

const MODES_OF_EVERY_MODEL: PermissionMode[] = [DEFAULT_PERMISSION_MODE, 'plan', 'default'];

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
  /** Reloads the conversation list, such as after a handoff to VS Code. */
  reload: () => void;
  /** Sends a message. Without a selected conversation it creates one. */
  send: (text: string) => Promise<void>;
  startNew: () => void;
  /** The permission mode of the selected conversation, or of the one that the next message starts. */
  mode: ModeControl;
  stop: () => Promise<void>;
  resume: () => Promise<void>;
}

/**
 * Loads a task's conversations. With `taskId` null it loads the project's
 * conversations without a task instead, such as continued host conversations
 * (spec sections 6.15 and 6.16, item 2). `initialId` selects a conversation
 * first, such as the one that a Review link names.
 */
export function useTaskSessions(projectId: number, taskId: number | null, initialId: number | null = null): TaskSessions {
  const [state, setState] = useState<SessionsState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(initialId);
  const [draftNew, setDraftNew] = useState(false);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [helpers, setHelpers] = useState<HelperUsage[]>([]);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  // Auto joins once the server says that the model offers it.
  const [draftModes, setDraftModes] = useState<PermissionMode[]>(MODES_OF_EVERY_MODEL);
  const convIds = useRef<Set<number>>(new Set());

  const fail = useCallback((e: unknown) => {
    setError(`ACC could not load the conversations: ${(e as Error).message}`);
    setState('error');
  }, []);

  const loadConversations = useCallback(
    () =>
      sessionsApi.conversations(taskId === null ? { projectId, taskId: 'none' } : { taskId }).then((list) => {
        const sorted = [...list].sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
        convIds.current = new Set(sorted.map((c) => c.id));
        setConversations(sorted);
        setSelectedId((cur) => (cur !== null && sorted.some((c) => c.id === cur) ? cur : (sorted[0]?.id ?? null)));
        return sorted;
      }),
    [projectId, taskId],
  );

  const reloadPrompts = useCallback(() => {
    sessionsApi.prompts({ projectId, status: 'open' }).then(
      (list) => setPrompts(list.filter((p) => p.conversationId !== null && convIds.current.has(p.conversationId))),
      () => {},
    );
  }, [projectId]);

  useEffect(() => {
    let live = true;
    loadConversations().then(
      () => {
        if (!live) return;
        setState('ready');
        reloadPrompts();
      },
      (e: unknown) => {
        if (live) fail(e);
      },
    );
    return () => {
      live = false;
    };
  }, [loadConversations, reloadPrompts, fail]);

  // The model of the next conversation decides its modes, and a new pin changes the model.
  const loadDraftModes = useCallback(() => {
    sessionsApi.permissionModes(projectId, taskId).then(setDraftModes, () => {});
  }, [projectId, taskId]);
  useEffect(loadDraftModes, [loadDraftModes]);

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
    return subscribeEvents((e: ServerEvent) => {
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
          if (e.data.conversation.taskId === taskId && e.data.conversation.projectId === projectId) void loadConversations();
          break;
        case 'conversation.message':
          if (e.data.conversationId === selectedRef.current) setMessages((list) => mergeMessages(list, [e.data.message]));
          break;
        // A continue or a bring-back stored messages from a Claude record (spec section 6.15).
        case 'conversation.history_imported':
          if (convIds.current.has(e.data.conversationId)) void loadConversations();
          if (e.data.conversationId === selectedRef.current) {
            const id = e.data.conversationId;
            sessionsApi.messages(id).then(
              (m) => {
                if (selectedRef.current === id) setMessages((cur) => mergeMessages(cur, m));
              },
              () => {},
            );
          }
          break;
        case 'conversation.state':
        case 'conversation.helpers':
          if (convIds.current.has(e.data.conversationId)) void loadConversations();
          break;
        case 'task.updated':
        case 'project.updated':
          loadDraftModes();
          break;
        case 'conversation.mode': {
          const { conversationId, permissionMode, permissionModes } = e.data;
          setConversations((list) => list.map((c) => (c.id === conversationId ? { ...c, permissionMode, permissionModes } : c)));
          break;
        }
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
  }, [state, projectId, taskId, loadConversations, reloadPrompts, loadDraftModes]);

  const selected = draftNew ? null : (conversations.find((c) => c.id === selectedId) ?? null);

  const applyMode = useCallback((changed: Conversation) => {
    setConversations((list) => list.map((c) => (c.id === changed.id ? { ...c, permissionMode: changed.permissionMode, permissionModes: changed.permissionModes } : c)));
  }, []);
  const mode = useMode(selected, draftModes, applyMode);

  const send = useCallback(
    async (text: string) => {
      if (selected) {
        await mode.flush();
        const m = await sessionsApi.send(selected.id, text);
        setMessages((list) => mergeMessages(list, [m]));
        return;
      }
      const r = await sessionsApi.create(projectId, { ...(taskId === null ? {} : { taskId }), permissionMode: mode.mode, message: text });
      setDraftNew(false);
      await loadConversations();
      setSelectedId(r.conversation.id);
    },
    [selected, projectId, taskId, loadConversations, mode.flush, mode.mode],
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
    reload: () => void loadConversations().catch(() => {}),
    send,
    startNew: () => setDraftNew(true),
    mode,
    stop: async () => {
      if (selected) await sessionsApi.stop(selected.id);
      await loadConversations();
    },
    resume: async () => {
      await mode.flush();
      if (selected) await sessionsApi.resume(selected.id);
      await loadConversations();
    },
  };
}
