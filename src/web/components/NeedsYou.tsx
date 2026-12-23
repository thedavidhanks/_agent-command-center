// The "needs you" bay (spec section 6.9). Each alert is a strip. The bay keeps
// the server's order, puts postponed alerts in a Later bay at the bottom, and
// opens the next alert after Dave clears one. Dave can clear the whole queue
// from the keyboard.
import { useCallback, useEffect, useRef, useState } from 'react';
import { countsLabel, type Alert } from '../../shared/alerts';
import type { Project } from '../../shared/types';
import { api } from '../api';
import { useAlerts } from '../alerts-store';
import { waited } from '../lib/format';
import { SHORTCUTS, isTextEntry, optionKey, queueKey, step } from '../lib/keyboard';
import { Link } from '../router';
import type { Prompt } from '../../shared/sessions';
import { alertTerminalSignin } from '../../shared/terminal';
import { alertButtonLabel } from '../lib/terminal-logic';
import { useTerminal } from '../terminal-store';
import { CopyIcon, KeyboardIcon, TerminalIcon } from './icons';
import { PromptById, type PromptHandle } from './PromptAnswer';

export const KIND_LABEL: Record<Alert['kind'], string> = {
  signin: 'Sign-in',
  signin_reminder: 'Reminder',
  question: 'Question',
  permission: 'Permission',
  runtime_failed: 'Runtime',
  conversation_error: 'Error',
  container_choice: 'Container',
  task_done: 'Finished',
};

/** The holder colour of a strip. */
export const KIND_TONE: Record<Alert['kind'], string> = {
  signin: 'signin',
  signin_reminder: 'signin',
  question: 'question',
  permission: 'permission',
  runtime_failed: 'failure',
  conversation_error: 'failure',
  container_choice: 'container',
  task_done: 'done',
};

const isPrompt = (a: Alert) => a.kind === 'question' || a.kind === 'permission';

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm btn-quiet"
      onClick={() =>
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => {},
        )
      }
    >
      <CopyIcon /> {done ? 'Copied' : 'Copy'}
    </button>
  );
}

interface StripProps {
  alert: Alert;
  open: boolean;
  selected: boolean;
  projectName: string | null;
  onToggle: () => void;
  onSelect: () => void;
  onLater: () => void;
  onResolve: () => void;
  onAnswered: (p: Prompt) => void;
  /** ACC cannot answer this prompt alert, so Done dismisses it. */
  dismissable: boolean;
  onAnswerable: (ok: boolean) => void;
  promptHandle: React.Ref<PromptHandle | null>;
  buttonRef: (el: HTMLButtonElement | null) => void;
}

function AlertStrip(props: StripProps) {
  const { alert, open } = props;
  const bodyId = `alert-body-${alert.id}`;
  const terminal = useTerminal();
  // A sign-in alert or reminder opens the browser terminal (spec section 6.8, items 3 and 9).
  const signin = alertTerminalSignin(alert);
  const meta: string[] = [];
  if (props.projectName) meta.push(props.projectName);
  if (alert.runtimeId && alert.kind !== 'question' && alert.kind !== 'permission') meta.push(alert.runtimeId);
  return (
    <li
      className={`strip strip--${KIND_TONE[alert.kind]}${open ? ' is-open' : ''}${props.selected ? ' is-selected' : ''}`}
      data-alert-id={alert.id}
      data-testid="alert-strip"
    >
      <span className="strip-kind">{KIND_LABEL[alert.kind]}</span>
      <button
        type="button"
        ref={props.buttonRef}
        className="strip-main"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={props.onToggle}
        onFocus={props.onSelect}
      >
        <span className="strip-title">{alert.title}</span>
        <span className="strip-meta">
          {meta.map((m) => (
            <span key={m}>{m}</span>
          ))}
          {alert.meta.source === 'outside' && <span className="tag">started in VS Code</span>}
          {alert.meta.answerInVscode && <span className="tag tag--warn">answer in VS Code</span>}
          {alert.kind === 'permission' && alert.helpersActive && <span className="tag">helpers still working</span>}
        </span>
      </button>
      <span className="strip-time" title={`Waiting since ${new Date(alert.createdAt).toLocaleString()}`}>
        {waited(alert.createdAt)}
      </span>
      {open && (
        <div className="strip-body" id={bodyId}>
          {alert.body && <p className="strip-text">{alert.body}</p>}
          {alert.meta.error && alert.meta.error !== alert.body && <pre className="code-block">{alert.meta.error}</pre>}
          {signin && (
            <div className="actions fix-terminal">
              <button
                type="button"
                className="btn btn-sm"
                data-testid="alert-terminal"
                onClick={(e) => terminal.open({ purpose: 'signin-alert', id: String(alert.id) }, { opener: e.currentTarget })}
              >
                <TerminalIcon /> {alertButtonLabel(signin)}
              </button>
            </div>
          )}
          {alert.fixCommand && (
            <div className="fix">
              <span className="prompt-label">{signin ? 'Or run it yourself' : 'Fix it with'}</span>
              <code className="code-inline">{alert.fixCommand}</code>
              <CopyButton text={alert.fixCommand} />
              {alert.meta.runtimes && alert.meta.runtimes.length > 0 && (
                <span className="hint">One sign-in fixes {alert.meta.runtimes.join(', ')}.</span>
              )}
            </div>
          )}
          {isPrompt(alert) && alert.promptId !== null && (
            <PromptById
              promptId={alert.promptId}
              onAnswered={props.onAnswered}
              handle={props.promptHandle}
              onAnswerable={props.onAnswerable}
            />
          )}
          {isPrompt(alert) && alert.promptId === null && (
            <p className="notice">ACC no longer holds this prompt. Answer it where the agent runs, or mark it done.</p>
          )}
          <div className="actions strip-actions">
            {!alert.postponed && (
              <button type="button" className="btn" onClick={props.onLater}>
                Later <kbd>l</kbd>
              </button>
            )}
            {(!isPrompt(alert) || props.dismissable) && (
              <button type="button" className="btn btn-primary" onClick={props.onResolve}>
                Done <kbd>d</kbd>
              </button>
            )}
            {alert.taskId !== null && (
              <Link className="btn btn-quiet" to={`/tasks/${alert.taskId}`}>
                Open the task
              </Link>
            )}
            {alert.taskId === null && alert.projectId !== null && (
              <Link className="btn btn-quiet" to={`/projects/${alert.projectId}`}>
                Open the project
              </Link>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function isField(el: Element | null): boolean {
  if (!el) return false;
  return isTextEntry(el.tagName, el.getAttribute('type'), (el as HTMLElement).isContentEditable);
}

export function NeedsYou({ projects }: { projects: Map<number, Project> }) {
  const { list, loaded, reload } = useAlerts();
  const [openId, setOpenId] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const autoOpened = useRef(false);
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const promptHandle = useRef<PromptHandle | null>(null);
  const bay = useRef<HTMLElement>(null);
  // Prompt alerts that ACC cannot answer here. Done dismisses them with force.
  const [unanswerable, setUnanswerable] = useState<ReadonlySet<number>>(new Set());
  // Alerts with a Later or Done request in flight. A second press must not send another.
  const busy = useRef(new Set<number>());
  // The strip to focus after React commits the next render.
  const pendingFocus = useRef<number | null>(null);

  const all = [...list.needYou, ...list.later];
  const ids = all.map((a) => a.id);

  // Open the first alert once, when the list first has one. After that only
  // Dave and the "next alert" rule open alerts (spec section 6.9, items 7 and 9).
  useEffect(() => {
    if (!autoOpened.current && list.needYou[0]) {
      autoOpened.current = true;
      setOpenId(list.needYou[0].id);
      setSelectedId(list.needYou[0].id);
    }
  }, [list]);

  // Forget an open or selected alert that left the list.
  useEffect(() => {
    if (openId !== null && !ids.includes(openId)) setOpenId(null);
    if (selectedId !== null && !ids.includes(selectedId)) setSelectedId(null);
  }, [ids.join(','), openId, selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Focus waits for the commit, because the strip may move between lists or
  // arrive in the same reload. Moving lists remounts its button.
  const focusStrip = useCallback((id: number | null) => {
    if (id === null) return;
    const el = buttons.current.get(id);
    if (el && el.isConnected) {
      pendingFocus.current = null;
      el.focus();
    } else pendingFocus.current = id;
  }, []);
  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const el = buttons.current.get(id);
    if (el && el.isConnected) {
      pendingFocus.current = null;
      el.focus();
    }
  });

  const dismissable = (a: Alert) => isPrompt(a) && (a.promptId === null || unanswerable.has(a.id));
  const setAnswerable = (id: number) => (ok: boolean) =>
    setUnanswerable((cur) => {
      if (ok !== cur.has(id)) return cur;
      const next = new Set(cur);
      if (ok) next.delete(id);
      else next.add(id);
      return next;
    });

  const act = (p: Promise<unknown>) =>
    p.then(
      () => setError(null),
      (e: Error) => setError(e.message),
    );

  // After Dave answers, the next alert opens (spec section 6.9, item 7).
  const openNext = (nextId: number | null, keepFocus: boolean) => {
    setOpenId(nextId);
    setSelectedId(nextId);
    if (nextId !== null) {
      void api.openAlert(nextId).catch(() => {});
      // The strip renders after this state change, so focus waits for the commit.
      if (keepFocus) pendingFocus.current = nextId;
    }
  };

  const once = (a: Alert, run: () => Promise<unknown>) => {
    if (busy.current.has(a.id)) return;
    busy.current.add(a.id);
    void act(run()).finally(() => busy.current.delete(a.id));
  };

  const toggle = (a: Alert) => {
    setSelectedId(a.id);
    if (openId === a.id) {
      setOpenId(null);
      return;
    }
    setOpenId(a.id);
    act(
      api
        .openAlert(a.id)
        .then(() => reload())
        .then(() => {
          // Opening a postponed alert moves its strip from Later to the main list.
          if (a.postponed) pendingFocus.current = a.id;
        }),
    );
  };

  const later = (a: Alert) =>
    once(a, () =>
      api.laterAlert(a.id).then(async (r) => {
        await reload();
        openNext(r.nextAlertId, true);
      }),
    );

  const resolve = (a: Alert) =>
    once(a, () =>
      api.resolveAlert(a.id, { force: dismissable(a) }).then(async (r) => {
        await reload();
        openNext(r.nextAlertId, true);
      }),
    );

  const answered = (a: Alert) => async () => {
    const fresh = await reload();
    const next = fresh?.needYou.find((x) => x.id !== a.id) ?? null;
    openNext(next ? next.id : null, true);
  };

  // Keyboard shortcuts for the queue.
  const stateRef = useRef({ all, openId, selectedId });
  stateRef.current = { all, openId, selectedId };
  // The handler is re-added after every render, so it always sees fresh state.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const inField = isField(active);
      const inBay = !!(bay.current && active && bay.current.contains(active));
      // Number keys pick a question option while the bay holds focus.
      const { all: alerts, openId: open, selectedId: sel } = stateRef.current;
      // With nothing focused, as after a page load, the open alert still takes number keys.
      const idle = !active || active === document.body;
      const option = optionKey(e, { inField, inBay: inBay || idle });
      if (option !== null && open !== null) {
        promptHandle.current?.pick(option);
        e.preventDefault();
        return;
      }
      const action = queueKey(e, { inField, inBay });
      if (!action || action === 'search') return;
      const current = alerts.find((x) => x.id === (sel ?? open)) ?? null;
      switch (action) {
        case 'next':
        case 'prev': {
          const id = step(
            alerts.map((x) => x.id),
            sel ?? open,
            action === 'next' ? 1 : -1,
          );
          setSelectedId(id);
          focusStrip(id);
          break;
        }
        case 'toggle':
          if (current) toggle(current);
          break;
        case 'later':
          if (current && !current.postponed) later(current);
          break;
        case 'resolve':
          if (current && (!isPrompt(current) || dismissable(current))) resolve(current);
          break;
        case 'allowOnce':
          if (current && current.id === open) promptHandle.current?.allowOnce();
          break;
        case 'allowAlways':
          if (current && current.id === open) promptHandle.current?.allowAlways();
          break;
        case 'deny':
          if (current && current.id === open) promptHandle.current?.startDeny();
          break;
        case 'help':
          setHelp((h) => !h);
          break;
        case 'escape':
          if (inField && active instanceof HTMLElement && bay.current?.contains(active)) {
            active.blur();
            focusStrip(sel ?? open);
          } else if (help) setHelp(false);
          return;
      }
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const strip = (a: Alert) => (
    <AlertStrip
      key={a.id}
      alert={a}
      open={openId === a.id}
      selected={selectedId === a.id}
      projectName={a.projectId !== null ? (projects.get(a.projectId)?.relPath ?? null) : null}
      onToggle={() => toggle(a)}
      onSelect={() => setSelectedId(a.id)}
      onLater={() => later(a)}
      onResolve={() => resolve(a)}
      onAnswered={answered(a)}
      dismissable={dismissable(a)}
      onAnswerable={setAnswerable(a.id)}
      promptHandle={openId === a.id ? promptHandle : null}
      buttonRef={(el) => {
        if (el) buttons.current.set(a.id, el);
        else buttons.current.delete(a.id);
      }}
    />
  );

  return (
    <section className="bay" id="needs-you" aria-labelledby="needs-you-title" ref={bay}>
      <div className="bay-head">
        <h1 id="needs-you-title" tabIndex={-1}>
          Needs you
        </h1>
        <span className="bay-count" data-testid="bay-count">
          {countsLabel(list.counts)}
        </span>
        <button
          type="button"
          className="btn btn-sm btn-quiet bay-keys"
          aria-expanded={help}
          aria-controls="shortcut-list"
          onClick={() => setHelp((h) => !h)}
        >
          <KeyboardIcon /> Keys <kbd>?</kbd>
        </button>
      </div>
      {help && (
        <div className="shortcuts" id="shortcut-list">
          <p className="hint">These keys work anywhere on this page outside a text field.</p>
          <dl>
            {SHORTCUTS.map((s) => (
              <div key={s.does} className="shortcut">
                <dt>
                  {s.keys.map((k) => (
                    <kbd key={k}>{k}</kbd>
                  ))}
                </dt>
                <dd>{s.does}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!loaded ? (
        <ul className="strips" aria-busy="true">
          <li className="strip strip--skeleton" />
          <li className="strip strip--skeleton" />
        </ul>
      ) : list.needYou.length === 0 ? (
        <div className="bay-empty">
          <p className="bay-empty-title">Nothing needs you right now.</p>
          <p className="hint">
            Agent questions, permission prompts, sign-in problems, and finished tasks appear here as soon as they happen. The tab
            title shows the count too.
          </p>
        </div>
      ) : (
        <ul className="strips" aria-label="Alerts that need you" data-testid="needs-you-list">
          {list.needYou.map(strip)}
        </ul>
      )}
      {list.later.length > 0 && (
        <div className="bay-later">
          <h2 className="bay-later-title">
            Later <span className="bay-count">{list.later.length}</span>
          </h2>
          <p className="hint">ACC does not open these by itself. Opening one moves it back up.</p>
          <ul className="strips strips--later" aria-label="Postponed alerts" data-testid="later-list">
            {list.later.map(strip)}
          </ul>
        </div>
      )}
    </section>
  );
}
