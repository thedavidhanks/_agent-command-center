// The settings page (spec section 6.16, item 7): the sign-in status and
// reminder hours (section 6.8), the login checks of each running runtime, and
// places for the NAS, the GitHub accounts, and the judge limit.
import { useCallback, useEffect, useId, useState } from 'react';
import { api, subscribeEvents, type SigninSnapshot } from '../api';
import { localTime } from '../lib/format';

const CHECK_LABEL: Record<string, string> = { gcloud: 'Google (gcloud)', gh: 'GitHub', sf: 'Salesforce', bitbucket: 'Bitbucket' };
const OUTCOME_LABEL: Record<string, string> = { pass: 'Signed in', fail: 'Failed', absent: 'Not installed', error: 'Could not check' };
const OUTCOME_TONE: Record<string, string> = { pass: 'ok', fail: 'danger', absent: 'neutral', error: 'warn' };

function SigninSection() {
  const [snap, setSnap] = useState<SigninSnapshot | null>(null);
  const [draft, setDraft] = useState({ lifetimeHours: '', eveningTime: '', morningTime: '', timeZone: '' });
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const apply = useCallback((s: SigninSnapshot, resetDraft = true) => {
    setSnap(s);
    if (resetDraft) {
      setDraft({
        lifetimeHours: String(s.settings.lifetimeHours),
        eveningTime: s.settings.eveningTime,
        morningTime: s.settings.morningTime,
        timeZone: s.settings.timeZone,
      });
    }
  }, []);

  useEffect(() => {
    api.signin().then(apply, (e: Error) => setMessage({ text: e.message, error: true }));
    return subscribeEvents((e) => {
      if (e.type === 'signin.recorded' || e.type === 'alerts.counts') api.signin().then((s) => apply(s, false), () => {});
    });
  }, [apply]);

  const run = (p: Promise<SigninSnapshot>, done: string) => {
    setBusy(true);
    p.then(
      (s) => {
        apply(s);
        setMessage({ text: done, error: false });
      },
      (e: Error) => setMessage({ text: e.message, error: true }),
    ).finally(() => setBusy(false));
  };

  if (!snap) {
    return (
      <section className="panel" aria-labelledby={`${id}-t`}>
        <div className="panel-head">
          <h2 id={`${id}-t`}>Google sign-in</h2>
        </div>
        {message ? <p className="error">{message.text}</p> : <p className="muted">Loading…</p>}
      </section>
    );
  }

  const endsSoon = snap.signInEndsAt !== null && Date.parse(snap.signInEndsAt) - Date.now() < 2 * 3600_000;
  const outcomes = snap.monitor.outcomes;

  return (
    <>
      <section className="panel" aria-labelledby={`${id}-t`} data-testid="signin-status">
        <div className="panel-head">
          <h2 id={`${id}-t`}>Google sign-in</h2>
          {snap.reminder && <span className="tag tag--warn">reminder open</span>}
        </div>
        <dl className="meters">
          <div className="meter">
            <dt>Last sign-in</dt>
            <dd>{localTime(snap.lastSignInAt)}</dd>
          </div>
          <div className="meter">
            <dt>It ends</dt>
            <dd className={endsSoon ? 'is-warn' : ''}>{localTime(snap.signInEndsAt)}</dd>
          </div>
          <div className="meter">
            <dt>Time zone</dt>
            <dd>{snap.effectiveTimeZone}</dd>
          </div>
        </dl>
        {!snap.lastSignInAt && (
          <p className="hint">ACC does not know when you last signed in, so it raises no reminder yet. A passing auth check records the time.</p>
        )}
        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={() => run(api.signedIn(), 'ACC recorded the sign-in time as now.')}>
            I just signed in
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => run(api.checkSignins(), 'ACC checked every running runtime.')}>
            Check sign-ins now
          </button>
        </div>
        {message && (
          <p role={message.error ? 'alert' : 'status'} className={message.error ? 'error' : 'hint'}>
            {message.text}
          </p>
        )}
      </section>

      <section className="panel" aria-labelledby={`${id}-r`}>
        <div className="panel-head">
          <h2 id={`${id}-r`}>Sign-in reminders</h2>
        </div>
        <p className="hint">
          At the evening hour, ACC reminds you to sign in when the sign-in ends before the next morning hour. At the morning hour, it
          checks against the evening hour. A reminder repeats every hour until you sign in.
        </p>
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              api.saveSignin({
                lifetimeHours: Number(draft.lifetimeHours),
                eveningTime: draft.eveningTime,
                morningTime: draft.morningTime,
                timeZone: draft.timeZone.trim(),
              }),
              'ACC saved the reminder settings.',
            );
          }}
        >
          <div className="field">
            <label htmlFor={`${id}-life`}>Sign-in lifetime in hours</label>
            <input id={`${id}-life`} inputMode="decimal" value={draft.lifetimeHours} onChange={(e) => setDraft({ ...draft, lifetimeHours: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-eve`}>Evening hour</label>
            <input id={`${id}-eve`} type="time" value={draft.eveningTime} onChange={(e) => setDraft({ ...draft, eveningTime: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-morn`}>Morning hour</label>
            <input id={`${id}-morn`} type="time" value={draft.morningTime} onChange={(e) => setDraft({ ...draft, morningTime: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-tz`}>Time zone</label>
            <input id={`${id}-tz`} value={draft.timeZone} placeholder={`The container's zone: ${snap.systemTimeZone}`} onChange={(e) => setDraft({ ...draft, timeZone: e.target.value })} />
          </div>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Save reminder settings
            </button>
          </div>
        </form>
      </section>

      <section className="panel" aria-labelledby={`${id}-l`} data-testid="runtime-logins">
        <div className="panel-head">
          <h2 id={`${id}-l`}>Runtime logins</h2>
          <span className="panel-sub">{snap.monitor.lastRunAt ? `Checked ${localTime(snap.monitor.lastRunAt)}` : 'Not checked yet'}</span>
        </div>
        {outcomes.length === 0 ? (
          <p className="hint">No runtime is running, so ACC has no login results yet. ACC checks each running runtime every 15 minutes.</p>
        ) : (
          <table className="table">
            <caption className="visually-hidden">Login checks by runtime</caption>
            <thead>
              <tr>
                <th scope="col">Runtime</th>
                <th scope="col">Login</th>
                <th scope="col">Result</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {outcomes.map((o) => (
                <tr key={`${o.runtimeId}|${o.check}|${o.target ?? ''}`}>
                  <td className="mono">{o.runtimeId}</td>
                  <td>
                    {CHECK_LABEL[o.check] ?? o.check}
                    {o.target && <span className="hint"> {o.target}</span>}
                  </td>
                  <td>
                    <span className={`tag tag--${OUTCOME_TONE[o.status] ?? 'neutral'}`}>{OUTCOME_LABEL[o.status] ?? o.status}</span>
                  </td>
                  <td className="cell-detail">{o.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

function Placeholder({ title, children }: { title: string; children: string }) {
  return (
    <section className="panel panel--placeholder" aria-label={title}>
      <div className="panel-head">
        <h2>{title}</h2>
        <span className="tag">later milestone</span>
      </div>
      <p className="hint">{children}</p>
    </section>
  );
}

export function SettingsPage() {
  return (
    <div className="page page-settings">
      <header className="page-head">
        <div className="page-title">
          <h1>Settings</h1>
        </div>
      </header>
      <div className="settings-grid">
        <div className="settings-main">
          <SigninSection />
        </div>
        <div className="settings-side">
          <Placeholder title="GitHub accounts">
            This section will show whether the personal and work GitHub logins work in each runtime (spec section 6.10).
          </Placeholder>
          <Placeholder title="NAS">This section will hold the Synology NAS details for projects that use it as their git remote.</Placeholder>
          <Placeholder title="Judge runs per day">
            This section will hold the daily limit on judge runs for flagged conversations (spec section 6.19).
          </Placeholder>
        </div>
      </div>
    </div>
  );
}
