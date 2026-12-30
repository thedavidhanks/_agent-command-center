// Answers one prompt (spec section 6.7, items 3 and 4). The task page and the
// "needs you" list share these components.
//
// 1. A permission prompt offers allow once, allow always, and deny with a reason.
//    It says what the call does and why the agent asks (items 21 to 28).
// 2. A question prompt shows each question and its options, marks the
//    recommended option, and offers an "Other" answer in Dave's own words.
import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from 'react';
import {
  buildAnswer,
  chooseOther,
  emptyDraft,
  isPlan,
  isQuestion,
  parseQuestions,
  permissionView,
  suggestedRule,
  toggleOption,
  type ParsedQuestion,
  type QuestionDraft,
} from '../lib/prompt-logic';
import { subscribeEvents } from '../api';
import { Markdown } from './Markdown';
import { AccExplanation, AgentSays, WhyAsked } from './PromptWhy';
import { SessionsApiError, sessionsApi } from '../sessions/api';
import type { Prompt, PromptAnswer as Answer } from '../../shared/sessions';

/**
 * Says where an outside prompt came from (spec section 6.7, items 7 to 10). The
 * dialog stays open in VS Code while ACC shows it, and an answer here closes it.
 */
export function OutsideNote({ prompt }: { prompt: Prompt }) {
  if (prompt.source !== 'outside') return null;
  const o = prompt.outside ?? null;
  const where = o?.location === 'host' ? 'on the host' : o?.container ? `in the container ${o.container}` : o?.location === 'container' ? 'in a dev container' : null;
  return (
    <div className="scope-note" data-testid="outside-note">
      <p>
        This prompt comes from a session that started in VS Code{where ? ` ${where}` : ''}. The dialog stays open in VS Code. Your answer here
        closes it there.
      </p>
      {o?.cwd && (
        <p>
          Folder <code className="code-inline">{o.cwd}</code>
        </p>
      )}
    </div>
  );
}

/** Lets the keyboard shortcuts drive an open prompt. */
export interface PromptHandle {
  allowOnce(): void;
  allowAlways(): void;
  startDeny(): void;
  pick(index: number): void;
}

interface Props {
  prompt: Prompt;
  onAnswered: (p: Prompt) => void;
  handle?: Ref<PromptHandle | null>;
  /** Called with the server's reason when the prompt can no longer take an answer (HTTP 409). */
  onStale?: (reason: string) => void;
}

function useSubmit(prompt: Prompt, onAnswered: (p: Prompt) => void, onStale?: (reason: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (answer: Answer) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    sessionsApi.answer(prompt.id, answer).then(
      (p) => {
        setBusy(false);
        onAnswered(p);
      },
      (e: Error) => {
        setBusy(false);
        // The prompt closed meanwhile, for example because its session ended.
        if (e instanceof SessionsApiError && e.status === 409 && onStale) onStale(e.message);
        else setError(`ACC could not send the answer: ${e.message}`);
      },
    );
  };
  return { busy, error, submit };
}

export function PermissionAnswer({ prompt, onAnswered, handle, onStale }: Props) {
  const view = permissionView(prompt);
  const suggestion = suggestedRule(prompt);
  const [mode, setMode] = useState<'choose' | 'deny' | 'always'>('choose');
  const [reason, setReason] = useState('');
  const [rule, setRule] = useState(suggestion ?? '');
  const { busy, error, submit } = useSubmit(prompt, onAnswered, onStale);
  const outside = prompt.source === 'outside';
  // An approval for every later plan would skip Dave's reading of it.
  const plan = isPlan(prompt) && !outside;
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const ruleRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  useEffect(() => {
    if (mode === 'deny') reasonRef.current?.focus();
    if (mode === 'always') ruleRef.current?.focus();
  }, [mode]);

  const allowAlways = () => submit(rule.trim() ? { decision: 'allow_always', rule: rule.trim() } : { decision: 'allow_always' });

  useImperativeHandle(handle, () => ({
    allowOnce: () => submit({ decision: 'allow_once' }),
    allowAlways: () => {
      if (plan) return;
      if (mode === 'always') allowAlways();
      else setMode('always');
    },
    startDeny: () => setMode('deny'),
    pick: () => {},
  }));

  return (
    <div className="prompt prompt--permission">
      <OutsideNote prompt={prompt} />
      <p className="prompt-lead">
        {plan ? (
          'The agent wrote a plan and asks to start the work.'
        ) : (
          <>
            The agent asks to use <strong>{view.tool}</strong>.
          </>
        )}
        {prompt.agentId && ' A helper agent asked.'}
      </p>
      <AgentSays text={view.agentSays} />
      {view.primary && (
        <div className="prompt-primary">
          <span className="prompt-label">{view.primaryLabel}</span>
          {isPlan(prompt) && view.primaryLabel === 'Plan' ? (
            <div className="plan-text">
              <Markdown text={view.primary} />
            </div>
          ) : (
            <pre className="code-block">{view.primary}</pre>
          )}
        </div>
      )}
      <AccExplanation prompt={prompt} />
      <WhyAsked prompt={prompt} />
      {view.details.length > 0 && (
        <details className="prompt-details">
          <summary>Other input ({view.details.length})</summary>
          <dl className="facts">
            {view.details.map(([k, v]) => (
              <div key={k} className="facts-row">
                <dt>{k}</dt>
                <dd>
                  <pre className="code-inline">{v}</pre>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {prompt.decisionReason && <p className="muted">Claude Code says: {prompt.decisionReason}</p>}

      {mode === 'deny' && (
        <form
          className="prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim()) submit({ decision: 'deny', message: reason.trim() });
          }}
        >
          <label htmlFor={`${ids}-reason`}>{plan ? 'What should the plan change? The agent reads this.' : 'Why deny it? The agent reads this reason.'}</label>
          <textarea
            id={`${ids}-reason`}
            ref={reasonRef}
            rows={2}
            value={reason}
            required
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (reason.trim()) submit({ decision: 'deny', message: reason.trim() });
              }
              if (e.key === 'Escape') setMode('choose');
            }}
          />
          <div className="actions">
            <button type="submit" className="btn btn-danger" disabled={busy || !reason.trim()}>
              {plan ? 'Send and keep planning' : 'Deny with this reason'}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setMode('choose')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {mode === 'always' && (
        <form
          className="prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            allowAlways();
          }}
        >
          <label htmlFor={`${ids}-rule`}>{outside ? 'Rule for this VS Code session only' : 'Rule to store for this project'}</label>
          <input
            id={`${ids}-rule`}
            ref={ruleRef}
            className="mono"
            value={rule}
            placeholder="Claude Code's suggested rule"
            onChange={(e) => setRule(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setMode('choose')}
          />
          {outside ? (
            <p className="hint" data-testid="session-only">
              The rule applies to this VS Code session only. ACC stores no project rule, and the rule ends when the session ends. It
              changes none of the project's files.
            </p>
          ) : (
            <p className="hint">
              ACC stores the rule as a project permission rule. It applies to this session at once and to every later ACC session
              in the project. It changes none of the project's files.
            </p>
          )}
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {outside ? 'Allow always in this session' : 'Allow always'}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setMode('choose')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {mode === 'choose' && (
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => submit({ decision: 'allow_once' })}>
            {plan ? 'Approve the plan' : 'Allow once'} <kbd>y</kbd>
          </button>
          {!plan && (
            <button type="button" className="btn" disabled={busy} onClick={() => setMode('always')}>
              {outside ? 'Allow always in this session…' : 'Allow always…'} <kbd>a</kbd>
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => setMode('deny')}>
            {plan ? 'Keep planning…' : 'Deny…'} <kbd>n</kbd>
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}

function QuestionBlock(props: {
  q: ParsedQuestion;
  index: number;
  draft: QuestionDraft;
  onChange: (d: QuestionDraft) => void;
  numbered: boolean;
  onActivate: () => void;
}) {
  const { q, index, draft, onChange } = props;
  const name = useId();
  const otherRef = useRef<HTMLInputElement>(null);
  const type = q.multiSelect ? 'checkbox' : 'radio';
  useEffect(() => {
    if (draft.useOther) otherRef.current?.focus();
  }, [draft.useOther]);
  return (
    <fieldset className={`question${props.numbered ? ' is-active' : ''}`} onFocus={props.onActivate}>
      <legend>
        {q.header && <span className="tag">{q.header}</span>} <span className="question-text">{q.question}</span>
      </legend>
      <p className="hint">{q.multiSelect ? 'Pick one or more.' : 'Pick one.'}</p>
      <ul className="options">
        {q.options.map((o, i) => {
          const checked = draft.selected.includes(o.label);
          return (
            <li key={o.label} className={`option${checked ? ' is-checked' : ''}${o.recommended ? ' is-recommended' : ''}`}>
              <label>
                <input
                  type={type}
                  name={`${name}-q${index}`}
                  checked={checked}
                  onChange={() => onChange(toggleOption(q, draft, o.label))}
                />
                <span className="option-text">
                  <span className="option-label">
                    {props.numbered && i < 9 && (
                      <kbd className="option-key" aria-hidden="true">
                        {i + 1}
                      </kbd>
                    )}
                    {o.display}
                    {o.recommended && <span className="tag tag--accent">Recommended</span>}
                  </span>
                  {o.description && <span className="option-desc">{o.description}</span>}
                </span>
              </label>
            </li>
          );
        })}
        <li className={`option option--other${draft.useOther ? ' is-checked' : ''}`}>
          <label>
            <input
              type={type}
              name={`${name}-q${index}`}
              checked={draft.useOther}
              onChange={() => onChange(chooseOther(q, draft, q.multiSelect ? !draft.useOther : true))}
            />
            <span className="option-text">
              <span className="option-label">Other</span>
              <span className="option-desc">Answer in your own words.</span>
            </span>
          </label>
          {draft.useOther && (
            <input
              ref={otherRef}
              className="option-other-input"
              aria-label={`Your own answer to: ${q.question}`}
              value={draft.other}
              onChange={(e) => onChange({ ...draft, other: e.target.value })}
            />
          )}
        </li>
      </ul>
    </fieldset>
  );
}

export function QuestionAnswer({ prompt, onAnswered, handle, onStale }: Props) {
  const questions = parseQuestions(prompt.input);
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => questions.map(emptyDraft));
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState('');
  // Number keys act on the active question. Its options show the key hints.
  const [active, setActive] = useState(0);
  const { busy, error, submit } = useSubmit(prompt, onAnswered, onStale);
  const { answer, missing } = buildAnswer(questions, drafts);

  const setDraft = (i: number, d: QuestionDraft) => setDrafts((all) => all.map((x, j) => (j === i ? d : x)));

  useImperativeHandle(handle, () => ({
    allowOnce: () => {},
    allowAlways: () => {},
    startDeny: () => setDenying(true),
    // A number key picks an option in the active question. After a single
    // choice the next question becomes active, so 1 then 2 answers two questions.
    pick: (n: number) => {
      const q = questions[active];
      const opt = q?.options[n];
      if (!q || !opt) return;
      setDraft(active, toggleOption(q, drafts[active] ?? emptyDraft(), opt.label));
      if (!q.multiSelect && active < questions.length - 1) setActive(active + 1);
    },
  }));

  if (questions.length === 0) {
    return (
      <div className="prompt">
        <p className="error">ACC could not read the questions in this prompt.</p>
        <pre className="code-block">{JSON.stringify(prompt.input, null, 2)}</pre>
      </div>
    );
  }

  return (
    <form
      className="prompt prompt--question"
      onSubmit={(e) => {
        e.preventDefault();
        if (missing.length === 0) submit(answer);
      }}
    >
      <OutsideNote prompt={prompt} />
      {questions.map((q, i) => (
        <QuestionBlock
          key={q.question}
          q={q}
          index={i}
          draft={drafts[i] ?? emptyDraft()}
          onChange={(d) => setDraft(i, d)}
          numbered={i === active}
          onActivate={() => setActive(i)}
        />
      ))}
      {denying ? (
        <div className="prompt-form">
          <label htmlFor={`deny-${prompt.id}`}>Why not answer? The agent reads this reason.</label>
          <textarea id={`deny-${prompt.id}`} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
          <div className="actions">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || !reason.trim()}
              onClick={() => submit({ decision: 'deny', message: reason.trim() })}
            >
              Decline with this reason
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setDenying(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || missing.length > 0}>
            {questions.length === 1 ? 'Send answer' : 'Send answers'}
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => setDenying(true)}>
            Decline…
          </button>
          {missing.length > 0 && (
            <span className="hint">
              {missing.length === 1 ? 'One question still needs an answer.' : `${missing.length} questions still need an answer.`}
            </span>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}

export function PromptAnswer(props: Props) {
  if (props.prompt.status === 'answer_in_vscode') {
    return (
      <div className="notice" data-testid="answer-in-vscode">
        <p>Answer this prompt in VS Code. The hook stopped waiting, so an answer from ACC can no longer reach the dialog.</p>
        <p>The dialog may still be open in VS Code. Mark this alert done once you have answered it there.</p>
      </div>
    );
  }
  if (props.prompt.status !== 'open') {
    return <p className="muted">This prompt is closed. Its status is {props.prompt.status.replace(/_/g, ' ')}.</p>;
  }
  return isQuestion(props.prompt) ? <QuestionAnswer {...props} /> : <PermissionAnswer {...props} />;
}

/** Loads a prompt by ID and shows the right answer form, or an honest error. */
export function PromptById({
  promptId,
  onAnswered,
  handle,
  onAnswerable,
}: {
  promptId: number;
  onAnswered: (p: Prompt) => void;
  handle?: Ref<PromptHandle | null>;
  /** Reports whether ACC can answer the prompt here. The strip offers Done when it cannot. */
  onAnswerable?: (ok: boolean) => void;
}) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);

  // An outside prompt can change while it is open, such as when its hook gives up (spec section 6.7, item 11).
  useEffect(
    () =>
      subscribeEvents((e) => {
        if ((e.type === 'prompt.updated' || e.type === 'prompt.answered') && e.data.promptId === promptId) setReloads((n) => n + 1);
      }),
    [promptId],
  );

  useEffect(() => {
    let live = true;
    if (reloads === 0) setState('loading');
    sessionsApi.prompt(promptId).then(
      (p) => {
        if (!live) return;
        setPrompt(p);
        setState('ready');
      },
      (e: Error) => {
        if (!live) return;
        setError(e.message);
        setState('error');
      },
    );
    return () => {
      live = false;
    };
  }, [promptId, reloads]);

  const answerable = state === 'loading' || (state === 'ready' && prompt?.status === 'open');
  const report = useRef(onAnswerable);
  report.current = onAnswerable;
  useEffect(() => {
    report.current?.(answerable);
  }, [answerable]);

  if (state === 'loading') return <p className="muted">Loading the prompt…</p>;
  if (state === 'error' || !prompt) {
    return (
      <p className="error">
        ACC could not load this prompt: {error ?? 'unknown error'}. Answer it where the agent runs, or mark the alert done.
      </p>
    );
  }
  return (
    <>
      {stale && (
        <p role="alert" className="notice">
          ACC could not send the answer. {stale}
        </p>
      )}
      <PromptAnswer
        prompt={prompt}
        onAnswered={onAnswered}
        handle={handle}
        onStale={(reason) => {
          setStale(reason);
          setReloads((n) => n + 1);
        }}
      />
    </>
  );
}
