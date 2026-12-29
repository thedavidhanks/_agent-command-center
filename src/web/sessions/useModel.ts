// The model of the conversation in the chat panel (spec section 6.20, item
// 11a). A change goes out at once, and a message waits for it.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Conversation } from '../../shared/sessions';
import { sessionsApi } from './api';

export interface ModelControl {
  /** The model to show, or null when only the project's container can tell. */
  model: string | null;
  /** The model that Dave picked for a conversation that has not started. */
  draft: string | null;
  busy: boolean;
  /** Why the model is not the one that Dave chose, or null. */
  notice: string | null;
  choose: (model: string) => void;
  /** Waits for a change on its way. */
  flush: () => Promise<void>;
}

export function useModel(conversation: Conversation | null, defaultModel: string | null, onChanged: (c: Conversation) => void): ModelControl {
  const id = conversation?.id ?? null;
  const [draft, setDraft] = useState<string | null>(null);
  const [wanted, setWanted] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef<Promise<void>>(Promise.resolve());
  const shownId = useRef(id);
  shownId.current = id;

  useEffect(
    () => () => {
      setWanted(null);
      setNotice(null);
      setDraft(null);
    },
    [id],
  );

  const choose = useCallback(
    (model: string) => {
      setNotice(null);
      if (id === null) {
        setDraft(model);
        return;
      }
      setWanted(model);
      inFlight.current = inFlight.current.then(async () => {
        let problem: string | null = null;
        try {
          const r = await sessionsApi.setModel(id, model);
          onChanged(r.conversation);
          problem = r.notice;
        } catch (e) {
          problem = `ACC could not change the model: ${(e as Error).message}`;
        }
        if (shownId.current !== id) return;
        setWanted((cur) => (cur === model ? null : cur));
        setNotice(problem);
      });
    },
    [id, onChanged],
  );

  return {
    model: wanted ?? conversation?.model ?? draft ?? defaultModel,
    draft,
    busy: wanted !== null,
    notice,
    choose,
    flush: useCallback(() => inFlight.current, []),
  };
}
