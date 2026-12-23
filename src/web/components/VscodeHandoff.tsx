// Moves a conversation to VS Code and back (spec section 6.15, items 5 to 10).
//
// 1. HandoffConfirm says what "Continue in VS Code" does before Dave confirms.
//    A busy conversation asks whether to wait for the reply or stop it. An open
//    prompt makes the server refuse, and the form offers to stop the reply.
// 2. InVscodePanel shows the vscode:// link, marked unverified as the server
//    returns it, and the resume commands with Copy buttons. Its "Bring back to
//    ACC" button warns when the conversation still looks live in VS Code and
//    then offers to bring it back anyway.
import { useEffect, useId, useState } from 'react';
import type { VscodeHandoff } from '../../shared/history';
import type { Conversation } from '../../shared/sessions';
import { bringBackSentences, handoffSentences } from '../lib/review-logic';
import { HttpError } from '../phase3-api';
import { historyApi } from '../review-api';
import { CopyButton } from './CopyButton';

function reasonsOf(e: unknown): string[] {
  const r = e instanceof HttpError ? e.body?.reasons : null;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [];
}

function codeOf(e: unknown): string | null {
  const c = e instanceof HttpError ? e.body?.code : null;
  return typeof c === 'string' ? c : null;
}

export function HandoffConfirm({
  conversation,
  onDone,
  onCancel,
}: {
  conversation: Conversation;
  onDone: (h: VscodeHandoff) => void;
  onCancel: () => void;
}) {
  const busy = conversation.state === 'running' || conversation.state === 'waiting';
  const [whenBusy, setWhenBusy] = useState<'wait' | 'stop'>(conversation.state === 'waiting' ? 'stop' : 'wait');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ text: string; code: string | null } | null>(null);
  const id = useId();

  const send = (mode: 'wait' | 'stop') => {
    setSending(true);
    setError(null);
    historyApi.handOff(conversation.id, mode).then(
      (h) => onDone(h),
      (e: Error) => setError({ text: e.message, code: codeOf(e) }),
    ).finally(() => setSending(false));
  };

  return (
    <div className="decision handoff" data-testid="handoff-confirm">
      <h3 id={`${id}-t`}>Continue this conversation in VS Code</h3>
      {busy && (
        <fieldset className="field">
          <legend>The agent is {conversation.state === 'waiting' ? 'waiting for an answer' : 'still replying'}</legend>
          <div className="choice-row">
            <label className="choice">
              <input
                type="radio"
                name={`${id}-busy`}
                checked={whenBusy === 'wait'}
                disabled={conversation.state === 'waiting'}
                onChange={() => setWhenBusy('wait')}
              />
              <span>Wait for the reply to finish</span>
            </label>
            <label className="choice">
              <input type="radio" name={`${id}-busy`} checked={whenBusy === 'stop'} onChange={() => setWhenBusy('stop')} />
              <span>Stop the reply now</span>
            </label>
          </div>
          {conversation.state === 'waiting' && <p className="hint">Answer the prompt first if you want the agent to finish its turn.</p>}
        </fieldset>
      )}
      <ol className="preview-actions" aria-labelledby={`${id}-t`}>
        {handoffSentences(conversation.state, whenBusy).map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {error && (
        <div role="alert" className="notice" data-testid="handoff-error">
          <p>{error.text}</p>
          {(error.code === 'prompt_open' || error.code === 'reply_in_progress') && (
            <div className="actions">
              <button type="button" className="btn btn-sm" disabled={sending} onClick={() => send('stop')}>
                Stop the reply and move the conversation
              </button>
            </div>
          )}
        </div>
      )}
      <div className="actions">
        <button type="button" className="btn btn-primary btn-start" disabled={sending} onClick={() => send(busy ? whenBusy : 'wait')} data-testid="handoff-go">
          {sending ? (whenBusy === 'wait' && conversation.state === 'running' ? 'Waiting for the reply…' : 'Moving…') : 'Move to VS Code: end ACC\u2019s Claude process'}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel} disabled={sending}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function InVscodePanel({ conversation, initial, onBack }: { conversation: Conversation; initial?: VscodeHandoff | null; onBack: () => void }) {
  const [loaded, setLoaded] = useState<VscodeHandoff | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState<{ text: string; reasons: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  // The handoff reply may land after the state event mounted this panel, so a later reply still wins.
  const info = initial ?? loaded;

  useEffect(() => {
    if (initial) return;
    let on = true;
    historyApi.handoffInfo(conversation.id).then(
      (h) => on && setLoaded(h),
      (e: Error) => on && setLoadError(e.message),
    );
    return () => {
      on = false;
    };
  }, [conversation.id, initial]);

  const back = (confirmLive: boolean) => {
    setBusy(true);
    setError(null);
    historyApi.bringBack(conversation.id, confirmLive).then(
      () => {
        setLive(null);
        onBack();
      },
      (e: Error) => {
        if (codeOf(e) === 'live') setLive({ text: e.message, reasons: reasonsOf(e) });
        else setError(e.message);
      },
    ).finally(() => setBusy(false));
  };

  const link = info?.vscode;
  return (
    <section className="decision handoff" aria-labelledby={`${id}-t`} data-testid="in-vscode">
      <h3 id={`${id}-t`}>This conversation is open in VS Code</h3>
      <p className="hint">ACC ended its Claude process and refuses new messages here until you bring the conversation back.</p>
      {loadError && !info && <p className="error">ACC could not load the handoff details: {loadError}</p>}
      {link && (
        <div className="handoff-link">
          <div className="actions">
            <a className="btn" href={link.url} data-testid="vscode-link">
              Open VS Code in {link.containerName}
            </a>
            <span className="tag tag--warn">unverified link</span>
          </div>
          <p className="hint" data-testid="vscode-note">
            {link.note}
          </p>
          <dl className="facts">
            <div className="facts-row">
              <dt>Opens as</dt>
              <dd>{link.kind === 'dev-container' ? 'A dev container' : 'Attach to Running Container'}</dd>
            </div>
            <div className="facts-row">
              <dt>Folder</dt>
              <dd>
                <code className="code-inline">{link.folder}</code>
              </dd>
            </div>
          </dl>
          {link.alternateUrl && (
            <p className="hint">
              If the link does nothing, <a href={link.alternateUrl}>try the older link form</a>. It is unverified too.
            </p>
          )}
        </div>
      )}
      {info && (
        <div className="handoff-commands">
          <span className="prompt-label">Or run this in a terminal inside the container</span>
          <div className="fix">
            <code className="code-inline" data-testid="resume-command">
              {info.resumeCommand}
            </code>
            <CopyButton text={info.resumeCommand} what="the resume command" />
          </div>
          {info.resumeCommandFallback && (
            <>
              <span className="prompt-label">This container has no claude command on its PATH, so use ACC&rsquo;s copy</span>
              <div className="fix">
                <code className="code-inline">{info.resumeCommandFallback}</code>
                <CopyButton text={info.resumeCommandFallback} what="the full resume command" />
              </div>
            </>
          )}
        </div>
      )}
      <ol className="preview-actions">
        {bringBackSentences().map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {live && (
        <div role="alert" className="notice" data-testid="bring-back-live">
          <p>{live.text}</p>
          {live.reasons.length > 0 && (
            <ul className="plain-list">
              {live.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          <div className="actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => back(true)}>
              Bring it back anyway: I closed it in VS Code
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!live && (
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => back(false)} data-testid="bring-back">
            {busy ? 'Bringing it back…' : 'Bring back to ACC'}
          </button>
        </div>
      )}
    </section>
  );
}
