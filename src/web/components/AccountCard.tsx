// One saved account with its check and its actions (Phase 8 spec sections 5.2,
// 5.3, and 6). Each kind has its own last step before its check can pass:
//   1. GitHub: fill the account's login volume, or sign in in the terminal.
//   2. Bitbucket: fill the volume that ACC containers read.
//   3. NAS: add ACC's public key to the NAS, and trust the NAS's host key.
//   4. Asana: pick one workspace.
import { useEffect, useId, useRef, useState } from 'react';
import { KIND_NAMES, type AccountFillPreview, type AccountRemovalPreview, type AccountView, type AsanaAccountSettings } from '../../shared/account-model';
import type { HostKeyCheckResult, NasKeyStatus } from '../../shared/creation';
import { accountsApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { accountName, accountReady, accountTag, needsWorkspace, usedByText } from '../lib/accounts-logic';
import { localTime } from '../lib/format';
import { HttpError } from '../phase3-api';
import { Link } from '../router';
import { useTerminal } from '../terminal-store';
import { AccountForm } from './AccountForm';
import { CopyButton } from './CopyButton';
import { TerminalIcon } from './icons';
import { PlanBox } from './PlanBox';

type Plan = { type: 'fill'; preview: AccountFillPreview; stale: boolean } | { type: 'remove'; preview: AccountRemovalPreview; stale: boolean };

/** A failed action as one message. The buttons share it. */
function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (name: string, job: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run };
}

function NasSetup({ account }: { account: AccountView }) {
  const [key, setKey] = useState<NasKeyStatus | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyCheckResult | null>(null);
  const [replacing, setReplacing] = useState(false);
  const { busy, error, run } = useAction();
  const { reload, apply } = useAccounts();
  const [forgetting, setForgetting] = useState(false);
  const [forgotten, setForgotten] = useState(false);
  const readButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // The button takes focus only once the action ends and enables it again.
  useEffect(() => {
    if (busy !== null || !refocus.current) return;
    refocus.current = false;
    readButton.current?.focus();
  }, [busy]);

  useEffect(() => {
    void run('load', async () => setKey(await accountsApi.nasKey(account.id)));
  }, [account.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const generate = (replace: boolean) =>
    run('key', async () => {
      setKey(await accountsApi.generateNasKey(account.id, replace));
      setReplacing(false);
      await reload();
    });
  const scanned = hostKey && !hostKey.ok ? hostKey.scanned : null;

  return (
    <ol className="account-steps" data-testid="nas-setup">
      <li>
        <div className="subsection-head">
          <strong>Add ACC&rsquo;s public key to the NAS</strong>
          {key?.exists && <CopyButton text={key.publicKey ?? ''} label="Copy" what="the public key" />}
        </div>
        {key?.exists ? (
          <>
            <pre className="code-block key-block" aria-label="Public key" tabIndex={0}>
              {key.publicKey}
            </pre>
            <p className="hint">
              Add this line to <code className="code-inline">~/.ssh/authorized_keys</code> on the NAS. The private key stays with ACC, and only this
              account uses it.
            </p>
            {replacing ? (
              <div className="decision">
                <p>A new key stops the old one from working. You must add the new public key to the NAS again.</p>
                <div className="actions">
                  <button type="button" className="btn btn-sm btn-danger" disabled={busy !== null} onClick={() => void generate(true)}>
                    Replace the key with a new one
                  </button>
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setReplacing(false)}>
                    Keep the current key
                  </button>
                </div>
              </div>
            ) : (
              <div className="actions">
                <button type="button" className="btn btn-sm btn-quiet" onClick={() => setReplacing(true)}>
                  Replace the key
                </button>
              </div>
            )}
          </>
        ) : key ? (
          <div className="actions">
            <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void generate(false)}>
              {busy === 'key' ? 'Generating…' : 'Generate the key'}
            </button>
            <span className="hint">ACC writes one new key for this account.</span>
          </div>
        ) : (
          !error && <p className="muted">Reading the key…</p>
        )}
      </li>
      <li>
        <strong>Trust the NAS&rsquo;s host key</strong>
        <p className="hint">ACC refuses to sign in until the NAS shows the key that you trusted here. Reading the key never trusts it.</p>
        <div className="actions">
          <button
            type="button"
            ref={readButton}
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() =>
              void run('scan', async () => {
                setForgotten(false);
                setForgetting(false);
                setHostKey(await accountsApi.hostKey(account.id));
              })
            }
          >
            {busy === 'scan' ? 'Reading…' : 'Read the host key'}
          </button>
          {hostKey?.pinned && !forgetting && (
            <button type="button" className="btn btn-sm btn-quiet" disabled={busy !== null} onClick={() => setForgetting(true)}>
              Forget the trusted key
            </button>
          )}
        </div>
        {forgetting && (
          <div className="decision">
            <p>ACC can&rsquo;t sign in to this NAS until you trust a host key again.</p>
            <div className="actions">
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busy !== null}
                onClick={() =>
                  void run('forget', async () => {
                    apply(await accountsApi.forgetHostKey(account.id));
                    setHostKey(null);
                    setForgetting(false);
                    setForgotten(true);
                    refocus.current = true;
                  })
                }
              >
                Forget the key
              </button>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setForgetting(false)}>
                Keep the key
              </button>
            </div>
          </div>
        )}
        <div aria-live="polite" className="account-live">
          {forgotten && <p className="saved-note">ACC forgot the host key. Read it again to trust the key that the NAS shows now.</p>}
          {hostKey && (
            <p className={hostKey.ok ? 'saved-note' : hostKey.status === 'no-key' ? 'hint' : 'error'}>
              {/* The server's sentence for a new key sends Dave to Settings, and he may be here from the setup screen. */}
              {hostKey.status === 'no-key' && scanned
                ? `ACC trusts no host key for this NAS yet. The NAS shows ${scanned.keyType} ${scanned.fingerprint}. Compare it with the key on the NAS, then trust it here.`
                : hostKey.message}
            </p>
          )}
          {scanned && (
            <div className="actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy !== null}
                onClick={() =>
                  void run('trust', async () => {
                    setHostKey(await accountsApi.trustHostKey(account.id, scanned.fingerprint));
                    await reload();
                  })
                }
              >
                Trust this key
              </button>
            </div>
          )}
        </div>
      </li>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </ol>
  );
}

export function AccountCard({
  account,
  level = 3,
  compact = false,
  setup = false,
}: {
  account: AccountView;
  level?: 3 | 4;
  /** Hides Edit and Remove, for the inline panel of a picker. */
  compact?: boolean;
  /** On the setup screen no project exists yet, so the card leaves out who uses it. */
  setup?: boolean;
}) {
  const { apply, drop, workspaces } = useAccounts();
  const { busy, error, run } = useAction();
  const [editing, setEditing] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A NAS account that is not ready opens its steps. They stay open when a check passes, so nothing moves under Dave.
  const [showKeys, setShowKeys] = useState(!accountReady(account));
  const [picking, setPicking] = useState(false);
  const terminal = useTerminal();
  const opener = useRef<HTMLElement | null>(null);
  const id = useId();
  const tag = accountTag(account);
  const Heading = `h${level}` as 'h3' | 'h4';
  const spaces = workspaces[account.id] ?? null;
  const gid = (account.settings as AsanaAccountSettings | null)?.workspaceGid ?? '';
  const showWorkspaces = account.kind === 'asana' && (picking || needsWorkspace(account));

  const back = () => requestAnimationFrame(() => (opener.current?.isConnected ? opener.current.focus() : undefined));
  const check = () =>
    run('check', async () => {
      setNote(null);
      apply(await accountsApi.check(account.id));
    });

  const open = (type: Plan['type'], from: HTMLElement) => {
    opener.current = from;
    setNote(null);
    void run(type, async () =>
      setPlan(
        type === 'fill'
          ? { type, preview: await accountsApi.fillPreview(account.id), stale: false }
          : { type, preview: await accountsApi.removal(account.id), stale: false },
      ),
    );
  };
  const close = () => {
    setPlan(null);
    back();
  };

  const confirm = () => {
    if (!plan) return;
    void run('confirm', async () => {
      try {
        if (plan.type === 'remove') {
          await accountsApi.remove(account.id, plan.preview.planKey);
          drop(account);
          return;
        }
        let r = await accountsApi.fill(account.id, plan.preview.planKey);
        apply(r);
        close();
        setNote(`ACC filled the volume ${plan.preview.volume}.`);
        r = await accountsApi.check(account.id);
        apply(r);
      } catch (e) {
        // The plan changed after Dave saw it, so ACC did nothing. Show the new plan.
        const fresh = e instanceof HttpError && e.status === 409 ? e.preview<never>() : null;
        if (!fresh) {
          setPlan(null);
          throw e;
        }
        setPlan({ type: plan.type, preview: fresh, stale: true });
      }
    });
  };

  const signIn = (from: HTMLElement) =>
    terminal.open({ purpose: 'github-volume', id: account.id }, { opener: from, onEnd: () => void check() });

  const commit = account.commitName || account.commitEmail ? `Commits as ${[account.commitName, account.commitEmail && `<${account.commitEmail}>`].filter(Boolean).join(' ')}` : null;
  const identifier = account.kind === 'asana' ? (account.identifier ? `Workspace ${account.identifier}` : null) : account.identifier;
  const facts = [identifier !== account.displayName ? identifier : null, commit, setup && account.projects.length === 0 ? null : usedByText(account)].filter((f): f is string => !!f);

  return (
    <li className="account" data-testid="account" aria-labelledby={`${id}-t`}>
      <div className="account-head">
        <Heading id={`${id}-t`}>{account.displayName}</Heading>
        <span className={`tag tag--${busy === 'check' ? 'neutral' : tag.tone}`}>{busy === 'check' ? 'checking' : tag.text}</span>
      </div>
      <p className="account-facts">
        {facts.map((f) => (
          <span key={f}>{f}</span>
        ))}
      </p>
      <div aria-live="polite" className="account-live">
        {note && <p className="saved-note">{note}</p>}
        {account.lastCheck && (
          <p className={account.lastCheck.ok ? 'hint' : 'error'}>
            {account.lastCheck.message} <span className="hint">Checked {localTime(account.lastCheck.at)}.</span>
          </p>
        )}
        {account.kind === 'github' && !account.secretConfigured && (
          <p className="hint">
            {account.canCopyLogin
              ? `Sign in to GitHub as ${account.identifier}, or copy the login that ACC\u2019s shared GitHub login already has.`
              : `Sign in to GitHub as ${account.identifier} to finish this account.`}
          </p>
        )}
      </div>

      {showWorkspaces && (
        <div className="field">
          <label htmlFor={`${id}-ws`}>Asana workspace</label>
          {spaces ? (
            <select
              id={`${id}-ws`}
              className="narrow"
              value={gid}
              disabled={busy !== null}
              onChange={(e) => {
                const workspaceGid = e.target.value;
                if (workspaceGid)
                  void run('workspace', async () => {
                    let r = await accountsApi.update(account.id, { workspaceGid });
                    if (!r.account.lastCheck) r = await accountsApi.check(account.id);
                    apply(r);
                    setPicking(false);
                  });
              }}
            >
              <option value="">Pick a workspace</option>
              {spaces.map((w) => (
                <option key={w.gid} value={w.gid}>
                  {w.name}
                </option>
              ))}
            </select>
          ) : (
            <p className="hint">Press &ldquo;Check now&rdquo; to list the workspaces that the token can see.</p>
          )}
        </div>
      )}

      {account.kind === 'nas' &&
        !editing &&
        (
          <details className="preview-details" open={showKeys} onToggle={(e) => setShowKeys(e.currentTarget.open)}>
            <summary>SSH key and host key</summary>
            <NasSetup account={account} />
          </details>
        )}

      {editing ? (
        <AccountForm
          kind={account.kind}
          account={account}
          autoFocus
          onSaved={() => {
            setEditing(false);
            setNote('ACC saved the account.');
            back();
          }}
          onCancel={() => {
            setEditing(false);
            back();
          }}
        />
      ) : null}

      {plan && (
        <PlanBox
          key={plan.preview.planKey}
          testId={`account-${plan.type}`}
          title={plan.type === 'fill' ? `Fill ${plan.preview.volume}` : `Remove ${accountName(account)}`}
          actions={plan.type === 'remove' && plan.preview.problems.length > 0 ? [] : plan.preview.actions}
          problems={plan.preview.problems}
          warnings={plan.type === 'fill' ? plan.preview.warnings : []}
          problemTitle={plan.type === 'fill' ? 'Fix this before ACC can fill the volume' : 'ACC can\u2019t remove this account yet'}
          staleText={plan.stale ? 'Something changed after you saw the preview, so ACC did nothing. This is the new preview. Check it again before you confirm.' : null}
          confirmLabel={plan.type === 'fill' ? `Confirm: fill ${plan.preview.volume}` : `Confirm: remove ${accountName(account)}`}
          busyLabel={plan.type === 'fill' ? 'Filling…' : 'Removing…'}
          danger={plan.type === 'remove'}
          busy={busy === 'confirm'}
          onConfirm={confirm}
          onCancel={close}
        />
      )}
      {plan?.type === 'remove' && plan.preview.account.projects.length > 0 && (
        <p className="hint">
          Move these projects to another account or to none first:{' '}
          {plan.preview.account.projects.map((p, i) => (
            <span key={p.id}>
              {i > 0 && ', '}
              <Link to={`/projects/${p.id}/settings`}>{p.name}</Link>
            </span>
          ))}
          .
        </p>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {/* The buttons stay mounted while a form or a preview is open, so focus can return to the one that opened it. */}
      <div className="actions" hidden={editing || plan !== null}>
        {account.kind === 'github' && !(setup && accountReady(account)) && (
          <>
            <button type="button" className={`btn btn-sm${account.secretConfigured ? '' : ' btn-primary'}`} disabled={busy !== null} onClick={(e) => signIn(e.currentTarget)}>
              <TerminalIcon /> {account.secretConfigured ? 'Sign in again' : 'Sign in to GitHub'}
            </button>
            {account.canCopyLogin && (
              <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={(e) => open('fill', e.currentTarget)}>
                Copy ACC&rsquo;s shared login…
              </button>
            )}
          </>
        )}
        {account.kind === 'bitbucket' && (
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={(e) => open('fill', e.currentTarget)}>
            Fill the login volume…
          </button>
        )}
        {/* A check can only fail before the account is set up. */}
        {account.readyToCheck && (
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void check()}>
            {busy === 'check' ? 'Checking…' : 'Check now'}
          </button>
        )}
        {account.kind === 'asana' && !showWorkspaces && (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            disabled={busy !== null}
            onClick={() => {
              setPicking(true);
              if (!spaces) void check();
            }}
          >
            Change the workspace
          </button>
        )}
        {!compact && (
          <>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              disabled={busy !== null}
              aria-label={`Edit the label and details of ${account.displayName}`}
              onClick={(e) => {
                opener.current = e.currentTarget;
                setNote(null);
                setEditing(true);
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              disabled={busy !== null}
              aria-label={`Remove ${account.displayName}`}
              onClick={(e) => open('remove', e.currentTarget)}
            >
              Remove
            </button>
          </>
        )}
      </div>
      {compact && !accountReady(account) && (
        <p className="hint">The project can use this {KIND_NAMES[account.kind]} account once its check passes.</p>
      )}
    </li>
  );
}
