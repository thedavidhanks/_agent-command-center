// One alert in Home's right panel (spec section 6.9). It names what waits,
// shows how to fix or answer it, and offers Later and Done.
import { useId, useState } from 'react';
import { needsAction, type Alert } from '../../shared/alerts';
import type { Prompt } from '../../shared/sessions';
import { alertTerminalSignin } from '../../shared/terminal';
import { plural, waited } from '../lib/format';
import { alertButtonLabel } from '../lib/terminal-logic';
import { useTerminal } from '../terminal-store';
import { ChevronIcon, CopyIcon, TerminalIcon } from './icons';
import { PromptById, type PromptHandle } from './PromptAnswer';

export const KIND_LABEL: Record<Alert['kind'], string> = {
  signin: 'Sign-in',
  signin_reminder: 'Reminder',
  question: 'Question',
  permission: 'Permission',
  runtime_failed: 'Runtime',
  conversation_error: 'Error',
  container_choice: 'Container',
  task_done: 'Ready to review',
};

/** The holder colour of a strip. */
export const KIND_TONE: Record<Alert['kind'], string> = {
  signin: 'signin',
  signin_reminder: 'signin',
  question: 'question',
  permission: 'permission',
  runtime_failed: 'failure',
  conversation_error: 'failure',
  container_choice: 'container',
  task_done: 'done',
};

/** True for an alert that a prompt form answers. A closing question takes a message instead. */
export const isPrompt = (a: Alert) => (a.kind === 'question' || a.kind === 'permission') && !a.meta.closingQuestion;

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm btn-quiet"
      onClick={() =>
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => {},
        )
      }
    >
      <CopyIcon /> {done ? 'Copied' : 'Copy'}
    </button>
  );
}

interface Props {
  alert: Alert;
  projectName: string | null;
  onLater: () => void;
  onResolve: () => void;
  onAnswered: (p: Prompt) => void;
  /** ACC cannot answer this prompt alert, so Done dismisses it. */
  dismissable: boolean;
  onAnswerable: (ok: boolean) => void;
  handle: React.Ref<PromptHandle | null>;
  /** More actions, such as a link to the project. */
  links?: React.ReactNode;
}

export function AlertCard(props: Props) {
  const { alert } = props;
  const terminal = useTerminal();
  // A sign-in alert or reminder opens the browser terminal (spec section 6.8, items 3 and 9).
  const signin = alertTerminalSignin(alert);
  const meta: string[] = [];
  if (props.projectName) meta.push(props.projectName);
  if (alert.runtimeId && !isPrompt(alert)) meta.push(alert.runtimeId);
  return (
    <section
      className={`strip alert-card strip--${KIND_TONE[alert.kind]} is-open`}
      aria-labelledby={`alert-title-${alert.id}`}
      data-alert-id={alert.id}
      data-testid="alert-card"
    >
      <span className="strip-kind">{KIND_LABEL[alert.kind]}</span>
      <div className="strip-main strip-main--static">
        <h3 className="strip-title" id={`alert-title-${alert.id}`}>
          {alert.title}
        </h3>
        <span className="strip-meta">
          {meta.map((m) => (
            <span key={m}>{m}</span>
          ))}
          {alert.meta.source === 'outside' && <span className="tag">started in VS Code</span>}
          {alert.meta.answerInVscode && <span className="tag tag--warn">answer in VS Code</span>}
          {alert.kind === 'permission' && alert.helpersActive && <span className="tag">helpers still working</span>}
          {alert.postponed && <span className="tag">later</span>}
        </span>
      </div>
      <span className="strip-time" title={`Waiting since ${new Date(alert.createdAt).toLocaleString()}`}>
        {waited(alert.createdAt)}
      </span>
      <div className="strip-body">
        {/* The question form below repeats a question's text. */}
        {alert.body && (!isPrompt(alert) || alert.kind !== 'question' || alert.promptId === null || props.dismissable) && <p className="strip-text">{alert.body}</p>}
        {alert.meta.closingQuestion && <p className="hint">The agent waits for your reply. Write it in the message box below.</p>}
        {alert.meta.error && alert.meta.error !== alert.body && <pre className="code-block">{alert.meta.error}</pre>}
        {signin && (
          <div className="actions fix-terminal">
            <button
              type="button"
              className="btn btn-sm"
              data-testid="alert-terminal"
              onClick={(e) => terminal.open({ purpose: 'signin-alert', id: String(alert.id) }, { opener: e.currentTarget })}
            >
              <TerminalIcon /> {alertButtonLabel(signin)}
            </button>
          </div>
        )}
        {alert.fixCommand && (
          <div className="fix">
            <span className="prompt-label">{signin ? 'Or run it yourself' : 'Fix it with'}</span>
            <code className="code-inline">{alert.fixCommand}</code>
            <CopyButton text={alert.fixCommand} />
            {alert.meta.runtimes && alert.meta.runtimes.length > 0 && (
              <span className="hint">One sign-in fixes {alert.meta.runtimes.join(', ')}.</span>
            )}
          </div>
        )}
        {isPrompt(alert) && alert.promptId !== null && (
          <PromptById
            promptId={alert.promptId}
            onAnswered={props.onAnswered}
            handle={props.handle}
            onAnswerable={props.onAnswerable}
          />
        )}
        {isPrompt(alert) && alert.promptId === null && (
          <p className="notice">ACC no longer holds this prompt. Answer it where the agent runs, or mark it done.</p>
        )}
        <div className="actions strip-actions">
          {!alert.postponed && needsAction(alert) && (
            <button type="button" className="btn" onClick={props.onLater}>
              Later <kbd>l</kbd>
            </button>
          )}
          {(!isPrompt(alert) || props.dismissable) && (
            <button type="button" className={`btn${alert.meta.closingQuestion ? '' : ' btn-primary'}`} onClick={props.onResolve}>
              {alert.meta.closingQuestion ? 'No reply needed' : needsAction(alert) ? 'Done' : 'Mark reviewed'} <kbd>d</kbd>
            </button>
          )}
          {props.links}
        </div>
      </div>
    </section>
  );
}

/**
 * The open alerts above Home's message box (spec section 6.16, item 1.11). A bar
 * folds them so Dave can read the conversation log. Folding only hides the
 * cards, so a half-written answer stays.
 */
export function AlertDock({
  count,
  folded,
  onFold,
  children,
}: {
  count: number;
  folded: boolean;
  onFold: (folded: boolean) => void;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className={`chat-alerts${folded ? ' is-folded' : ''}`} data-testid="alert-dock">
      <button
        type="button"
        className="chat-alerts-bar"
        aria-expanded={!folded}
        aria-controls={id}
        onClick={() => onFold(!folded)}
        data-testid="alert-dock-toggle"
      >
        <ChevronIcon open={!folded} />
        <span className="chat-alerts-count">{plural(count, 'item needs', 'items need')} you</span>
        <span className="chat-alerts-action">{folded ? 'Show' : 'Hide'}</span>
      </button>
      <div id={id} className="chat-alerts-list" hidden={folded}>
        {children}
      </div>
    </div>
  );
}
