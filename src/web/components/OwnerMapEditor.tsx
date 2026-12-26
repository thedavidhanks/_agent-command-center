// The owner map: which account ACC suggests for a repo owner (Phase 8 spec
// section 5.5). Settings and the setup screen share it.
import { useEffect, useId, useState } from 'react';
import { accountsApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { accountName, groupAccounts, ownerMapFrom, ownerRows, type OwnerRow } from '../lib/accounts-logic';

export function OwnerMapEditor({ onSaved }: { onSaved?: (count: number) => void }) {
  const { accounts } = useAccounts();
  const [rows, setRows] = useState<OwnerRow[] | null>(null);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  useEffect(() => {
    accountsApi.ownerMap().then(
      (m) => setRows(ownerRows(m)),
      (e: Error) => setMsg({ text: e.message, error: true }),
    );
  }, []);

  const choices = groupAccounts(accounts ?? []).filter((g) => g.kind === 'github' || g.kind === 'bitbucket').flatMap((g) => g.accounts);
  const set = (i: number, patch: Partial<OwnerRow>) => setRows((rs) => (rs ?? []).map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const save = () => {
    const r = ownerMapFrom(rows ?? []);
    if ('problem' in r) {
      setMsg({ text: r.problem, error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    accountsApi
      .saveOwnerMap(r.map)
      .then(
        (m) => {
          setRows(ownerRows(m));
          setMsg({ text: 'ACC saved the owner map.', error: false });
          onSaved?.(Object.keys(m).length);
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="account-list" data-testid="owner-map">
      <p className="hint">When you add a project, ACC reads the GitHub or Bitbucket owner in its remote and suggests the account that you list here.</p>
      {accounts && choices.length === 0 && <p className="hint">Add a GitHub or Bitbucket account first. The map needs one to point at.</p>}
      {rows && rows.length > 0 && (
        <ul className="target-list">
          {rows.map((r, i) => (
            <li key={i} className="owner-row">
              <label className="visually-hidden" htmlFor={`${id}-o${i}`}>
                Owner {i + 1}
              </label>
              <input id={`${id}-o${i}`} className="mono" value={r.owner} onChange={(e) => set(i, { owner: e.target.value })} placeholder="my-org" maxLength={100} />
              <label className="visually-hidden" htmlFor={`${id}-a${i}`}>
                Account for owner {i + 1}
              </label>
              <select id={`${id}-a${i}`} value={r.accountId} onChange={(e) => set(i, { accountId: e.target.value })}>
                <option value="">Pick an account</option>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountName(a)}
                  </option>
                ))}
                {r.accountId && !choices.some((a) => a.id === r.accountId) && <option value={r.accountId}>An account that ACC removed</option>}
              </select>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove owner ${r.owner || i + 1}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={!rows || choices.length === 0}
          onClick={() => setRows([...(rows ?? []), { owner: '', accountId: choices.length === 1 ? choices[0]!.id : '' }])}
        >
          Add an owner
        </button>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !rows || (choices.length === 0 && rows.length === 0)} onClick={save}>
          Save the owner map
        </button>
      </div>
      <div aria-live="polite">{msg && <p className={msg.error ? 'error' : 'saved-note'}>{msg.text}</p>}</div>
    </div>
  );
}
