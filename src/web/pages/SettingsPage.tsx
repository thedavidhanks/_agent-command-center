// The settings page (spec section 6.16, item 7, and Phase 8 spec section 6):
// the sign-in status and reminder hours (section 6.8), the login checks of
// each running runtime, the accounts, the outside-session hook installs
// (section 6.7, items 6 to 15), and the judge's daily limit (section 6.19,
// item 12). Milestone M18 added the model IDs, the helper model, and the
// model guidance (section 6.20, items 7, 8, and 10). Milestone M25 added the
// phone push channel through ntfy (GitHub issue #1). While setup is not
// complete, only the sections that a setup step links to show. The About
// section shows the version, the build's commit, and the project counts.
import { useCallback, useEffect, useId, useState } from 'react';
import { api, subscribeEvents, type SigninSnapshot } from '../api';
import type { AboutInfo } from '../../shared/types';
import { CopyButton } from '../components/CopyButton';
import { localTime } from '../lib/format';
import { HookSection, JudgeLimitSection } from './HookSettings';
import { TrialSettingsSection } from './TrialSettings';
import { PushSection } from './PushSettings';
import { AccountsSection, ModelsSection, ProviderSection } from './AccountSettings';
import { TerminalIcon } from '../components/icons';
import { setupPath, signinBlocked } from '../lib/setup-logic';
import { Link, useNavigationCount } from '../router';
import { useSetup } from '../setup-store';
import { useTerminal } from '../terminal-store';

const CHECK_LABEL: Record<string, string> = { gcloud: 'Google (gcloud)', gh: 'GitHub', sf: 'Salesforce', bitbucket: 'Bitbucket' };
const OUTCOME_LABEL: Record<string, string> = { pass: 'Signed in', fail: 'Failed', absent: 'Not installed', error: 'Could not check' };
const OUTCOME_TONE: Record<string, string> = { pass: 'ok', fail: 'danger', absent: 'neutral', error: 'warn' };

function SigninSection() {
  const [snap, setSnap] = useState<SigninSnapshot | null>(null);
  const [draft, setDraft] = useState({ lifetimeHours: '', eveningTime: '', morningTime: '', timeZone: '' });
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const terminal = useTerminal();
  const noTerminal = signinBlocked(useSetup().status);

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
          {/* The browser terminal records the sign-in time itself (spec section 6.8, item 5, milestone M21). */}
          <button
            type="button"
            className="btn btn-primary"
            data-testid="signin-terminal"
            disabled={noTerminal !== null}
            aria-describedby={noTerminal ? `${id}-noterm` : undefined}
            onClick={(e) => terminal.open({ purpose: 'google' }, { opener: e.currentTarget })}
          >
            <TerminalIcon /> Open a terminal to sign in
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => run(api.signedIn(), 'ACC recorded the sign-in time as now.')}>
            I just signed in
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => run(api.checkSignins(), 'ACC checked every running runtime.')}>
            Check sign-ins now
          </button>
        </div>
        {noTerminal && (
          <p className="hint" id={`${id}-noterm`}>
            {noTerminal}
          </p>
        )}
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

/** A date with its year, since a commit can be months old. */
function fullDate(iso: string | null): string {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function AboutSection() {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  useEffect(() => {
    const load = () => api.about().then((a) => { setInfo(a); setError(null); }, (e: Error) => setError(e.message));
    load();
    return subscribeEvents((e) => {
      if (e.type.startsWith('runtime.') || e.type.startsWith('project.')) load();
    });
  }, []);

  return (
    <section className="panel" id="about" aria-labelledby={`${id}-t`} data-testid="about">
      <div className="panel-head">
        <h2 id={`${id}-t`}>About</h2>
        {info && <span className="panel-sub">{info.instance} instance</span>}
      </div>
      {!info ? (
        error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>
      ) : (
        <dl className="meters">
          <div className="meter">
            <dt>Projects added</dt>
            <dd data-testid="about-connected">{info.projects.connected}</dd>
          </div>
          <div className="meter">
            <dt>Projects running</dt>
            <dd data-testid="about-running">{info.projects.running}</dd>
          </div>
          <div className="meter">
            <dt>Version</dt>
            <dd data-testid="about-version">{info.version}</dd>
          </div>
          <div className="meter">
            <dt>Commit</dt>
            <dd data-testid="about-commit">
              {info.commit ? (
                <>
                  <span className="mono" title={info.commit}>{info.commit.slice(0, 7)}</span>{' '}
                  <CopyButton text={info.commit} what="the commit ID" />
                </>
              ) : (
                'unknown'
              )}
            </dd>
          </div>
          <div className="meter">
            <dt>Commit date</dt>
            <dd data-testid="about-commit-date">{fullDate(info.commitDate)}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}

/** Scrolls to the section that a link names, such as /settings#accounts, and moves focus to its heading. */
function useSectionLink() {
  const navigations = useNavigationCount();
  useEffect(() => {
    const section = location.hash ? document.getElementById(location.hash.slice(1)) : null;
    if (!section) return;
    section.scrollIntoView({ block: 'start' });
    const title = section.querySelector('h2');
    title?.setAttribute('tabindex', '-1');
    title?.focus({ preventScroll: true });
  }, [navigations]);
}

export function SettingsPage({ duringSetup = false }: { duringSetup?: boolean }) {
  useSectionLink();
  return (
    <div className="page page-settings">
      <header className="page-head">
        <div className="page-title">
          <h1>Settings</h1>
          <Link to={setupPath()} className="btn btn-sm page-title-tool" data-testid="run-setup">
            {duringSetup ? 'Back to setup' : 'Run setup again'}
          </Link>
        </div>
        {duringSetup && <p className="page-desc">Setup is not finished, so this page shows only the settings that a setup step uses.</p>}
      </header>
      <div className="settings-grid">
        <div className="settings-main">
          <SigninSection />
          {!duringSetup && <HookSection />}
          <AccountsSection />
          <ProviderSection />
          <ModelsSection />
        </div>
        <div className="settings-side">
          <PushSection />
          {!duringSetup && (
            <>
              <JudgeLimitSection />
              <TrialSettingsSection />
            </>
          )}
          <AboutSection />
        </div>
      </div>
    </div>
  );
}
