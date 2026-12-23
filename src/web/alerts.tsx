// The "needs you" list, its counts, and the sign-in reminder settings
// (spec sections 6.8, 6.9, and 6.16). A later milestone redesigns every page
// with the impeccable skill, so this stays plain.
import { useCallback, useEffect, useRef, useState } from 'react';
import { countsLabel, tabTitle, type Alert, type AlertCounts, type AlertList } from '../shared/alerts';
import type { ServerEvent } from '../shared/events';
import { api, type SigninSnapshot } from './api';

const EMPTY: AlertList = { needYou: [], later: [], counts: { needYou: 0, later: 0, openFindings: 0 } };

const RELOAD_ON = new Set<ServerEvent['type']>(['alert.raised', 'alert.updated', 'alert.resolved', 'alerts.counts']);

/** Loads the alert list and keeps it fresh from /ws events. */
export function useAlerts(subscribe: (fn: (e: ServerEvent) => void) => () => void) {
  const [list, setList] = useState<AlertList>(EMPTY);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api.alerts().then(
      (l) => {
        setList(l);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  useEffect(() => {
    reload();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribe((e) => {
      if (e.type === 'hello' || RELOAD_ON.has(e.type)) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(reload, 100);
      }
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [reload, subscribe]);

  // The tab title shows the same count as the header (spec section 6.9, item 2).
  useEffect(() => {
    document.title = tabTitle(list.counts.needYou);
  }, [list.counts.needYou]);

  return { list, error, reload };
}

/** "3 need you, 2 later" for the page header (spec section 6.9, items 1 and 10). */
export function AlertCountBadge({ counts }: { counts: AlertCounts }) {
  return (
    <span className="alert-count" aria-live="polite">
      {countsLabel(counts)}
    </span>
  );
}

const KIND_LABEL: Record<Alert['kind'], string> = {
  signin: 'Sign-in',
  signin_reminder: 'Reminder',
  question: 'Question',
  permission: 'Permission',
  runtime_failed: 'Runtime',
  conversation_error: 'Error',
  container_choice: 'Container',
  task_done: 'Done',
};

function waited(since: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

function AlertItem(props: {
  alert: Alert;
  open: boolean;
  onOpen: () => void;
  onLater: () => void;
  onResolve: () => void;
}) {
  const { alert, open } = props;
  const isPrompt = alert.kind === 'question' || alert.kind === 'permission';
  return (
    <li className={`alert alert-${alert.kind}${open ? ' alert-open' : ''}`}>
      <div className="alert-head">
        <span className="badge">{KIND_LABEL[alert.kind]}</span>
        <button type="button" className="link" aria-expanded={open} onClick={props.onOpen}>
          {alert.title}
        </button>
        {alert.meta.source === 'outside' && <span className="badge">started in VS Code</span>}
        {alert.meta.answerInVscode && <span className="badge">answer in VS Code</span>}
        {alert.kind === 'permission' && alert.helpersActive && <span className="badge">helpers working</span>}
        <span className="muted">{waited(alert.createdAt)}</span>
      </div>
      {open && (
        <div className="alert-body">
          {alert.body && <p>{alert.body}</p>}
          {alert.fixCommand && (
            <p>
              Fix: <code>{alert.fixCommand}</code>
              {alert.runtimeId && <span className="muted"> in {alert.runtimeId}</span>}
            </p>
          )}
          <div className="alert-actions">
            {!alert.postponed && (
              <button type="button" onClick={props.onLater}>
                Later
              </button>
            )}
            {isPrompt ? (
              <span className="muted">Answer this prompt on its task page.</span>
            ) : (
              <button type="button" onClick={props.onResolve}>
                Done
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

/** The "needs you" list with its Later group (spec section 6.9). */
export function NeedsYou({ list, reload }: { list: AlertList; reload: () => void }) {
  const [openId, setOpenId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const autoOpened = useRef(false);

  // Open the first alert once, when the list first has one. After that, only
  // Dave and the "next alert" rule open alerts, so a collapsed alert stays closed.
  useEffect(() => {
    if (!autoOpened.current && list.needYou[0]) {
      autoOpened.current = true;
      setOpenId(list.needYou[0].id);
    }
  }, [list]);

  const act = (p: Promise<unknown>) =>
    p.then(
      () => {
        setError(null);
        reload();
      },
      (e: Error) => setError(e.message),
    );

  const openAlert = (a: Alert) => {
    if (openId === a.id) {
      setOpenId(null);
      return;
    }
    setOpenId(a.id);
    act(api.openAlert(a.id));
  };

  // After Dave answers, the next alert opens (spec section 6.9, item 7).
  const goNext = (nextAlertId: number | null) => {
    setOpenId(nextAlertId);
    if (nextAlertId !== null) void api.openAlert(nextAlertId).catch(() => {});
  };

  const later = (a: Alert) =>
    act(api.laterAlert(a.id).then((r) => goNext(r.nextAlertId)));
  const resolve = (a: Alert) =>
    act(api.resolveAlert(a.id).then((r) => goNext(r.nextAlertId)));

  const item = (a: Alert) => (
    <AlertItem
      key={a.id}
      alert={a}
      open={openId === a.id}
      onOpen={() => openAlert(a)}
      onLater={() => later(a)}
      onResolve={() => resolve(a)}
    />
  );

  return (
    <section className="needs-you" aria-label="Needs you">
      <h2>
        Needs you <AlertCountBadge counts={list.counts} />
      </h2>
      {error && <p role="alert" className="error">{error}</p>}
      {list.needYou.length === 0 ? <p className="muted">Nothing needs you right now.</p> : <ul className="alerts">{list.needYou.map(item)}</ul>}
      {list.later.length > 0 && (
        <details className="later">
          <summary>Later ({list.later.length})</summary>
          <ul className="alerts">{list.later.map(item)}</ul>
        </details>
      )}
    </section>
  );
}

/** Sign-in reminder settings (spec sections 6.8 item 6 and 6.16 item 7). */
export function SigninPanel() {
  const [snap, setSnap] = useState<SigninSnapshot | null>(null);
  const [draft, setDraft] = useState({ lifetimeHours: '', eveningTime: '', morningTime: '', timeZone: '' });
  const [message, setMessage] = useState<string | null>(null);

  const apply = useCallback((s: SigninSnapshot) => {
    setSnap(s);
    setDraft({
      lifetimeHours: String(s.settings.lifetimeHours),
      eveningTime: s.settings.eveningTime,
      morningTime: s.settings.morningTime,
      timeZone: s.settings.timeZone,
    });
  }, []);

  useEffect(() => {
    api.signin().then(apply, (e: Error) => setMessage(e.message));
  }, [apply]);

  const run = (p: Promise<SigninSnapshot>, done: string) =>
    p.then(
      (s) => {
        apply(s);
        setMessage(done);
      },
      (e: Error) => setMessage(e.message),
    );

  if (!snap) return null;
  const local = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'unknown');

  return (
    <section className="signin-panel">
      <h2>Sign-in reminders</h2>
      <p>
        Last Google sign-in: {local(snap.lastSignInAt)}. It ends: {local(snap.signInEndsAt)}.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run(
            api.saveSignin({
              lifetimeHours: Number(draft.lifetimeHours),
              eveningTime: draft.eveningTime,
              morningTime: draft.morningTime,
              timeZone: draft.timeZone.trim(),
            }),
            'Saved.',
          );
        }}
      >
        <label>
          Sign-in lifetime (hours){' '}
          <input value={draft.lifetimeHours} inputMode="decimal" size={4} onChange={(e) => setDraft({ ...draft, lifetimeHours: e.target.value })} />
        </label>{' '}
        <label>
          Evening hour <input value={draft.eveningTime} size={5} onChange={(e) => setDraft({ ...draft, eveningTime: e.target.value })} />
        </label>{' '}
        <label>
          Morning hour <input value={draft.morningTime} size={5} onChange={(e) => setDraft({ ...draft, morningTime: e.target.value })} />
        </label>{' '}
        <label>
          Time zone{' '}
          <input
            value={draft.timeZone}
            placeholder={`system: ${snap.systemTimeZone}`}
            onChange={(e) => setDraft({ ...draft, timeZone: e.target.value })}
          />
        </label>{' '}
        <button type="submit">Save</button>
      </form>
      <p>
        <button type="button" onClick={() => run(api.signedIn(), 'Recorded the sign-in time as now.')}>
          I just signed in
        </button>{' '}
        <button type="button" onClick={() => run(api.checkSignins(), 'Checked every running runtime.')}>
          Check sign-ins now
        </button>{' '}
        {message && <span className="muted">{message}</span>}
      </p>
      {snap.monitor.outcomes.length > 0 && (
        <ul className="checks">
          {snap.monitor.outcomes.map((o) => (
            <li key={`${o.runtimeId}|${o.check}|${o.target ?? ''}`}>
              {o.runtimeId}: {o.check}
              {o.target ? ` (${o.target})` : ''} is {o.status}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
