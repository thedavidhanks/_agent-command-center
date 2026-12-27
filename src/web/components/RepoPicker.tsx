// The repos that one version control account can clone (Phase 8 spec section 2,
// item 17). Dave filters the list by name and picks one. The value is the
// repo's clone URL. The parent gives each account its own `key`, so one
// account's list never shows under another account.
import { useEffect, useId, useState } from 'react';
import type { AccountRepoList } from '../../shared/add-project';
import { addApi } from '../add-api';
import { filterRepos } from '../lib/accounts-logic';

export function RepoPicker({ accountId, value, onChange }: { accountId: string; value: string; onChange: (url: string) => void }) {
  const [list, setList] = useState<AccountRepoList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState('');
  const id = useId();

  useEffect(() => {
    let live = true;
    setError(null);
    setList(null);
    addApi.repos(accountId).then(
      (l) => live && setList(l),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [accountId, attempt]);

  if (error) {
    return (
      <div className="field" data-testid="repo-picker">
        <p role="alert" className="error">
          {error}
        </p>
        <div className="actions">
          <button type="button" className="btn" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
          <span className="hint">You can also paste the repo&rsquo;s URL.</span>
        </div>
      </div>
    );
  }
  if (!list) {
    return (
      <p className="muted" role="status" data-testid="repo-picker">
        Loading the account&rsquo;s repos…
      </p>
    );
  }
  if (list.repos.length === 0) {
    return (
      <p className="hint" data-testid="repo-picker">
        ACC found no repos in {list.place}. Paste the URL of a repo elsewhere.
      </p>
    );
  }

  const shown = filterRepos(list.repos, filter, value);
  const matches = filterRepos(list.repos, filter, '').length;
  return (
    <div className="field" data-testid="repo-picker">
      <label htmlFor={`${id}-f`}>Filter repos</label>
      <input id={`${id}-f`} type="search" value={filter} onChange={(e) => setFilter(e.target.value)} autoComplete="off" spellCheck={false} />
      <label htmlFor={`${id}-r`}>Repos in this account</label>
      <select id={`${id}-r`} className="repo-list" size={8} value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={`${id}-h`}>
        {shown.map((r) => (
          <option key={r.url} value={r.url}>
            {r.name}
            {r.isPrivate === false ? ' (public)' : ''}
          </option>
        ))}
      </select>
      <p className="hint" id={`${id}-h`} role="status">
        {filter.trim() ? `${matches} of ${list.repos.length} repos match.` : `${list.repos.length} ${list.repos.length === 1 ? 'repo' : 'repos'} in ${list.place}.`}
        {list.truncated ? ' The account has more repos than ACC lists. Paste the URL of one that is missing.' : ' Paste a URL for a repo elsewhere.'}
      </p>
    </div>
  );
}
