// The "Version control account" and "Asana account" pickers of the Add
// project, New project, and Project settings pages (Phase 8 spec section 5.4,
// item 4). "Add an account" opens the account form in place. On New project the
// picker is required: it has no "None", and the account's kind decides the
// remote (Phase 8 spec section 2, item 15).
import { useId, useRef, useState } from 'react';
import { KIND_NAMES, VC_KINDS, type AccountKind, type RemoteKind, type VcKind } from '../../shared/account-model';
import { useAccounts } from '../accounts-store';
import { accountName, ANY_REMOTE, groupAccounts, vcChoices, vcPickerHint } from '../lib/accounts-logic';
import { AccountCard } from './AccountCard';
import { AccountForm } from './AccountForm';

export function AccountPicker({
  group,
  value,
  onChange,
  remote = ANY_REMOTE,
  suggestedId = null,
  owner = null,
  nested = false,
  hint,
  problem = null,
  required = false,
}: {
  group: 'vc' | 'asana';
  value: string | null;
  onChange: (id: string | null) => void;
  /** What the project's remote needs. It narrows the version-control list. */
  remote?: RemoteKind;
  /** The account that the server suggests from the owner map. */
  suggestedId?: string | null;
  /** The owner in the clone URL. Without an account for it, the picker offers to add one. */
  owner?: string | null;
  /** True inside another form. */
  nested?: boolean;
  /** The server's own sentence on why the picked account no longer fits. It replaces the page's shorter one. */
  problem?: string | null;
  /** Replaces the usual sentence under the picker. */
  hint?: string;
  /** True when the project must have an account, as a new project must. The list then has no "None". */
  required?: boolean;
}) {
  const { accounts, error } = useAccounts();
  const [adding, setAdding] = useState<AccountKind | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const id = useId();
  const vc = group === 'vc';
  const all = accounts ?? [];
  const list = vc ? vcChoices(all, remote) : groupAccounts(all).find((g) => g.kind === 'asana')!.accounts;
  const current = all.find((a) => a.id === value) ?? null;
  const misfit = current && !list.includes(current) ? current : null;
  const suggested = suggestedId ? (list.find((a) => a.id === suggestedId) ?? null) : null;
  const missing = vc && !suggested && !value && owner && (remote.kind === 'github' || remote.kind === 'bitbucket') ? owner : null;
  const fresh = all.find((a) => a.id === created) ?? null;
  const label = vc ? 'Version control account' : 'Asana account';
  const kinds: readonly VcKind[] = remote.kind ? [remote.kind] : VC_KINDS;
  const nameOf = (a: (typeof all)[number]) => (vc ? accountName(a) : a.displayName);
  // A list of more than one kind is grouped by kind, so Dave sees where each account puts the remote.
  const groups = vc ? groupAccounts(list).filter((g) => g.accounts.length > 0) : [];
  const option = (a: (typeof all)[number]) => (
    <option key={a.id} value={a.id}>
      {nameOf(a)}
    </option>
  );

  return (
    <div className="field account-picker" data-testid={`${group}-picker`}>
      <label htmlFor={`${id}-s`}>{label}</label>
      <div className="picker-row-line">
        <select
          id={`${id}-s`}
          ref={select}
          value={value ?? ''}
          disabled={!accounts}
          aria-describedby={`${id}-h`}
          aria-invalid={misfit || problem ? true : undefined}
          onChange={(e) => onChange(e.target.value || null)}
        >
          {required ? (
            value === null && (
              <option value="" disabled>
                {list.length ? 'Pick an account' : 'No account yet'}
              </option>
            )
          ) : (
            <option value="">None</option>
          )}
          {groups.length > 1
            ? groups.map((g) => (
                <optgroup key={g.kind} label={KIND_NAMES[g.kind]}>
                  {g.accounts.map(option)}
                </optgroup>
              ))
            : list.map(option)}
          {misfit && <option value={misfit.id}>{accountName(misfit)}</option>}
        </select>
        <button
          type="button"
          ref={addButton}
          className="btn"
          aria-label={vc ? 'Add an account for version control' : 'Add an account for Asana'}
          aria-expanded={adding !== null}
          disabled={!accounts}
          onClick={() => {
            setCreated(null);
            setAdding(adding ? null : vc ? kinds[0]! : 'asana');
          }}
        >
          Add an account
        </button>
      </div>
      <div id={`${id}-h`}>
        {problem ? (
          <p className="notice" role="status" data-testid="account-problem">
            {problem}
          </p>
        ) : misfit ? (
          <p className="error">
            {accountName(misfit)} doesn&rsquo;t match the project&rsquo;s remote
            {remote.kind ? `, which needs a ${KIND_NAMES[remote.kind]} account` : ''}. Pick another one, or &ldquo;None&rdquo;.
          </p>
        ) : suggested && value === suggested.id ? (
          <p className="hint" data-testid="suggested-account">
            ACC suggests {suggested.displayName}, because of the owner in this remote.
          </p>
        ) : (
          <p className="hint">
            {required && vc && list.length === 0
              ? 'ACC has no version control account yet. Add one: ACC creates the remote with it and commits as it.'
              : hint ?? (vc ? vcPickerHint(remote, list.length) : 'ACC lists this account\u2019s open tasks when you start a task. ACC only reads Asana.')}
          </p>
        )}
      </div>
      {suggested && value !== suggested.id && (
        <p className="hint" data-testid="suggested-account">
          ACC suggests {suggested.displayName}, because of the owner in this remote.{' '}
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => onChange(suggested.id)}>
            Use {suggested.displayName}
          </button>
        </p>
      )}
      {missing && accounts && (
        <p className="hint" data-testid="missing-account">
          No account matches the owner {missing} in this remote. Pick one that can read the repo, or add an account.
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {adding && (
        <div className="account-new" data-testid={`${group}-picker-add`}>
          {vc && kinds.length > 1 && (
            <fieldset className="field">
              <legend>Kind of account</legend>
              <div className="choice-row">
                {kinds.map((k) => (
                  <label key={k} className="choice">
                    <input type="radio" name={`${id}-kind`} checked={adding === k} onChange={() => setAdding(k)} />
                    <span>{KIND_NAMES[k]}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <AccountForm
            key={adding}
            kind={adding}
            nested={nested}
            start={missing && adding === remote.kind ? (adding === 'github' ? { login: missing } : { workspace: missing }) : null}
            onSaved={(a) => {
              setAdding(null);
              setCreated(a.id);
              onChange(a.id);
              requestAnimationFrame(() => select.current?.focus());
            }}
            onCancel={() => {
              setAdding(null);
              requestAnimationFrame(() => addButton.current?.focus());
            }}
          />
        </div>
      )}
      {fresh && (
        <div className="account-new" data-testid={`${group}-picker-created`}>
          <ul className="accounts">
            <AccountCard account={fresh} level={4} compact />
          </ul>
        </div>
      )}
    </div>
  );
}
