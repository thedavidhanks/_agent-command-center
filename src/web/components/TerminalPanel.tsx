// The docked sign-in terminal (milestone M21, spec sections 6.8 items 3 and
// 9, 6.10 item 1a, and 11 item 6).
//
// The panel shows xterm.js over a WebSocket to /api/terminal/ws. The server
// picks the container and the command. The panel states plainly which
// container, user, and account the terminal runs in.
//
// Keyboard: the terminal takes every key, including Tab, because shells use
// it. Escape leaves the terminal and moves focus to the Close button, so the
// keyboard is never trapped. Close ends the command. Milestone M29: while the
// auto-close countdown runs, the command has already ended, so Escape anywhere
// in the panel closes it at once instead of only moving focus, and "Close now"
// sits beside "Keep it open" for the same early exit by mouse or touch.
//
// The panel keeps the output only in xterm's memory. It stores nothing.
import { useEffect, useId, useRef, useState } from 'react';
import type { TerminalInfo, TerminalRequest, TerminalServerMessage } from '../../shared/terminal';
import {
  AUTOCLOSE_SECONDS,
  autoClosesOn,
  countdownAnnouncement,
  countdownLabel,
  keepTail,
  lastHttpsLink,
  nextPhase,
  phaseAfterClose,
  phaseIsOver,
  phaseLabel,
  phaseSentence,
  phaseTone,
  requestTitle,
  terminalUrl,
  type TerminalPhase,
} from '../lib/terminal-logic';
import { TerminalIcon } from './icons';

interface Props {
  request: TerminalRequest;
  onClose: () => void;
  onPhase: (p: TerminalPhase) => void;
  /** Goes up each time Dave tries to open another terminal while this one runs. */
  busyNotice: number;
}

/** xterm needs plain colours. Each foreground keeps at least 4.5:1 against its background. */
const THEMES = {
  light: {
    background: '#fbfcfe',
    foreground: '#1e2433',
    cursor: '#2b55b0',
    cursorAccent: '#fbfcfe',
    selectionBackground: '#c9d8f2',
    selectionForeground: '#1e2433',
    black: '#1e2433',
    red: '#a8231c',
    green: '#1b6532',
    yellow: '#6f5200',
    blue: '#2450a8',
    magenta: '#80339e',
    cyan: '#0a5f68',
    white: '#4e5668',
    brightBlack: '#4e5668',
    brightRed: '#a8231c',
    brightGreen: '#1b6532',
    brightYellow: '#6f5200',
    brightBlue: '#2450a8',
    brightMagenta: '#80339e',
    brightCyan: '#0a5f68',
    brightWhite: '#1e2433',
  },
  dark: {
    background: '#1a1e26',
    foreground: '#e4e8ef',
    cursor: '#8ab4ff',
    cursorAccent: '#1a1e26',
    selectionBackground: '#36486b',
    selectionForeground: '#f4f6fa',
    black: '#a3acbb',
    red: '#ff8f85',
    green: '#7dd892',
    yellow: '#e8c766',
    blue: '#8ab4ff',
    magenta: '#d9aaff',
    cyan: '#72d4dd',
    white: '#e4e8ef',
    brightBlack: '#a3acbb',
    brightRed: '#ffaba3',
    brightGreen: '#9be6ac',
    brightYellow: '#f0d68a',
    brightBlue: '#a9c8ff',
    brightMagenta: '#e4c2ff',
    brightCyan: '#95e0e7',
    brightWhite: '#ffffff',
  },
};

const darkQuery = () => (typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null);

/** Writes the panel's height to --term-dock-live, so a focused control scrolls clear of the panel. */
function useDockHeight(ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const write = () => root.style.setProperty('--term-dock-live', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    write();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(write);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.style.removeProperty('--term-dock-live');
    };
  }, [ref]);
}

export function TerminalPanel({ request, onClose, onPhase, busyNotice }: Props) {
  const id = useId();
  const dock = useRef<HTMLElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const keepOpenButton = useRef<HTMLButtonElement>(null);
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [phase, setPhase] = useState<TerminalPhase>({ kind: 'connecting' });
  const [link, setLink] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const phaseRef = useRef(phase);
  // Set when the countdown starts, while focus was inside the terminal. The
  // "Keep it open" button does not exist yet in that same render, so the move
  // happens once it mounts (see the next effect).
  const focusKeepOpenOnMount = useRef(false);
  useDockHeight(dock);

  // A clean exit (code 0) starts a countdown to close the panel by itself.
  // Any other end, or an error, leaves the panel open so Dave can read it.
  useEffect(() => {
    if (!autoClosesOn(phase)) {
      setSecondsLeft(null);
      return;
    }
    focusKeepOpenOnMount.current = Boolean(screen.current?.contains(document.activeElement));
    setSecondsLeft(AUTOCLOSE_SECONDS);
    // Announced once, through a polite live region that this effect never touches again,
    // so the countdown's later ticks stay silent.
    setAnnouncement(countdownAnnouncement(AUTOCLOSE_SECONDS));
  }, [phase]);

  // Once the command ends, the terminal stops taking input (see the message
  // handler below), so focus left inside it would otherwise go stale for the
  // AUTOCLOSE_SECONDS before the panel vanishes. Moving focus to "Keep it open" puts a
  // keyboard or screen reader user straight onto the one control that matters
  // right now, without making them hunt for it under a short clock. This runs
  // once the button has actually mounted, on the render that follows the one above.
  useEffect(() => {
    if (secondsLeft === AUTOCLOSE_SECONDS && focusKeepOpenOnMount.current) {
      focusKeepOpenOnMount.current = false;
      keepOpenButton.current?.focus();
    }
  }, [secondsLeft]);

  // Ticks the visible countdown once a second, then closes exactly as the Close button does.
  useEffect(() => {
    if (secondsLeft === null) return;
    if (secondsLeft <= 0) {
      onClose();
      return;
    }
    const t = setTimeout(() => setSecondsLeft((s) => (s === null ? null : s - 1)), 1000);
    return () => clearTimeout(t);
  }, [secondsLeft, onClose]);

  const countingDown = secondsLeft !== null;

  // While the countdown runs, the command has already ended and the terminal
  // takes no input, so Escape anywhere in the panel closes it at once through
  // the same onClose the Close button uses, rather than only moving focus.
  // This covers Escape pressed on "Keep it open" or "Close now" themselves,
  // not only inside the terminal screen. Outside the countdown, today's
  // Escape behaviour (move focus to Close, do not close) is untouched below.
  useEffect(() => {
    if (!countingDown) return;
    const el = dock.current;
    if (!el) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        // Stops xterm's own Escape handling on its hidden textarea from also
        // running and moving focus to Close right after onClose unmounts it.
        e.stopPropagation();
        onClose();
      }
    };
    // Capture phase, so this runs before xterm's own keydown handling on its
    // hidden textarea gets a chance to stop the event from bubbling further.
    el.addEventListener('keydown', onKeyDown, { capture: true });
    return () => el.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [countingDown, onClose]);

  // Keep it open removes the row that holds the button Dave just used, which
  // would otherwise drop focus to <body>. Move focus to Close first, the same
  // control Escape already sends focus to, so it never goes missing.
  const keepOpen = () => {
    closeButton.current?.focus();
    setSecondsLeft(null);
  };

  const apply = (next: TerminalPhase) => {
    if (next === phaseRef.current) return;
    phaseRef.current = next;
    setPhase(next);
    onPhase(next);
  };

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let observer: ResizeObserver | null = null;
    let cleanupTheme: (() => void) | null = null;
    let term: import('@xterm/xterm').Terminal | null = null;
    let tail = '';
    const decoder = new TextDecoder();

    (async () => {
      const { Terminal, FitAddon } = await import('./xterm-loader');
      if (disposed || !screen.current) return;
      const media = darkQuery();
      const t = new Terminal({
        fontFamily: "ui-monospace, 'Cascadia Mono', 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
        fontSize: 13,
        lineHeight: 1.15,
        cursorBlink: true,
        scrollback: 2000,
        screenReaderMode: true,
        theme: media?.matches ? THEMES.dark : THEMES.light,
      });
      term = t;
      const onScheme = () => {
        t.options.theme = media?.matches ? THEMES.dark : THEMES.light;
      };
      media?.addEventListener('change', onScheme);
      cleanupTheme = () => media?.removeEventListener('change', onScheme);
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(screen.current);
      try {
        fit.fit();
      } catch {
        // The panel has no size yet. The observer fits it later.
      }
      // Escape leaves the terminal, so the keyboard is never trapped.
      t.attachCustomKeyEventHandler((e) => {
        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
          if (e.type === 'keydown') closeButton.current?.focus();
          return false;
        }
        return true;
      });
      t.focus();

      const socket = new WebSocket(terminalUrl(window.location, request, t.cols, t.rows));
      ws = socket;
      socket.binaryType = 'arraybuffer';
      socket.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          let m: TerminalServerMessage;
          try {
            m = JSON.parse(ev.data) as TerminalServerMessage;
          } catch {
            return;
          }
          if (m.type === 'info') setInfo(m.info);
          const next = nextPhase(phaseRef.current, m);
          apply(next);
          if (phaseIsOver(next)) {
            t.options.disableStdin = true;
            t.options.cursorBlink = false;
          }
          return;
        }
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        t.write(bytes);
        tail = keepTail(tail, decoder.decode(bytes, { stream: true }));
        const found = lastHttpsLink(tail);
        setLink((cur) => (cur === found || !found ? cur : found));
      };
      socket.onclose = () => {
        const next = phaseAfterClose(phaseRef.current);
        apply(next);
        t.options.disableStdin = true;
        t.options.cursorBlink = false;
      };
      t.onData((data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }));
      });
      t.onResize(({ cols, rows }) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resize', cols, rows }));
      });
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => {
          try {
            fit.fit();
          } catch {
            // A hidden panel has no size.
          }
        });
        observer.observe(screen.current);
      }
    })().catch((err: unknown) => {
      if (!disposed) apply({ kind: 'error', message: `The terminal could not load. ${err instanceof Error ? err.message : String(err)}` });
    });

    return () => {
      disposed = true;
      observer?.disconnect();
      cleanupTheme?.();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close(1000);
      term?.dispose();
    };
    // The panel remounts for each request, so the request never changes here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A terminal that never opened shows its reason without an empty screen.
  const neverOpened = phase.kind === 'error' && !info;
  const title = info?.title ?? (neverOpened ? 'The terminal did not open' : requestTitle(request));
  const tone = phaseTone(phase);

  return (
    <section className="term-dock" ref={dock} aria-labelledby={`${id}-t`} data-testid="terminal-panel" data-phase={phase.kind}>
      <div className="term-inner">
        <div className="term-head">
          <TerminalIcon />
          <h2 id={`${id}-t`}>{title}</h2>
          <span className={`tag tag--${tone}`} data-testid="terminal-state">
            {phaseLabel(phase)}
          </span>
          <button type="button" ref={closeButton} className="btn btn-sm term-close" onClick={onClose} data-testid="terminal-close">
            Close the terminal
          </button>
        </div>
        {secondsLeft !== null && (
          <div className="term-autoclose" data-testid="terminal-autoclose">
            <p className="hint" data-testid="terminal-countdown">
              {countdownLabel(secondsLeft)}
            </p>
            <button type="button" ref={keepOpenButton} className="btn btn-sm" onClick={keepOpen} data-testid="terminal-keep-open">
              Keep it open
            </button>
            <button type="button" className="btn btn-sm" onClick={onClose} data-testid="terminal-close-now">
              Close now
            </button>
          </div>
        )}
        <div className="visually-hidden" aria-live="polite" data-testid="terminal-autoclose-announcer">
          {announcement}
        </div>
        {info ? (
          <dl className="facts facts--inline term-facts" data-testid="terminal-facts">
            <div className="facts-row">
              <dt>Container</dt>
              <dd>
                <span className="mono">{info.container}</span>{' '}
                <span className="tag">{info.containerKind === 'throwaway' ? 'throwaway, removed on close' : 'project runtime'}</span>
              </dd>
            </div>
            <div className="facts-row">
              <dt>User</dt>
              <dd className="mono">{info.user}</dd>
            </div>
            <div className="facts-row">
              <dt>Command</dt>
              <dd className="mono">{info.command}</dd>
            </div>
          </dl>
        ) : null}
        {info && (
          <p className="term-account" data-testid="terminal-account">
            {info.account}
          </p>
        )}
        {busyNotice > 0 && (
          <p className="notice" role="alert" data-testid="terminal-busy">
            This terminal is still running. Close it before you open another one, because closing ends its command.
          </p>
        )}
        <div
          className="term-screen"
          ref={screen}
          role="group"
          aria-label="Terminal screen"
          aria-describedby={`${id}-keys`}
          data-testid="terminal-screen"
          hidden={neverOpened}
        />
        <div className="term-foot">
          <p className="hint" id={`${id}-keys`} hidden={neverOpened}>
            The terminal takes every key, including Tab. Press Escape to leave it, and focus moves to the Close button. Closing ends the command.
          </p>
          {link && (
            <p className="term-link" data-testid="terminal-link">
              <a href={link} target="_blank" rel="noopener noreferrer">
                Open the link that the command printed
              </a>{' '}
              <span className="hint mono">{new URL(link).host}</span>
            </p>
          )}
          <p role="status" className={phase.kind === 'error' ? 'error' : 'hint'} data-testid="terminal-status">
            {phaseSentence(phase, info)}
          </p>
        </div>
      </div>
    </section>
  );
}
