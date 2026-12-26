// The form that adds or edits one account (Phase 8 spec section 5.3).
// Settings, the setup screen, and the "Add an account" choice in the pickers
// share it. A token field starts empty and clears after a save.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { KIND_NAMES, LABEL_MAX, type AccountKind, type AccountPrefill, type AccountResult, type AccountView } from '../../shared/account-model';
import { accountsApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { ACCOUNT_FIELDS, draftFromAccount, draftFromPrefill, draftProblems, emptyDraft, kindPhrase, toInput, toPatch, type AccountField } from '../lib/accounts-logic';
import { prefillText } from '../lib/setup-logic';

export function AccountForm({
  kind,
  account = null,
  prefill = null,
  start = null,
  nested = false,
  autoFocus = false,
  onSaved,
  onCancel,
}: {
  kind: AccountKind;
  /** The account to edit. Without it, the form adds a new one. */
  account?: AccountView | null;
  prefill?: AccountPrefill | null;
  /** First values of a new account, such as the owner in a clone URL. */
  start?: Record<string, string> | null;
  /** True inside another form. HTML has no nested forms, so Enter is then handled here. */
  nested?: boolean;
  autoFocus?: boolean;
  onSaved: (account: AccountView) => void;
  onCancel?: () => void;
}) {
  const { accounts, apply } = useAccounts();
  const [draft, setDraft] = useState(() => (account ? draftFromAccount(account) : prefill ? draftFromPrefill(prefill) : { ...emptyDraft(kind), ...start }));
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLElement | null>(null);
  const id = useId();

  useEffect(() => {
    if (autoFocus) root.current?.querySelector('input')?.focus();
  }, [autoFocus]);

  const problems = draftProblems(kind, draft, { editing: account, accounts: accounts ?? [] });
  const verb = account ? 'Save' : prefill ? 'Confirm and add' : 'Add';

  const save = async () => {
    setTried(true);
    setError(null);
    const first = Object.keys(problems)[0];
    if (first) {
      document.getElementById(`${id}-${first}`)?.focus();
      return;
    }
    setBusy(true);
    try {
      let r: AccountResult = account ? await accountsApi.update(account.id, toPatch(account, draft)) : await accountsApi.create(toInput(kind, draft));
      // The token field clears at once. ACC never shows a saved token again.
      setDraft((d) => ('token' in d ? { ...d, token: '' } : d));
      if (r.account.secretConfigured && !r.account.lastCheck) r = { ...r, ...(await accountsApi.check(r.account.id).catch(() => ({}))) };
      apply(r);
      onSaved(r.account);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const field = (f: AccountField) => {
    const problem = tried ? problems[f.name] : undefined;
    const keepsToken = f.name === 'token' && account !== null;
    const hint = keepsToken ? 'Leave the field empty to keep the saved token.' : f.hint;
    return (
      <div className={`field${f.wide ? ' form-grid-wide' : ''}`} key={f.name}>
        <label htmlFor={`${id}-${f.name}`}>
          {f.label} {(f.optional || keepsToken) && <span className="optional">optional</span>}
        </label>
        <input
          id={`${id}-${f.name}`}
          type={f.type === 'number' ? 'text' : (f.type ?? 'text')}
          inputMode={f.type === 'number' ? 'numeric' : undefined}
          className={f.mono ? 'mono' : undefined}
          autoComplete="off"
          spellCheck={false}
          value={draft[f.name] ?? ''}
          onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem || hint ? `${id}-${f.name}-hint` : undefined}
        />
        {(problem || hint) && (
          <p className={problem ? 'error' : 'hint'} id={`${id}-${f.name}-hint`}>
            {problem ?? hint}
          </p>
        )}
      </div>
    );
  };

  const body = (
    <>
      {prefill && (
        <p className="prefill-note form-grid-wide">
          <span className="tag tag--accent">{prefillText('private-defaults')}</span>
          <span className="hint">ACC has not saved these values. Check them, then confirm.</span>
        </p>
      )}
      {ACCOUNT_FIELDS[kind].map(field)}
      {field({ name: 'label', label: 'Label', optional: true, hint: `Any name you like, such as Volunteer, up to ${LABEL_MAX} characters.` })}
      <div className="actions form-grid-actions">
        <button type={nested ? 'button' : 'submit'} className="btn btn-primary" disabled={busy} onClick={nested ? () => void save() : undefined}>
          {busy ? 'Saving…' : account ? 'Save the account' : `${verb} the ${KIND_NAMES[kind]} account`}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-quiet" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="error form-grid-wide">
          {error}
        </p>
      )}
    </>
  );

  const name = account ? `Edit ${account.displayName}` : `Add ${kindPhrase(kind)}`;
  const testId = `account-form-${kind}`;
  if (nested) {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || (e.target as HTMLElement).tagName !== 'INPUT') return;
      e.preventDefault();
      if (!busy) void save();
    };
    return (
      <div role="group" aria-label={name} className="form-grid account-form" data-testid={testId} onKeyDown={onKeyDown} ref={(el) => void (root.current = el)}>
        {body}
      </div>
    );
  }
  return (
    <form
      aria-label={name}
      className="form-grid account-form"
      data-testid={testId}
      noValidate
      ref={(el) => void (root.current = el)}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void save();
      }}
    >
      {body}
    </form>
  );
}
