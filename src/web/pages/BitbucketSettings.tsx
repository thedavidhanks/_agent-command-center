// The Bitbucket section of Settings (milestone M19). Bitbucket is a work host
// only. ACC keeps the API token in a file in its data volume, never in SQLite,
// and no route sends it back. The token field clears after every save.
import { useCallback, useEffect, useId, useState } from 'react';
import type { BitbucketStatus } from '../../shared/bitbucket';
import { bitbucketApi } from '../add-api';
import { localTime } from '../lib/format';
import { Message, type Msg } from './SettingsSections';

export function BitbucketSection() {
  const [status, setStatus] = useState<BitbucketStatus | null>(null);
  const [draft, setDraft] = useState({ email: '', workspace: '', projectKey: '' });
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const adopt = useCallback((s: BitbucketStatus) => {
    setStatus(s);
    setDraft({ email: s.email ?? '', workspace: s.workspace ?? '', projectKey: s.projectKey ?? '' });
  }, []);

  useEffect(() => {
    bitbucketApi.get().then(adopt, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [adopt]);

  const run = (p: Promise<void>) => {
    setBusy(true);
    p.catch((e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const save = () =>
    run(
      bitbucketApi
        .save({
          ...(token.trim() ? { token: token.trim() } : {}),
          email: draft.email.trim(),
          workspace: draft.workspace.trim(),
          projectKey: draft.projectKey.trim() || null,
        })
        .then((s) => {
          // The token field clears at once. ACC never shows a saved token again.
          setToken('');
          adopt(s);
          setMsg({ text: 'ACC saved the Bitbucket settings. Press "Test the connection" to check the token.', error: false });
        }),
    );

  const test = () =>
    run(
      bitbucketApi.test().then(async (r) => {
        setMsg({ text: r.message, error: !r.ok });
        adopt(await bitbucketApi.get());
      }),
    );

  const remove = () =>
    run(
      bitbucketApi.remove().then(async () => {
        setToken('');
        adopt(await bitbucketApi.get());
        setMsg({ text: 'ACC removed the Bitbucket token and settings.', error: false });
      }),
    );

  const refused = Boolean(status?.lastTest && !status.lastTest.ok);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="bitbucket-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Bitbucket</h2>
        {status && (
          <span className={`tag tag--${status.configured ? (refused ? 'danger' : 'ok') : 'neutral'}`}>
            {status.configured ? (refused ? 'token refused' : 'token saved') : 'no token'}
          </span>
        )}
      </div>
      <p className="hint">
        Work projects can use Bitbucket as their origin. ACC creates new repos through the Bitbucket Cloud API, and it clones and pushes over https
        with this token. ACC keeps the token in a file in its data volume and never shows it again.
      </p>
      {status?.configured && (
        <dl className="facts">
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
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="field form-grid-wide">
          <label htmlFor={`${id}-tok`}>API token</label>
          <input
            id={`${id}-tok`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={status?.configured ? 'Paste a new token to replace it' : 'Paste a Bitbucket API token'}
            aria-describedby={`${id}-tok-hint`}
          />
          <p className="hint" id={`${id}-tok-hint`}>
            Leave the field empty to keep the saved token. The token needs the scopes that read the workspace and create and write repos.
          </p>
        </div>
        <div className="field form-grid-wide">
          <label htmlFor={`${id}-email`}>Atlassian account email</label>
          <input
            id={`${id}-email`}
            type="email"
            autoComplete="off"
            value={draft.email}
            onChange={(e) => setDraft({ ...draft, email: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-ws`}>Workspace</label>
          <input
            id={`${id}-ws`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={draft.workspace}
            onChange={(e) => setDraft({ ...draft, workspace: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-key`}>
            Project key <span className="optional">optional</span>
          </label>
          <input
            id={`${id}-key`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={draft.projectKey}
            onChange={(e) => setDraft({ ...draft, projectKey: e.target.value })}
          />
        </div>
        <div className="actions form-grid-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy} data-testid="bitbucket-save">
            Save the Bitbucket settings
          </button>
          {status?.configured && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={test} data-testid="bitbucket-test">
                Test the connection
              </button>
              <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={remove}>
                Remove the token
              </button>
            </>
          )}
        </div>
      </form>
      <Message msg={msg} />
    </section>
  );
}
