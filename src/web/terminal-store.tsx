// The page-wide owner of the sign-in terminal (milestone M21). Any part of
// the page can open the terminal with useTerminal().open(). The panel docks
// at the bottom of the window, so it stays open while Dave moves between
// pages and while he reads the alert that opened it.
//
// One terminal is open at a time. Opening another while one still runs asks
// Dave to close the first, because closing ends its command.
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TerminalRequest } from '../shared/terminal';
import { TerminalPanel } from './components/TerminalPanel';
import { phaseIsOver, type TerminalPhase } from './lib/terminal-logic';

export interface OpenTerminalOptions {
  /** The control that opened the terminal. Focus returns to it on close. */
  opener?: HTMLElement | null;
  /** Called once when the session ends, with its last phase. */
  onEnd?: (phase: TerminalPhase) => void;
}

interface TerminalContextValue {
  open(req: TerminalRequest, opts?: OpenTerminalOptions): void;
  close(): void;
  current: TerminalRequest | null;
}

const TerminalContext = createContext<TerminalContextValue>({ open: () => {}, close: () => {}, current: null });

export function useTerminal(): TerminalContextValue {
  return useContext(TerminalContext);
}

interface Active {
  req: TerminalRequest;
  key: number;
  opts: OpenTerminalOptions;
}

export function TerminalProvider({ children }: { children: ReactNode }) {
  const [active, setActiveState] = useState<Active | null>(null);
  const [busyNotice, setBusyNotice] = useState(0);
  const activeRef = useRef<Active | null>(null);
  const phase = useRef<TerminalPhase>({ kind: 'connecting' });
  const seq = useRef(0);
  const ended = useRef(false);

  const setActive = (a: Active | null) => {
    activeRef.current = a;
    setActiveState(a);
  };

  const finish = useCallback(() => {
    const a = activeRef.current;
    if (a && !ended.current) {
      ended.current = true;
      a.opts.onEnd?.(phase.current);
    }
  }, []);

  const open = useCallback(
    (req: TerminalRequest, opts: OpenTerminalOptions = {}) => {
      if (activeRef.current && !phaseIsOver(phase.current)) {
        // The running terminal keeps its command. The panel asks Dave to close it first.
        setBusyNotice((n) => n + 1);
        return;
      }
      finish();
      seq.current += 1;
      phase.current = { kind: 'connecting' };
      ended.current = false;
      setBusyNotice(0);
      setActive({ req, key: seq.current, opts });
    },
    [finish],
  );

  const close = useCallback(() => {
    const opener = activeRef.current?.opts.opener;
    finish();
    setActive(null);
    setBusyNotice(0);
    // Focus returns to the opener once the panel is gone.
    requestAnimationFrame(() => {
      if (opener && opener.isConnected) opener.focus();
      else document.getElementById('main')?.focus();
    });
  }, [finish]);

  const onPhase = useCallback(
    (p: TerminalPhase) => {
      phase.current = p;
      if (phaseIsOver(p)) finish();
    },
    [finish],
  );

  const value = useMemo(() => ({ open, close, current: active?.req ?? null }), [open, close, active]);

  return (
    <TerminalContext.Provider value={value}>
      {children}
      {active && <TerminalPanel key={active.key} request={active.req} onClose={close} onPhase={onPhase} busyNotice={busyNotice} />}
    </TerminalContext.Provider>
  );
}
