// One outside conversation on Home, read-only (spec section 6.16, item 1.7).
//
// ACC did not start the conversation, so Dave can't send it a message here.
// The panel shows the record's messages in the same chat log as ACC's own
// conversations. Its prompts still show above the log's end, and Dave
// answers them as usual. "Continue in ACC" brings the conversation into ACC.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { HistorySource, OutsideSummary, OutsideTranscript } from '../../shared/history';
import { toEntries } from '../lib/chat-logic';
import { localTime } from '../lib/format';
import { outsideWord, selectionHref } from '../lib/home-logic';
import { historyApi } from '../review-api';
import { Link } from '../router';
import { ContinueForm } from './HostConversations';
import { Entry } from './SessionPanels';

/** How often the panel rereads a live conversation's record. */
const LIVE_RELOAD_MS = 5_000;

export function OutsidePanel({
  projectId,
  source,
  sessionId,
  summary,
  title,
  tools,
  alerts,
  onContinued,
}: {
  projectId: number;
  source: HistorySource;
  sessionId: string;
  /** The row from Home's list, when the list holds it. Its update time triggers a reload. */
  summary: OutsideSummary | null;
  title: (entry: OutsideSummary | null) => React.ReactNode;
  tools: React.ReactNode;
  alerts: React.ReactNode;
  onContinued: (conversationId: number) => void;
}) {
  const [data, setData] = useState<OutsideTranscript | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const log = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  const entry = data?.entry ?? summary;
  const live = entry?.live ?? false;
  const stamp = summary?.updatedAt ?? null;

  useEffect(() => {
    let current = true;
    // A slow read must not stack up behind the timer.
    let busy = false;
    const load = () => {
      if (busy) return;
      busy = true;
      historyApi
        .transcript(projectId, source, sessionId)
        .then(
          (d) => {
            if (!current) return;
            setData(d);
            setError(null);
          },
          (e: Error) => current && setError(`ACC could not read this conversation: ${e.message}`),
        )
        .finally(() => (busy = false));
    };
    void load();
    const timer = live ? setInterval(() => void load(), LIVE_RELOAD_MS) : null;
    return () => {
      current = false;
      if (timer) clearInterval(timer);
    };
  }, [projectId, source, sessionId, live, stamp]);

  // The log opens at the newest message and follows new ones while Dave reads the end.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [data]);

  // The form replaces the button that had the focus, so the focus moves to the form's field.
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (continuing) form.current?.querySelector('textarea')?.focus();
  }, [continuing]);

  const entries = data ? toEntries(data.messages) : [];
  return (
    <section className="panel chat outside-panel" aria-labelledby="chat-title" data-testid="outside-panel">
      <div className="panel-head">
        <h2 id="chat-title" tabIndex={-1}>
          {title(entry)}
        </h2>
        {entry && <span className={`tag${live ? ' tag--warn' : ''}`}>{outsideWord(entry)}</span>}
        <div className="panel-tools">{tools}</div>
      </div>
      <div className="notice outside-note">
        <p>
          ACC did not start this conversation, so this view is read-only. To reply, continue it in ACC or go back to the window where it runs.
        </p>
        {entry && (
          <p className="hint">
            Started {entry.startedAt ? localTime(entry.startedAt) : 'at an unknown time'}. Last change {localTime(entry.updatedAt)}.
          </p>
        )}
        {live && entry && entry.liveReasons.length > 0 && (
          <ul className="hint" data-testid="outside-live">
            {entry.liveReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!data && !error && (
        <p className="muted" role="status">
          Loading the conversation…
        </p>
      )}
      {data && (
        <ol
          className="chat-log"
          ref={log}
          tabIndex={0}
          aria-label="Conversation"
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          }}
        >
          {data.truncated && <li className="chat-empty">ACC shows only the newest {data.messages.length} messages of this long conversation.</li>}
          {entries.length === 0 && <li className="chat-empty">This conversation has no messages yet.</li>}
          {entries.map((e) => (
            <Entry key={e.key} entry={e} canFlag={false} target={false} />
          ))}
        </ol>
      )}
      {alerts}
      {entry && (
        <div className="outside-continue" ref={form}>
          {entry.continuedConversationId !== null ? (
            <Link className="btn btn-primary" to={selectionHref({ type: 'conversation', id: entry.continuedConversationId })}>
              Open the conversation in ACC
            </Link>
          ) : continuing ? (
            <ContinueForm entry={entry} projectId={projectId} projectName={entry.projectName} onContinued={onContinued} />
          ) : (
            <button type="button" className="btn btn-primary" onClick={() => setContinuing(true)} data-testid="outside-continue">
              Continue in ACC…
            </button>
          )}
        </div>
      )}
    </section>
  );
}
