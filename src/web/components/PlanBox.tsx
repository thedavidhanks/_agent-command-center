// A preview that names a change before ACC makes it (CLAUDE.md rule 2): the
// numbered actions, then the problems, then the warnings, then a button that
// names the change. It takes focus when it opens.
import { useEffect, useId, useRef, type ReactNode } from 'react';

export function PlanBox({
  title,
  actions,
  problems,
  warnings = [],
  problemTitle,
  staleText = null,
  confirmLabel,
  busyLabel,
  danger = false,
  busy,
  onConfirm,
  onCancel,
  testId,
  children,
}: {
  title: string;
  actions: string[];
  problems: string[];
  warnings?: string[];
  problemTitle: string;
  /** Set after a 409: the plan changed since Dave saw it. */
  staleText?: string | null;
  confirmLabel: string;
  busyLabel: string;
  danger?: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testId: string;
  /** More details, shown between the warnings and the buttons. */
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="change-preview gh-fill-preview" ref={ref} tabIndex={-1} role="group" aria-labelledby={`${id}-t`} data-testid={testId}>
      <h4 id={`${id}-t`}>{title}</h4>
      {staleText && (
        <p className="notice" role="status">
          {staleText}
        </p>
      )}
      {problems.length > 0 && (
        <div className="problems" role="alert">
          <h4>{problemTitle}</h4>
          <ul className="error-list">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {actions.length > 0 && (
        <ol className="preview-actions">
          {actions.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ol>
      )}
      {warnings.length > 0 && (
        <div className="notice">
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {children}
      <div className="actions">
        <button type="button" className={`btn ${danger ? 'btn-danger' : 'btn-primary'} btn-start`} disabled={busy || problems.length > 0} onClick={onConfirm}>
          {busy ? busyLabel : confirmLabel}
        </button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
