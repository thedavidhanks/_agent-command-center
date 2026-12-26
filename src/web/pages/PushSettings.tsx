// The phone push section of Settings (Phase 7, milestone M25, GitHub issue
// #1). Dave chose ntfy on 2026-12-23, because he already reads ntfy on his
// phone. ACC keeps the topic and the access token in a file in its data
// volume, never in SQLite, and no route sends either one back. Both fields
// clear after every save.
import { useCallback, useEffect, useId, useState } from 'react';
import type { PushStatus } from '../../shared/push';
import { pushApi } from '../add-api';
import { localTime } from '../lib/format';
import { Message, type Msg } from '../components/Message';

/** `bare` drops the panel and its heading, for the setup screen's optional step (Phase 8 spec section 4.3, step 3). */
export function PushSection({ bare = false, onStatus }: { bare?: boolean; onStatus?: (s: PushStatus) => void }) {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [draft, setDraft] = useState({ serverUrl: '', delayMinutes: '2', noProjectNames: false, enabled: false });
  const [topic, setTopic] = useState('');
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const adopt = useCallback((s: PushStatus) => {
    setStatus(s);
    setDraft({ serverUrl: s.serverUrl, delayMinutes: String(s.delayMinutes), noProjectNames: s.noProjectNames, enabled: s.enabled });
    onStatus?.(s);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    pushApi.get().then(adopt, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [adopt]);

  const run = (p: Promise<void>) => {
    setBusy(true);
    p.catch((e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const save = () =>
    run(
      pushApi
        .save({
          serverUrl: draft.serverUrl.trim(),
          ...(topic.trim() ? { topic: topic.trim() } : {}),
          ...(token.trim() ? { token: token.trim() } : {}),
          enabled: draft.enabled,
          delayMinutes: Number(draft.delayMinutes),
          noProjectNames: draft.noProjectNames,
        })
        .then((s) => {
          // The topic and the token fields clear at once. ACC never shows either again.
          setTopic('');
          setToken('');
          adopt(s);
          setMsg({ text: 'ACC saved the push settings.', error: false });
        }),
    );

  const test = () =>
    run(
      pushApi.test().then(async (r) => {
        setMsg({ text: r.message, error: !r.ok });
        adopt(await pushApi.get());
      }),
    );

  const remove = () =>
    run(
      pushApi.remove().then(async () => {
        setTopic('');
        setToken('');
        adopt(await pushApi.get());
        setMsg({ text: 'ACC removed the push settings.', error: false });
      }),
    );

  const refused = Boolean(status?.lastTest && !status.lastTest.ok);
  const content = (
    <>
      <p className="hint">
        ACC can push a short alert to your phone through ntfy when something needs you. ACC keeps the topic and the access token in a file in its
        data volume and never shows them again. A push never holds file contents, code, prompts, tool input, tokens, or a URL that points at ACC.
      </p>
      {status?.topicConfigured && (
        <dl className="facts">
          <div className="facts-row">
            <dt>Topic</dt>
            <dd className="mono">…{status.topicLast3}</dd>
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
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="field form-grid-wide">
          <label htmlFor={`${id}-url`}>ntfy server</label>
          <input
            id={`${id}-url`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={draft.serverUrl}
            onChange={(e) => setDraft({ ...draft, serverUrl: e.target.value })}
            placeholder="https://ntfy.sh"
          />
          <p className="hint">The default is the hosted ntfy.sh. A self-hosted server works too.</p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-topic`}>Topic</label>
          <input
            id={`${id}-topic`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            aria-describedby={`${id}-topic-hint`}
          />
          <p className="hint" id={`${id}-topic-hint`}>
            {status?.topicConfigured ? 'Type a new topic to replace it.' : 'Pick a topic to subscribe to in the ntfy app.'}
          </p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-tok`}>
            Access token <span className="optional">optional</span>
          </label>
          <input
            id={`${id}-tok`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-describedby={`${id}-tok-hint`}
          />
          <p className="hint" id={`${id}-tok-hint`}>
            {status?.tokenConfigured ? 'Paste a new token to replace it.' : 'Only needed for a protected server.'}
          </p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-delay`}>Push after, in minutes</label>
          <input
            id={`${id}-delay`}
            inputMode="numeric"
            value={draft.delayMinutes}
            onChange={(e) => setDraft({ ...draft, delayMinutes: e.target.value })}
            aria-describedby={`${id}-delay-hint`}
          />
          <p className="hint" id={`${id}-delay-hint`}>0 pushes at once. ACC pushes only when the alert is still open and not postponed after this wait.</p>
        </div>
        <label className="choice form-grid-wide">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
          <span>Push to my phone</span>
        </label>
        <label className="choice form-grid-wide">
          <input type="checkbox" checked={draft.noProjectNames} onChange={(e) => setDraft({ ...draft, noProjectNames: e.target.checked })} />
          <span>Never name the project in a push</span>
        </label>
        <div className="actions form-grid-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy} data-testid="push-save">
            Save the push settings
          </button>
          {status?.topicConfigured && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={test} data-testid="push-test">
                Send a test push
              </button>
              <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={remove}>
                Remove the push settings
              </button>
            </>
          )}
        </div>
      </form>
      <Message msg={msg} />
    </>
  );
  if (bare) return <div className="account-list" data-testid="push-section">{content}</div>;
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="push-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Phone push</h2>
        {status && (
          <span className={`tag tag--${status.topicConfigured ? (refused ? 'danger' : status.enabled ? 'ok' : 'neutral') : 'neutral'}`}>
            {status.topicConfigured ? (refused ? 'last test failed' : status.enabled ? 'on' : 'off') : 'not set up'}
          </span>
        )}
      </div>
      {content}
    </section>
  );
}
