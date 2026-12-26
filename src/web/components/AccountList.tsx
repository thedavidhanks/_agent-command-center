// The accounts of one kind, with the forms that the private defaults file
// pre-fills and a form that adds another (Phase 8 spec sections 4.3 and 6).
import { useRef, useState } from 'react';
import { KIND_NAMES, type AccountKind, type AccountPrefill } from '../../shared/account-model';
import { useAccounts } from '../accounts-store';
import { groupAccounts, kindPhrase } from '../lib/accounts-logic';
import { AccountCard } from './AccountCard';
import { AccountForm } from './AccountForm';

export function AccountList({
  kind,
  prefill = [],
  level = 3,
  openWhenEmpty = false,
  setup = false,
}: {
  kind: AccountKind;
  prefill?: AccountPrefill[];
  level?: 3 | 4;
  /** Shows the add form at once when ACC has no account of this kind. */
  openWhenEmpty?: boolean;
  /** The version control step asks for one account. It offers another only once every account here is set up. */
  setup?: boolean;
}) {
  const { accounts, error } = useAccounts();
  const [adding, setAdding] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const list = groupAccounts(accounts ?? []).find((g) => g.kind === kind)!.accounts;
  const mine = prefill.filter((p) => p.kind === kind);
  const inline = openWhenEmpty && list.length === 0 && mine.length === 0;

  const finish = (name: string | null) => {
    setAdding(false);
    setSaved(name);
    requestAnimationFrame(() => addButton.current?.focus());
  };

  if (!accounts) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading the accounts…</p>;
  return (
    <div className="account-list" data-testid={`accounts-${kind}`}>
      {list.length > 0 && (
        <ul className="accounts">
          {list.map((a) => (
            <AccountCard key={a.id} account={a} level={level} setup={setup} />
          ))}
        </ul>
      )}
      <p role="status" className={saved ? 'saved-note' : 'visually-hidden'}>
        {saved ? `ACC added the ${KIND_NAMES[kind]} account ${saved}.` : ''}
      </p>
      {mine.map((p) => (
        <div className="account-new" key={p.key}>
          <AccountForm kind={kind} prefill={p} onSaved={(a) => finish(a.displayName)} />
        </div>
      ))}
      {adding || inline ? (
        <div className="account-new">
          <AccountForm kind={kind} autoFocus={adding} onSaved={(a) => finish(a.displayName)} onCancel={inline ? undefined : () => finish(null)} />
        </div>
      ) : setup && list.some((a) => !a.readyToCheck) ? null : (
        <div className="actions">
          <button
            type="button"
            ref={addButton}
            className="btn btn-sm"
            onClick={() => {
              setSaved(null);
              setAdding(true);
            }}
          >
            Add {list.length + mine.length > 0 ? `another ${KIND_NAMES[kind]} account` : kindPhrase(kind)}
          </button>
        </div>
      )}
    </div>
  );
}
