// Phase 3 sections of the settings page (spec section 6.16, item 7): the NAS
// details, key, and connection test (section 6.11, item 5), the Asana tokens
// per account (section 6.10, items 8 to 10), and the GitHub login checks that
// the sign-in monitor reports (section 6.10). Milestone M18 added the split
// login volumes to the GitHub section (section 6.10, item 1a).
import { useCallback, useEffect, useId, useState } from 'react';
import { ASANA_ACCOUNTS, type AsanaAccount, type AsanaAccountStatus, type AsanaWorkspace } from '../../shared/asana';
import type { HostKeyCheckResult, NasKeyStatus, NasSettings, NasTestResult, ScannedHostKey } from '../../shared/creation';
import { api, subscribeEvents, type SigninCheckOutcome } from '../api';
import { CopyButton } from '../components/CopyButton';
import { localTime } from '../lib/format';
import { asanaApi, nasApi } from '../phase3-api';
import { GitHubVolumes } from './AccountSettings';

export type Msg = { text: string; error: boolean } | null;

export function Message({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return (
    <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'}>
      {msg.text}
    </p>
  );
}

// ---- NAS (spec section 6.11, item 5) ---------------------------------------------

export function NasSection() {
  const [settings, setSettings] = useState<NasSettings | null>(null);
  const [draft, setDraft] = useState({ host: '', user: '', port: '', basePath: '' });
  const [key, setKey] = useState<NasKeyStatus | null>(null);
  const [test, setTest] = useState<NasTestResult | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [pinned, setPinned] = useState<ScannedHostKey | null | undefined>(undefined);
  const [hostKeyCheck, setHostKeyCheck] = useState<HostKeyCheckResult | null>(null);
  const id = useId();

  const apply = useCallback((r: { settings: NasSettings; key: NasKeyStatus }) => {
    setSettings(r.settings);
    setKey(r.key);
    setDraft({ host: r.settings.host, user: r.settings.user, port: String(r.settings.port), basePath: r.settings.basePath });
  }, []);

  useEffect(() => {
    nasApi.get().then(apply, (e: Error) => setMsg({ text: e.message, error: true }));
    nasApi.pinnedHostKey().then(setPinned, () => setPinned(null));
  }, [apply]);

  const run = <T,>(p: Promise<T>, ok: (v: T) => string) => {
    setBusy(true);
    p.then(
      (v) => setMsg({ text: ok(v), error: false }),
      (e: Error) => setMsg({ text: e.message, error: true }),
    ).finally(() => setBusy(false));
  };

  const save = () =>
    run(
      nasApi.save({ host: draft.host.trim(), user: draft.user.trim(), port: Number(draft.port), basePath: draft.basePath.trim() }).then((r) => {
        apply(r);
        return r;
      }),
      () => 'ACC saved the NAS details.',
    );

  const generate = (replace: boolean) =>
    run(
      nasApi.generateKey(replace).then((k) => {
        setKey(k);
        setReplacing(false);
        setTest(null);
        return k;
      }),
      () => (replace ? 'ACC replaced the key. Add the new public key to the NAS.' : 'ACC generated the key. Add the public key to the NAS.'),
    );

  const runTest = () => {
    setBusy(true);
    setMsg(null);
    nasApi
      .test()
      .then(setTest, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  const checkHostKey = () => {
    setBusy(true);
    setMsg(null);
    nasApi
      .checkHostKey()
      .then(setHostKeyCheck, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  const trustHostKey = () =>
    run(
      nasApi.trustHostKey().then((r) => {
        setHostKeyCheck(r);
        if (r.pinned) setPinned(r.pinned);
        return r;
      }),
      (r) => r.message,
    );

  const removeHostKey = () =>
    run(
      nasApi.removeHostKey().then(() => {
        setPinned(null);
        setHostKeyCheck(null);
      }),
      () => 'ACC no longer trusts a NAS host key. Check and trust it again before the next NAS action.',
    );

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="nas-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>NAS</h2>
        {key && <span className={`tag tag--${key.exists ? 'ok' : 'warn'}`}>{key.exists ? 'key ready' : 'no key yet'}</span>}
      </div>
      <p className="hint">New projects can use a bare repo on the Synology NAS as their remote. ACC signs in over SSH with its own key.</p>
      {!settings ? (
        <p className="muted">Loading the NAS details…</p>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="field">
            <label htmlFor={`${id}-host`}>Host</label>
            <input id={`${id}-host`} className="mono" value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-user`}>SSH user</label>
            <input id={`${id}-user`} className="mono" value={draft.user} onChange={(e) => setDraft({ ...draft, user: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-port`}>Port</label>
            <input id={`${id}-port`} inputMode="numeric" value={draft.port} onChange={(e) => setDraft({ ...draft, port: e.target.value })} />
          </div>
          <div className="field form-grid-wide">
            <label htmlFor={`${id}-base`}>Base path</label>
            <input id={`${id}-base`} className="mono" value={draft.basePath} onChange={(e) => setDraft({ ...draft, basePath: e.target.value })} />
          </div>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn" disabled={busy}>
              Save the NAS details
            </button>
          </div>
        </form>
      )}

      {key && (
        <div className="subsection" data-testid="nas-key">
          <div className="subsection-head">
            <h3>ACC's SSH key</h3>
            {key.exists && <CopyButton text={key.publicKey ?? ''} label="Copy" what="the public key" />}
          </div>
          {key.exists ? (
            <>
              <pre className="code-block key-block" aria-label="Public key">
                {key.publicKey}
              </pre>
              <p className="hint">
                Fingerprint <code className="code-inline">{key.fingerprint}</code>. Add the public key to <code className="code-inline">~/.ssh/authorized_keys</code> on
                the NAS. The private key stays in ACC's container.
              </p>
              {!replacing ? (
                <div className="actions">
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setReplacing(true)}>
                    Replace the key
                  </button>
                </div>
              ) : (
                <div className="decision">
                  <p>A new key stops the old one from working with ACC. You must add the new public key to the NAS again.</p>
                  <div className="actions">
                    <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => generate(true)}>
                      Replace the key with a new one
                    </button>
                    <button type="button" className="btn btn-sm btn-quiet" onClick={() => setReplacing(false)}>
                      Keep the current key
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="hint">ACC has no key yet. It writes an ed25519 key in its own SSH folder, which survives a rebuild.</p>
              <div className="actions">
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => generate(false)}>
                  Generate the key
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="subsection" data-testid="nas-host-key">
        <div className="subsection-head">
          <h3>Host key</h3>
          <span className={`tag tag--${pinned ? 'ok' : 'warn'}`}>{pinned === undefined ? 'checking…' : pinned ? 'trusted' : 'not trusted yet'}</span>
        </div>
        <p className="hint">
          ACC refuses to sign in to the NAS unless its current host key matches the one Dave trusted here. Checking never trusts a key by itself.
        </p>
        {pinned && (
          <p>
            ACC trusts <code className="code-inline">{pinned.keyType}</code> <code className="code-inline">{pinned.fingerprint}</code>.
          </p>
        )}
        <div className="actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={checkHostKey}>
            Check host key
          </button>
          {pinned && (
            <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={removeHostKey}>
              Remove the trusted key
            </button>
          )}
        </div>
        {hostKeyCheck && (
          <div data-testid="nas-host-key-check">
            <p className={hostKeyCheck.ok ? 'saved-note' : 'error'} role="status">
              <span className={`tag tag--${hostKeyCheck.ok ? 'ok' : 'danger'}`}>{hostKeyCheck.ok ? 'Matches' : hostKeyCheck.status}</span> {hostKeyCheck.message}
            </p>
            {!hostKeyCheck.ok && hostKeyCheck.scanned && (
              <div className="actions">
                <button type="button" className="btn btn-sm" disabled={busy} onClick={trustHostKey}>
                  Trust this key
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="subsection">
        <div className="subsection-head">
          <h3>Connection</h3>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={runTest}>
            Test connection
          </button>
        </div>
        {test ? (
          <div data-testid="nas-test">
            <p className={test.ok ? 'saved-note' : 'error'} role="status">
              <span className={`tag tag--${test.ok ? 'ok' : 'danger'}`}>{test.ok ? 'Passed' : 'Failed'}</span> {test.message}
            </p>
            {test.setupSteps.length > 0 && (
              <>
                <p className="hint">Follow these steps on the Synology, then test again.</p>
                <ol className="setup-steps">
                  {test.setupSteps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              </>
            )}
          </div>
        ) : (
          <p className="hint">The test signs in over SSH and checks git and the base path. It changes nothing on the NAS.</p>
        )}
      </div>
      <Message msg={msg} />
    </section>
  );
}

// ---- Asana (spec section 6.10, items 8 to 10) -------------------------------------

function AsanaAccountRow({ status, onChanged }: { status: AsanaAccountStatus; onChanged: () => void }) {
  const [token, setToken] = useState('');
  const [workspaces, setWorkspaces] = useState<AsanaWorkspace[] | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const label = status.account === 'work' ? 'Work' : 'Personal';

  const run = (p: Promise<void>) => {
    setBusy(true);
    p.catch((e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const save = () =>
    run(
      asanaApi.saveToken(status.account, token).then((r) => {
        // The field clears at once. ACC never shows a saved token again.
        setToken('');
        setWorkspaces(r.workspaces.length > 1 ? r.workspaces : null);
        setMsg({
          text: r.account.workspaceGid
            ? `ACC saved the token and uses the workspace ${r.account.workspaceName ?? r.account.workspaceGid}.`
            : 'ACC saved the token. Pick the workspace for this account.',
          error: false,
        });
        onChanged();
      }),
    );

  const test = () =>
    run(
      asanaApi.test(status.account).then((r) => {
        setMsg({ text: r.message, error: !r.ok });
        if (r.ok && r.workspaces.length > 1) setWorkspaces(r.workspaces);
        onChanged();
      }),
    );

  const choose = (gid: string) =>
    run(
      asanaApi.setWorkspace(status.account, gid).then((r) => {
        setMsg({ text: `The ${status.account} account now uses the workspace ${r.account.workspaceName ?? gid}.`, error: false });
        setWorkspaces(null);
        onChanged();
      }),
    );

  const remove = () =>
    run(
      asanaApi.remove(status.account).then(() => {
        setMsg({ text: `ACC removed the ${status.account} token.`, error: false });
        setWorkspaces(null);
        onChanged();
      }),
    );

  return (
    <li className="asana-account" data-testid={`asana-${status.account}`}>
      <div className="subsection-head">
        <h3>{label}</h3>
        <span className={`tag tag--${status.configured ? (status.lastTest && !status.lastTest.ok ? 'danger' : 'ok') : 'neutral'}`}>
          {status.configured ? (status.lastTest && !status.lastTest.ok ? 'token refused' : 'token saved') : 'no token'}
        </span>
      </div>
      {status.configured && (
        <dl className="facts">
          <div className="facts-row">
            <dt>Workspace</dt>
            <dd>{status.workspaceName ?? (status.workspaceGid ? status.workspaceGid : 'Not picked yet')}</dd>
          </div>
          <div className="facts-row">
            <dt>Saved</dt>
            <dd>{localTime(status.savedAt)}</dd>
          </div>
          {status.lastTest && (
            <div className="facts-row">
              <dt>Last test</dt>
              <dd>
                {localTime(status.lastTest.at)}: {status.lastTest.message}
              </dd>
            </div>
          )}
        </dl>
      )}
      {workspaces && (
        <div className="field">
          <label htmlFor={`${id}-ws`}>Workspace for the {status.account} account</label>
          <select id={`${id}-ws`} value={status.workspaceGid ?? ''} onChange={(e) => e.target.value && choose(e.target.value)} disabled={busy}>
            <option value="">Pick a workspace</option>
            {workspaces.map((w) => (
              <option key={w.gid} value={w.gid}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <form
        className="inline-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim()) save();
        }}
      >
        <label htmlFor={`${id}-tok`} className="visually-hidden">
          {label} Asana token
        </label>
        <input
          id={`${id}-tok`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={status.configured ? 'Paste a new token to replace it' : 'Paste a personal access token'}
        />
        <button type="submit" className="btn btn-sm" disabled={busy || !token.trim()}>
          Save the token
        </button>
      </form>
      {status.configured && (
        <div className="actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={test}>
            Test
          </button>
          {!workspaces && (
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              disabled={busy}
              onClick={() =>
                run(
                  asanaApi.test(status.account).then((r) => {
                    if (r.ok) setWorkspaces(r.workspaces);
                    else setMsg({ text: r.message, error: true });
                  }),
                )
              }
            >
              Change the workspace
            </button>
          )}
          <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={remove}>
            Remove the token
          </button>
        </div>
      )}
      <Message msg={msg} />
    </li>
  );
}

export function AsanaSection() {
  const [accounts, setAccounts] = useState<AsanaAccountStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const load = useCallback(() => {
    asanaApi.status().then(setAccounts, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const byAccount = (a: AsanaAccount) => accounts?.find((s) => s.account === a);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="asana-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Asana</h2>
      </div>
      <p className="hint">
        ACC only reads Asana, so the task start form can list your open tasks. Each project uses the workspace of its account. ACC keeps the tokens in a
        file in its data volume and never shows them again.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!accounts ? (
        <p className="muted">Loading the Asana accounts…</p>
      ) : (
        <ul className="asana-accounts">
          {ASANA_ACCOUNTS.map((a) => {
            const s = byAccount(a);
            return s ? <AsanaAccountRow key={a} status={s} onChanged={load} /> : null;
          })}
        </ul>
      )}
    </section>
  );
}

// ---- GitHub accounts (spec section 6.10) -------------------------------------------

const OUTCOME_LABEL: Record<string, string> = { pass: 'Signed in', fail: 'Failed', absent: 'Not installed', error: 'Could not check' };
const OUTCOME_TONE: Record<string, string> = { pass: 'ok', fail: 'danger', absent: 'neutral', error: 'warn' };

export function GitHubSection() {
  const [outcomes, setOutcomes] = useState<SigninCheckOutcome[] | null>(null);
  const id = useId();
  useEffect(() => {
    const load = () => api.signin().then((s) => setOutcomes(s.monitor.outcomes), () => setOutcomes([]));
    load();
    return subscribeEvents((e) => {
      if (e.type === 'signin.recorded' || e.type === 'alerts.counts') load();
    });
  }, []);
  const gh = (outcomes ?? []).filter((o) => o.check === 'gh');
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="github-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>GitHub accounts</h2>
      </div>
      <p className="hint">
        Each ACC container mounts only its project's GitHub login volume, so a work project can't use the personal account. The sign-in monitor checks
        the GitHub login in every running runtime.
      </p>
      {gh.length === 0 ? (
        <p className="hint">No running runtime has reported a GitHub login check yet.</p>
      ) : (
        <ul className="setting-list">
          {gh.map((o) => (
            <li key={`${o.runtimeId}|${o.target ?? ''}`} className="setting-row">
              <div className="setting-main">
                <span className="setting-name">
                  <code className="code-inline">{o.runtimeId}</code> {o.target && <span className="hint">{o.target}</span>}
                </span>
                <span className="hint">{o.detail}</span>
              </div>
              <span className={`tag tag--${OUTCOME_TONE[o.status] ?? 'neutral'}`}>{OUTCOME_LABEL[o.status] ?? o.status}</span>
            </li>
          ))}
        </ul>
      )}
      <GitHubVolumes />
    </section>
  );
}
