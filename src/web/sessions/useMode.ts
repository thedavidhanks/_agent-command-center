// The permission mode of the conversation in the chat panel (spec section 6.7,
// item 16). Shift+Tab can pass over several modes in a row. ACC sends only the
// mode where Dave stops, so passing over Auto never turns it on.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_PERMISSION_MODE, FALLBACK_PERMISSION_MODE, type Conversation, type PermissionMode } from '../../shared/sessions';
import { nextMode } from '../lib/permission-mode';
import { sessionsApi } from './api';

const SETTLE_MS = 350;

export interface ModeControl {
  /** The mode to show, which includes a choice that is still on its way. */
  mode: PermissionMode;
  /** The modes that the model offers. */
  modes: readonly PermissionMode[];
  /** Why the mode is not the one that Dave chose, or null. */
  notice: string | null;
  choose: (mode: PermissionMode) => void;
  cycle: () => void;
  /** Sends a choice that still waits. A message must not leave before it. */
  flush: () => Promise<void>;
}

export function useMode(conversation: Conversation | null, draftModes: readonly PermissionMode[], onChanged: (c: Conversation) => void): ModeControl {
  const id = conversation?.id ?? null;
  const [draft, setDraft] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE);
  const [wanted, setWanted] = useState<PermissionMode | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waiting = useRef<(() => Promise<void>) | null>(null);
  const inFlight = useRef<Promise<void>>(Promise.resolve());
  const shownId = useRef(id);
  shownId.current = id;

  const modes = conversation?.permissionModes ?? draftModes;
  const chosen = wanted ?? conversation?.permissionMode ?? draft;
  // A model without Auto shows Accept edits, also for a draft that starts in Auto.
  const mode = modes.includes(chosen) ? chosen : FALLBACK_PERMISSION_MODE;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const send = waiting.current;
    waiting.current = null;
    if (send) inFlight.current = inFlight.current.then(send);
    return inFlight.current;
  }, []);

  const choose = useCallback(
    (next: PermissionMode) => {
      setNotice(null);
      modeRef.current = next;
      if (id === null) {
        setDraft(next);
        return;
      }
      setWanted(next);
      waiting.current = async () => {
        let problem: string | null = null;
        try {
          const r = await sessionsApi.setPermissionMode(id, next);
          onChanged(r.conversation);
          problem = r.notice;
        } catch (e) {
          problem = `ACC could not change the permission mode: ${(e as Error).message}`;
        }
        if (shownId.current !== id) return;
        // A newer choice stays on screen until its own answer arrives.
        if (waiting.current) return;
        setWanted(null);
        setNotice(problem);
      };
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), SETTLE_MS);
    },
    [id, onChanged, flush],
  );

  // Another conversation shows its own mode. A choice for the old one still
  // goes out. A new draft starts in the default mode.
  useEffect(() => {
    return () => {
      void flush();
      setWanted(null);
      setNotice(null);
      setDraft(DEFAULT_PERMISSION_MODE);
    };
  }, [id, flush]);

  return { mode, modes, notice, choose, cycle: useCallback(() => choose(nextMode(modeRef.current, modes)), [choose, modes]), flush };
}
