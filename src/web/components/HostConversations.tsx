// The outside conversations of one project (spec section 6.15, items 1 to 4,
// and section 6.16, item 2). Host records and dev container records come
// newest first. Each strip opens in place and says what "Continue in ACC"
// does before Dave confirms. A live conversation answers 409, and the strip
// then warns that continuing would split it into two copies.
import { useCallback, useEffect, useId, useState } from 'react';
import type { HistoryEntry, HistoryList } from '../../shared/history';
import { subscribeEvents } from '../api';
import { localTime, waited } from '../lib/format';
import { continueSentences, entrypointLabel, formatBytes, historyTitle } from '../lib/review-logic';
import { HttpError } from '../phase3-api';
import { historyApi } from '../review-api';
import { Link, navigate } from '../router';

function conversationHref(projectId: number, conversationId: number): string {
  return `/projects/${projectId}?conversation=${conversationId}`;
}

/** Continues an outside conversation in ACC. Home passes `onContinued` to open the new conversation in its own panel. */
export function ContinueForm({
  entry,
  projectId,
  projectName,
  onContinued,
}: {
  entry: HistoryEntry;
  projectId: number;
  projectName: string;
  onContinued?: (conversationId: number) => void;
}) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<{ text: string; reasons: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const go = (confirmLive: boolean) => {
    setBusy(true);
    setError(null);
    historyApi.continue(projectId, entry, { confirmLive, message }).then(
      (r) => (onContinued ? onContinued(r.conversation.id) : navigate(conversationHref(projectId, r.conversation.id))),
      (e: Error) => {
        const body = e instanceof HttpError ? e.body : null;
        if (body?.code === 'live') {
          setLive({ text: e.message, reasons: Array.isArray(body.reasons) ? (body.reasons as string[]) : [] });
        } else if (e instanceof HttpError && typeof body?.conversationId === 'number') {
          setError(`${e.message} Open it from the list of conversations without a task.`);
        } else {
          setError(e.message);
        }
      },
    ).finally(() => setBusy(false));
  };

  return (
    <div className="continue-form">
      <ol className="preview-actions">
        {continueSentences(entry, projectName).map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <div className="field">
        <label htmlFor={`${id}-msg`}>
          First message <span className="optional">optional</span>
        </label>
        <textarea id={`${id}-msg`} rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Send it as soon as the conversation continues." />
      </div>
      {live && (
        <div role="alert" className="notice" data-testid="continue-live">
          <p>{live.text}</p>
          {live.reasons.length > 0 && (
            <ul className="plain-list">
              {live.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        {live ? (
          <button type="button" className="btn btn-danger btn-start" disabled={busy} onClick={() => go(true)} data-testid="continue-anyway">
            Continue anyway and split it into two copies
          </button>
        ) : (
          <button type="button" className="btn btn-primary btn-start" disabled={busy} onClick={() => go(false)} data-testid="continue-go">
            {busy ? 'Continuing…' : entry.source === 'host' ? 'Continue in ACC: copy the record into the runtime' : 'Continue in ACC: resume it in its container'}
          </button>
        )}
      </div>
    </div>
  );
}

function HistoryStrip({ entry, projectId, projectName, open, onToggle }: { entry: HistoryEntry; projectId: number; projectName: string; open: boolean; onToggle: () => void }) {
  const bodyId = `history-${entry.key.replace(/[^A-Za-z0-9_-]/g, '-')}`;
  const where = entrypointLabel(entry.entrypoint);
  return (
    <li className={`strip strip--${entry.source === 'container' ? 'container' : 'history'}${open ? ' is-open' : ''}`} data-testid="history-entry">
      <span className="strip-kind">{entry.source === 'host' ? 'Host' : 'Container'}</span>
      <button type="button" className="strip-main" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="strip-title">{historyTitle(entry)}</span>
        <span className="strip-meta">
          {entry.startedAt && <span>Started {localTime(entry.startedAt)}</span>}
          {where && <span>in {where}</span>}
          {entry.live && <span className="tag tag--warn">live</span>}
          {entry.continuedConversationId !== null && <span className="tag tag--ok">continued in ACC</span>}
          {entry.sharedPath && <span className="tag">shared folder</span>}
        </span>
      </button>
      <span className="strip-time" title={`Changed ${new Date(entry.updatedAt).toLocaleString()}`}>
        {waited(entry.updatedAt)}
      </span>
      {open && (
        <div className="strip-body" id={bodyId}>
          {entry.firstPrompt && (
            <div>
              <span className="prompt-label">First prompt</span>
              <p className="strip-text">{entry.firstPrompt}</p>
            </div>
          )}
          <dl className="facts">
            {entry.cwd && (
              <div className="facts-row">
                <dt>Folder</dt>
                <dd>
                  <code className="code-inline">{entry.cwd}</code>
                </dd>
              </div>
            )}
            <div className="facts-row">
              <dt>Session</dt>
              <dd>
                <code className="code-inline">{entry.sessionId}</code>
              </dd>
            </div>
            <div className="facts-row">
              <dt>Record size</dt>
              <dd>{formatBytes(entry.sizeBytes)}</dd>
            </div>
          </dl>
          {entry.live && entry.liveReasons.length > 0 && (
            <div className="notice">
              <p>This conversation looks live as an outside session.</p>
              <ul className="plain-list">
                {entry.liveReasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {entry.sharedPath && (
            <p className="hint">Another project uses the same folder path inside its container, so this record may belong to that project.</p>
          )}
          {entry.continuedConversationId !== null ? (
            <div className="actions">
              <Link className="btn btn-primary" to={conversationHref(projectId, entry.continuedConversationId)}>
                Open the conversation in ACC
              </Link>
            </div>
          ) : (
            <ContinueForm entry={entry} projectId={projectId} projectName={projectName} />
          )}
        </div>
      )}
    </li>
  );
}

export function HostConversations({ projectId, projectName, headingLevel = 2 }: { projectId: number; projectName: string; headingLevel?: 2 | 3 }) {
  const [list, setList] = useState<HistoryList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const id = useId();

  const load = useCallback(() => {
    historyApi.list(projectId).then(
      (l) => {
        setList(l);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId]);

  useEffect(() => {
    setList(null);
    load();
    return subscribeEvents((e) => {
      if (e.type === 'conversation.history_imported' || e.type === 'hello') load();
    });
  }, [load]);

  const H = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="host-conversations">
      <div className="panel-head">
        <H id={`${id}-t`}>Host conversations</H>
        {list && <span className="panel-sub">{list.conversations.length}</span>}
        <div className="panel-tools">
          <button type="button" className="btn btn-sm btn-quiet" onClick={load}>
            Refresh
          </button>
        </div>
      </div>
      <p className="hint">Conversations from VS Code and the terminal, on the host and in dev containers. Continue one to run it in ACC.</p>
      {error && <p className="error">{error}</p>}
      {!list && !error && <p className="muted">Loading conversations…</p>}
      {list && (
        <>
          {(!list.hostAvailable || !list.containerAvailable) && (
            <p className="hint">
              {!list.hostAvailable && 'ACC can\u2019t read the host\u2019s conversation records. '}
              {!list.containerAvailable && 'ACC can\u2019t read the dev container conversation records.'}
            </p>
          )}
          {list.conversations.length === 0 ? (
            <p className="hint">No outside conversation for this project yet.</p>
          ) : (
            <ul className="strips" data-testid="history-list">
              {list.conversations.map((c) => (
                <HistoryStrip
                  key={c.key}
                  entry={c}
                  projectId={projectId}
                  projectName={projectName}
                  open={openKey === c.key}
                  onToggle={() => setOpenKey(openKey === c.key ? null : c.key)}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
