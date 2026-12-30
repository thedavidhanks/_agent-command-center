// The task page's chat, pending prompts, and helper and usage panels (spec
// sections 3 goal 3, 6.6, 6.7, and 6.16 item 3). They read the session
// manager's API through sessions/api.ts.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { formatCost, formatDuration, formatTokens, localTime, modelName, plural } from '../lib/format';
import { entryKeyForMessage, splitFences, toEntries, type ChatEntry } from '../lib/chat-logic';
import { isModeKey, MODE_HELP } from '../lib/permission-mode';
import { accCommand, matchCommands, slashQuery } from '../lib/slash-logic';
import { useDraftText } from '../sessions/useDraftText';
import { reviewApi } from '../review-api';
import type { TaskSessions } from '../sessions/useTaskSessions';
import type { VscodeHandoff } from '../../shared/history';
import { PERMISSION_MODE_LABEL, type Conversation, type PermissionMode, type SlashCommandInfo } from '../../shared/sessions';
import { ChevronIcon } from './icons';
import { Markdown } from './Markdown';
import { PickerMenu } from './PickerMenu';
import { PromptAnswer } from './PromptAnswer';
import { HandoffConfirm, InVscodePanel } from './VscodeHandoff';

const STATE_LABEL: Record<Conversation['state'], string> = {
  running: 'Running',
  waiting: 'Waiting for an answer',
  idle: 'Idle',
  needs_signin: 'Needs sign-in',
  error: 'Stopped by an error',
  interrupted: 'Interrupted',
  in_vscode: 'In VS Code',
};

/** Dave's own message, as he typed it. Agent text goes through Markdown instead. */
function Prose({ text }: { text: string }) {
  return (
    <>
      {splitFences(text).map((part, i) =>
        part.code ? (
          <pre key={i} className="code-block">
            {part.text}
          </pre>
        ) : (
          <p key={i} className="chat-text">
            {part.text.trim()}
          </p>
        ),
      )}
    </>
  );
}

/**
 * The Went wrong button on one message (spec section 6.19, items 6 and 7). It
 * asks for a short reason and creates a finding whose source is Dave. The
 * finding waits on the Review page and never enters the needs-you list.
 */
function WentWrong({ messageId }: { messageId: number }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  const send = () => {
    if (!reason.trim() || busy) return;
    setBusy(true);
    setError(null);
    reviewApi.wentWrong(messageId, reason.trim()).then(
      () => {
        setDone(true);
        setOpen(false);
        setReason('');
      },
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };

  if (done) {
    return (
      <p role="status" className="saved-note chat-flag-done">
        ACC flagged this message. The judge looks at the conversation later, and the finding waits on the Review page.
      </p>
    );
  }
  if (!open) {
    return (
      <div className="chat-actions">
        <button type="button" className="btn btn-sm btn-quiet" onClick={() => setOpen(true)} data-testid="went-wrong">
          Went wrong
        </button>
      </div>
    );
  }
  return (
    <form
      className="prompt-form chat-flag"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <label htmlFor={`${id}-r`}>What went wrong? The judge reads your reason.</label>
      <textarea
        id={`${id}-r`}
        ref={field}
        rows={2}
        maxLength={2000}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="actions">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !reason.trim()}>
          Flag the message
        </button>
        <button type="button" className="btn btn-sm btn-quiet" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}

/** One entry of the chat log. Home's read-only outside transcript uses it too. */
export function Entry({ entry, canFlag, target }: { entry: ChatEntry; canFlag: boolean; target: boolean }) {
  const flag = canFlag ? <WentWrong messageId={entry.messageId} /> : null;
  const mark = target ? ' is-target' : '';
  const attrs = { 'data-message-id': entry.messageId, 'data-entry-key': entry.key };
  switch (entry.kind) {
    case 'dave':
      return (
        <li className={`chat-entry chat-entry--dave${mark}`} {...attrs}>
          <span className="chat-who">Dave</span>
          <div className="chat-body">
            <div className="chat-bubble">
              <Prose text={entry.text} />
            </div>
          </div>
          {flag}
        </li>
      );
    case 'text':
      return (
        <li className={`chat-entry chat-entry--agent${entry.helper ? ' is-helper' : ''}${mark}`} {...attrs}>
          <span className="chat-who">{entry.helper ? 'Helper' : 'Agent'}</span>
          <div className="chat-body">
            <Markdown text={entry.text} />
          </div>
          {flag}
        </li>
      );
    case 'tool':
      return (
        <li className={`chat-entry chat-entry--tool${entry.helper ? ' is-helper' : ''}${entry.isError ? ' is-error' : ''}${mark}`} {...attrs}>
          <span className="chat-who">{entry.helper ? 'Helper' : ''}</span>
          <div className="chat-cell">
            <details className="chat-tool">
              <summary>
                <ChevronIcon />
                <span className="chat-tool-name">{entry.name}</span>
                <span className="chat-tool-summary">{entry.summary}</span>
                {entry.result === null && <span className="tag">running</span>}
                {entry.isError && <span className="tag tag--danger">error</span>}
              </summary>
              <pre className="code-block">{JSON.stringify(entry.input, null, 2)}</pre>
              {entry.result !== null && <pre className="code-block chat-tool-result">{entry.result.slice(0, 20000)}</pre>}
            </details>
          </div>
          {flag}
        </li>
      );
    case 'result':
      return (
        <li className={`chat-entry chat-entry--result${entry.ok ? '' : ' is-error'}${mark}`} {...attrs}>
          <span className="chat-who" />
          <div className="chat-cell">
            <p className="chat-meta">{entry.text}</p>
          </div>
          {flag}
        </li>
      );
    case 'system':
      return (
        <li className={`chat-entry chat-entry--system${mark}`} {...attrs}>
          <span className="chat-who" />
          <p className="chat-meta">{entry.text}</p>
        </li>
      );
    case 'note':
      return (
        <li className={`chat-entry chat-entry--note${entry.tone === 'warn' ? ' is-warn' : ''}${mark}`} {...attrs}>
          <span className="chat-who">ACC</span>
          <p className="chat-meta">{entry.text}</p>
        </li>
      );
  }
}

/** The permission mode and the model under the message box (spec sections 6.7, item 16, and 6.20, item 11a). */
export function SessionPickers({ s, modelRef }: { s: TaskSessions; modelRef: React.RefObject<HTMLButtonElement | null> }) {
  const { mode, model } = s;
  const notice = mode.notice ?? model.notice;
  const models = s.options.models.some((m) => m.value === model.model) || model.model === null ? s.options.models : [...s.options.models, { value: model.model, label: model.model }];
  return (
    <div className="composer-mode" data-testid="permission-mode">
      <PickerMenu
        name="Mode"
        value={mode.mode}
        text={PERMISSION_MODE_LABEL[mode.mode]}
        options={mode.modes.map((m) => ({ value: m, label: PERMISSION_MODE_LABEL[m], detail: MODE_HELP[m] }))}
        onChoose={(m) => {
          // Only Shift+Tab waits, because it passes over modes on its way.
          mode.choose(m as PermissionMode);
          void mode.flush();
        }}
        shortcut="Shift+Tab"
        note={
          <>
            <kbd>Shift</kbd> <kbd>Tab</kbd> in the message box goes to the next mode.
          </>
        }
        testId="mode-picker"
      />
      <PickerMenu
        name="Model"
        value={model.model}
        text={model.model === null ? 'The container decides' : modelName(model.model)}
        options={models.map((m) => {
          const label = modelName(m.value);
          return label === m.value ? { value: m.value, label } : { value: m.value, label, detail: m.value, code: true };
        })}
        onChoose={model.choose}
        busy={model.busy}
        title={model.model ?? undefined}
        testId="model-picker"
        buttonRef={modelRef}
      />
      <p className={`hint composer-mode-text${notice ? ' is-warn' : ''}`} role="status">
        {notice ?? (
          <>
            <span className="visually-hidden">{PERMISSION_MODE_LABEL[mode.mode]}. </span>
            {MODE_HELP[mode.mode]}
          </>
        )}
      </p>
    </div>
  );
}

/** The slash commands that match what Dave types (spec section 6.6, item 10). It sits in the flow above the message box, so nothing clips it. */
function CommandMenu({
  id,
  commands,
  active,
  known,
  onPick,
}: {
  id: string;
  commands: SlashCommandInfo[];
  active: number;
  known: boolean;
  onPick: (c: SlashCommandInfo) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  return (
    <div className="commands" data-testid="command-menu">
      <ul id={id} ref={list} role="listbox" aria-label="Commands">
        {commands.map((c, i) => (
          <li
            key={c.name}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === active}
            className="command"
            // The message box keeps the focus.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(c)}
          >
            <span className="command-name">
              /{c.name} {c.argumentHint && <span className="command-hint">{c.argumentHint}</span>}
            </span>
            {c.description && <span className="command-desc">{c.description}</span>}
          </li>
        ))}
      </ul>
      {!known && <p className="hint">The project&rsquo;s other commands appear here once its first session starts.</p>}
    </div>
  );
}

export function ChatPanel({
  s,
  firstMessage = null,
  onFirstSent,
  focusMessageId = null,
  title = 'Lead agent',
  tools = null,
  single = false,
  onStartNew,
  usage = null,
  alerts = null,
}: {
  s: TaskSessions;
  /** Pre-fills the composer while the task has no conversation yet (spec section 6.13, item 1.2). */
  firstMessage?: string | null;
  onFirstSent?: () => void;
  /** A message to scroll to and mark, such as the one that a Review link names (spec section 6.19, item 22). */
  focusMessageId?: number | null;
  title?: React.ReactNode;
  /** Extra controls for the panel head, such as a link that closes the conversation. */
  tools?: React.ReactNode;
  /** Home lists the conversations itself, so the panel shows one without a picker. */
  single?: boolean;
  /** Opens a new conversation beside this one. The default opens it in this panel. */
  onStartNew?: () => void;
  /** A row between the head and the messages. */
  usage?: React.ReactNode;
  /** What waits on Dave, between the messages and the message box. */
  alerts?: React.ReactNode;
}) {
  const [text, setText] = useDraftText(s.draftKey);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoff, setHandoff] = useState<VscodeHandoff | null>(null);
  const seeded = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const log = useRef<HTMLOListElement>(null);
  const entries = toEntries(s.messages);

  const startNew = onStartNew ?? s.startNew;
  const modelRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [command, setCommand] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const query = slashQuery(text);
  const commands = query === null || menuClosed ? [] : matchCommands(s.options.commands, query);
  const active = Math.min(command, commands.length - 1);

  // The newest entry shows first, and stays in view until Dave scrolls up.
  const atEnd = useRef(true);
  const shownId = s.selected?.id ?? null;
  useLayoutEffect(() => {
    atEnd.current = true;
  }, [shownId]);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    const follow = () => {
      if (atEnd.current) el.scrollTop = el.scrollHeight;
    };
    follow();
    // A prompt above the message box makes the list shorter.
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [shownId, s.state, entries.length]);

  const run = (p: Promise<unknown>, clear = false) => {
    setBusy(true);
    setError(null);
    p.then(
      () => clear && setText(''),
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };

  const c = s.selected;
  const empty = s.state === 'ready' && s.conversations.length === 0;
  const canFlag = !!c && c.origin !== 'outside';
  const targetKey = focusMessageId !== null && c ? entryKeyForMessage(s.messages, entries, focusMessageId) : null;
  const scrolledTo = useRef<string | null>(null);

  // Scroll a linked message into view once, when its entry first appears.
  useEffect(() => {
    if (!targetKey || scrolledTo.current === targetKey) return;
    const el = log.current?.querySelector<HTMLElement>(`[data-entry-key="${targetKey}"]`);
    if (!el) return;
    scrolledTo.current = targetKey;
    atEnd.current = false;
    el.scrollIntoView({ block: 'center' });
  }, [targetKey, entries.length]);

  // A different conversation drops the open handoff form. A state change keeps
  // it open, because the form shows the choice that fits the new state.
  useEffect(() => {
    setHandoffOpen(false);
  }, [c?.id]);
  useEffect(() => {
    if (c?.state !== 'in_vscode') setHandoff(null);
  }, [c?.id, c?.state]);
  // The seed fills the composer once, and only before the first conversation.
  useEffect(() => {
    if (seeded.current || !empty || !firstMessage) return;
    seeded.current = true;
    setText((cur) => cur || firstMessage);
  }, [empty, firstMessage]);

  const send = () => {
    if (!text.trim()) return;
    // ACC runs /model and /clear itself. The agent gets every other command.
    const own = accCommand(text);
    if (own) {
      setText('');
      if (own.run === 'clear') startNew();
      else if (own.model) s.model.choose(own.model);
      else modelRef.current?.click();
      return;
    }
    const first = !c;
    run(
      s.send(text.trim()).then(() => {
        if (first) onFirstSent?.();
      }),
      true,
    );
  };

  const pick = (cmd: SlashCommandInfo) => {
    setText(`/${cmd.name} `);
    setCommand(0);
  };

  /** Handles a key while the command menu is open. Returns true when the menu took it. */
  const onMenuKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (commands.length === 0 || e.nativeEvent.isComposing) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setCommand((active + (e.key === 'ArrowDown' ? 1 : commands.length - 1)) % commands.length);
    } else if (e.key === 'Escape') setMenuClosed(true);
    else if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) {
      const chosen = commands[active]!;
      // A full name sends at once, so /context needs only one Enter.
      if (e.key === 'Enter' && query === chosen.name) return false;
      pick(chosen);
    } else return false;
    e.preventDefault();
    return true;
  };

  // Shift+Tab changes the mode while the message box or the message list has
  // focus. Other controls keep Shift+Tab. Tab and Escape still leave the box.
  const onModeKey = (e: React.KeyboardEvent) => {
    if (c?.state === 'in_vscode' || !isModeKey(e)) return;
    e.preventDefault();
    if (!e.repeat) s.mode.cycle();
  };

  return (
    <section className="panel chat" aria-labelledby="chat-title" data-testid="chat-panel">
      <div className="panel-head">
        <h2 id="chat-title" tabIndex={-1}>
          {title}
        </h2>
        {c && <span className={`tag tag--conv-${c.state}`}>{STATE_LABEL[c.state]}</span>}
        {s.state === 'ready' && (
          <div className="panel-tools">
            {!single && s.conversations.length > 0 && (
              <label className="inline-select">
                <span className="visually-hidden">Conversation</span>
                <select value={c?.id ?? ''} onChange={(e) => (e.target.value ? s.select(Number(e.target.value)) : s.startNew())}>
                  {!c && <option value="">New conversation</option>}
                  {s.conversations.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.title ?? `Conversation ${x.id}`} · {localTime(x.lastActivityAt ?? x.createdAt)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {c && (
              <button type="button" className="btn btn-sm btn-quiet" onClick={startNew}>
                New conversation
              </button>
            )}
            {tools}
          </div>
        )}
      </div>

      {s.state === 'loading' && <p className="muted">Loading conversations…</p>}
      {s.state === 'error' && <p className="error">{s.error}</p>}
      {s.state === 'ready' && (
        <>
          {s.messagesError && (
            <p role="alert" className="error">
              {s.messagesError}
            </p>
          )}
          {usage}
          <ol
            className="chat-log"
            ref={log}
            onScroll={(e) => {
              const el = e.currentTarget;
              atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }}
            tabIndex={0}
            onKeyDown={(e) => e.target === e.currentTarget && onModeKey(e)}
            aria-label="Conversation" aria-live="polite" aria-relevant="additions">
            {entries.length === 0 && (
              <li className="chat-empty">
                {c
                  ? 'This conversation has no messages yet.'
                  : 'Send the first message to start the lead agent in this task. It works in the task’s folder and checks its work against “What does done look like?”.'}
              </li>
            )}
            {entries.map((e) => (
              <Entry key={e.key} entry={e} canFlag={canFlag} target={e.key === targetKey} />
            ))}
          </ol>
          {c?.lastError && <p className="error">{c.lastError}</p>}
          {alerts}
          {c && handoffOpen && c.state !== 'in_vscode' && (
            <HandoffConfirm
              conversation={c}
              onCancel={() => setHandoffOpen(false)}
              onDone={(h) => {
                setHandoff(h);
                setHandoffOpen(false);
                s.reload();
              }}
            />
          )}
          {c?.state === 'in_vscode' ? (
            <InVscodePanel key={c.id} conversation={c} initial={handoff} onBack={() => s.reload()} />
          ) : (
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <label htmlFor="composer-text" className="visually-hidden">
                Message to the lead agent
              </label>
              {commands.length > 0 && <CommandMenu id={menuId} commands={commands} active={active} known={s.options.commandsKnown} onPick={pick} />}
              <textarea
                id="composer-text"
                aria-autocomplete="list"
                aria-controls={commands.length > 0 ? menuId : undefined}
                aria-activedescendant={commands.length > 0 ? `${menuId}-${active}` : undefined}
                rows={3}
                value={text}
                placeholder={c?.state === 'running' ? 'The agent is working. Add an instruction, and it reads it between steps.' : c ? 'Message the lead agent. Enter sends, Shift+Enter adds a line, / lists commands.' : 'Describe what the agent should do first.'}
                onChange={(e) => {
                  setText(e.target.value);
                  setCommand(0);
                  setMenuClosed(false);
                }}
                onKeyDown={(e) => {
                  if (onMenuKey(e)) return;
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send();
                  }
                  if (e.key === 'Escape') e.currentTarget.blur();
                  onModeKey(e);
                }}
              />
              <SessionPickers s={s} modelRef={modelRef} />
              <div className="actions">
                <button type="submit" className="btn btn-primary" disabled={busy || !text.trim()}>
                  {c ? 'Send' : 'Start the conversation'}
                </button>
                {c?.state === 'running' && (
                  <button type="button" className="btn" disabled={busy} onClick={() => run(s.stop())}>
                    Stop the reply
                  </button>
                )}
                {c?.canResume && (c.state === 'interrupted' || c.state === 'error' || c.state === 'idle') && (
                  <button type="button" className="btn" disabled={busy} onClick={() => run(s.resume())}>
                    Resume
                  </button>
                )}
                {c && c.origin !== 'outside' && c.sdkSessionId && !handoffOpen && (
                  <button type="button" className="btn btn-quiet composer-aside" onClick={() => setHandoffOpen(true)} data-testid="continue-in-vscode">
                    Continue in VS Code…
                  </button>
                )}
              </div>
            </form>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function PromptsPanel({ s }: { s: TaskSessions }) {
  return (
    <section className="panel" aria-labelledby="prompts-title" data-testid="prompts-panel">
      <div className="panel-head">
        <h2 id="prompts-title">Pending prompts</h2>
        {s.state === 'ready' && <span className="panel-sub">{s.prompts.length}</span>}
      </div>
      {s.state === 'error' && <p className="error">{s.error}</p>}
      {s.state === 'loading' && <p className="muted">Loading prompts…</p>}
      {s.state === 'ready' &&
        (s.prompts.length === 0 ? (
          <p className="hint">No agent in this task waits on you. A new question or permission prompt appears here and in the needs-you list.</p>
        ) : (
          <ul className="prompt-list">
            {s.prompts.map((p) => (
              <li key={p.id} className={`strip strip--${p.kind === 'question' ? 'question' : 'permission'} is-open`}>
                <span className="strip-kind">{p.kind === 'question' ? 'Question' : 'Permission'}</span>
                <div className="strip-main strip-main--static">
                  <span className="strip-title">{p.kind === 'question' ? 'The agent asks you a question' : `Permission to use ${p.toolName ?? 'a tool'}`}</span>
                  <span className="strip-meta">
                    {p.source === 'outside' && <span className="tag">started in VS Code</span>}
                    {p.helpersActive && <span className="tag">helpers still working</span>}
                  </span>
                </div>
                <span className="strip-time">{localTime(p.createdAt)}</span>
                <div className="strip-body">
                  <PromptAnswer prompt={p} onAnswered={s.reloadPrompts} onStale={s.reloadPrompts} />
                </div>
              </li>
            ))}
          </ul>
        ))}
    </section>
  );
}

export function UsagePanel({ s }: { s: TaskSessions }) {
  return (
    <section className="panel" aria-labelledby="usage-title" data-testid="usage-panel">
      <div className="panel-head">
        <h2 id="usage-title">Helpers and usage</h2>
      </div>
      <UsageBody s={s} />
    </section>
  );
}

/** The same facts in one closed row, for Home (spec section 6.16, item 1). */
export function UsageRow({ s }: { s: TaskSessions }) {
  const c = s.selected;
  if (!c) return null;
  const facts = [
    c.activeHelpers > 0 ? plural(c.activeHelpers, 'helper working', 'helpers working') : null,
    `${formatTokens(c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheCreationTokens)} tokens`,
    formatCost(c.totals.costUsd),
  ];
  return (
    <details className="usage-row" data-testid="usage-row">
      <summary>
        <ChevronIcon />
        <span>Helpers and usage</span>
        <span className="usage-row-facts">{facts.filter(Boolean).join(', ')}</span>
      </summary>
      <div className="usage-row-body" tabIndex={0} role="group" aria-label="Helpers and usage">
        <UsageBody s={s} />
      </div>
    </details>
  );
}

function UsageBody({ s }: { s: TaskSessions }) {
  const c = s.selected;
  const t = c?.totals;
  return (
    <>
      {s.state === 'error' && <p className="error">{s.error}</p>}
      {s.state === 'ready' && !c && <p className="hint">Usage appears once a conversation starts.</p>}
      {s.state === 'ready' && c && t && (
        <>
          <dl className="meters">
            <div className="meter">
              <dt>Helpers working</dt>
              <dd className={c.activeHelpers > 0 ? 'is-live' : ''}>{c.activeHelpers}</dd>
            </div>
            <div className="meter">
              <dt>Tokens in / out</dt>
              <dd>
                {formatTokens(t.inputTokens)} / {formatTokens(t.outputTokens)}
              </dd>
            </div>
            <div className="meter">
              <dt>Cache read</dt>
              <dd>{formatTokens(t.cacheReadTokens)}</dd>
            </div>
            <div className="meter">
              <dt>Cost</dt>
              <dd>{formatCost(t.costUsd)}</dd>
            </div>
            <div className="meter">
              <dt>Run time</dt>
              <dd>{formatDuration(t.durationMs)}</dd>
            </div>
            <div className="meter">
              <dt>Turns</dt>
              <dd>{t.numTurns}</dd>
            </div>
          </dl>
          {Object.keys(c.modelUsage).length > 0 && (
            <table className="table table--compact">
              <caption className="visually-hidden">Usage by model</caption>
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col" className="num">Tokens</th>
                  <th scope="col" className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(c.modelUsage).map(([model, u]) => (
                  <tr key={model}>
                    <td className="mono">{model}</td>
                    <td className="num">{formatTokens(u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens)}</td>
                    <td className="num">{formatCost(u.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="subhead">Helper calls</h3>
          {s.helpers.length === 0 ? (
            <p className="hint">The lead has not started a helper in this conversation.</p>
          ) : (
            <table className="table table--compact">
              <caption className="visually-hidden">Helper calls</caption>
              <thead>
                <tr>
                  <th scope="col">Helper</th>
                  <th scope="col" className="num">Tokens</th>
                  <th scope="col" className="num">Time</th>
                </tr>
              </thead>
              <tbody>
                {s.helpers.map((h) => (
                  <tr key={h.id}>
                    <td>
                      <span className="helper-name">{h.agentType ?? 'helper'}</span>
                      {h.model && <span className="helper-model mono"> {h.model}</span>}
                      {h.description && <span className="helper-desc">{h.description}</span>}
                    </td>
                    <td className="num">{formatTokens(h.totalTokens ?? h.inputTokens + h.outputTokens)}</td>
                    <td className="num">{h.durationMs === null ? h.status ?? 'running' : formatDuration(h.durationMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
