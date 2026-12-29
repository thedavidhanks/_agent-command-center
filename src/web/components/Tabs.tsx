// A tab list with arrow-key movement. The Add project page and the setup
// screen share it.
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  className = '',
  idBase,
  children,
}: {
  tabs: { id: T; label: string; note?: ReactNode }[];
  value: T;
  onChange: (t: T) => void;
  label: string;
  className?: string;
  /** A fixed prefix for the element IDs. */
  idBase?: string;
  children: ReactNode;
}) {
  const auto = useId();
  const base = idBase ?? auto;
  const refs = useRef(new Map<T, HTMLButtonElement>());

  const onKey = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === value);
    const n = tabs.length;
    const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i + n - 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    const next = tabs[to]!.id;
    onChange(next);
    refs.current.get(next)?.focus();
  };

  return (
    <>
      <div role="tablist" aria-label={label} className={`tabs ${className}`} onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t.id}
            ref={(el) => {
              if (el) refs.current.set(t.id, el);
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${t.id}`}
            aria-selected={value === t.id}
            aria-controls={`${base}-panel-${t.id}`}
            tabIndex={value === t.id ? 0 : -1}
            onClick={() => onChange(t.id)}
          >
            {typeof t.note === 'string' ? <span className="tab-label">{t.label}</span> : t.label}
            {typeof t.note === 'string' ? <span className="tab-note">{t.note}</span> : t.note}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${base}-panel-${value}`} aria-labelledby={`${base}-tab-${value}`} className="tab-panel">
        {children}
      </div>
    </>
  );
}
