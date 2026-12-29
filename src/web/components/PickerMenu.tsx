// A button that shows the current choice. Its menu flies out from the button,
// as in Claude Code's VS Code panel. The menu opens in the browser's top
// layer, so no scrolling pane clips it.
import { useEffect, useId, useRef, useState } from 'react';
import { CheckIcon, ChevronIcon } from './icons';

export interface PickerOption {
  value: string;
  label: string;
  detail?: string;
  /** Shows the detail as code, such as a model ID. */
  code?: boolean;
}

const EDGE = 8;
const GAP = 6;
/** Below this height above the button, the menu opens on the roomier side. */
const MIN_ABOVE = 220;

/** Puts the menu above the button and inside the window. */
function place(button: HTMLElement, menu: HTMLElement): void {
  const b = button.getBoundingClientRect();
  const above = b.top - GAP - EDGE;
  const below = window.innerHeight - b.bottom - GAP - EDGE;
  const up = above >= MIN_ABOVE || above >= below;
  const width = Math.min(352, window.innerWidth - 2 * EDGE);
  const left = Math.max(EDGE, Math.min(b.left, window.innerWidth - EDGE - width));
  menu.dataset.side = up ? 'top' : 'bottom';
  Object.assign(menu.style, {
    width: `${width}px`,
    left: `${left}px`,
    top: up ? 'auto' : `${b.bottom + GAP}px`,
    bottom: up ? `${window.innerHeight - b.top + GAP}px` : 'auto',
    maxHeight: `${Math.max(up ? above : below, 96)}px`,
  });
  // The menu grows out of the middle of the button.
  menu.style.setProperty('--from-x', `${b.left + b.width / 2 - left}px`);
}

export function PickerMenu({ name, value, text, options, onChoose, busy, title, shortcut, note, testId, buttonRef }: {
  /** What the menu sets, such as "Mode". Screen readers hear it before the current choice. */
  name: string;
  value: string | null;
  /** The current choice, as the button shows it. */
  text: string;
  options: PickerOption[];
  onChoose: (value: string) => void;
  busy?: boolean;
  title?: string;
  shortcut?: string;
  note?: React.ReactNode;
  testId?: string;
  buttonRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const id = useId();
  const own = useRef<HTMLButtonElement>(null);
  const button = buttonRef ?? own;
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  // The button can move while the menu is open, such as when a prompt arrives.
  useEffect(() => {
    if (open && button.current && menu.current) place(button.current, menu.current);
  });
  useEffect(() => {
    if (!open) return;
    const move = () => button.current && menu.current && place(button.current, menu.current);
    window.addEventListener('resize', move);
    window.addEventListener('scroll', move, true);
    return () => {
      window.removeEventListener('resize', move);
      window.removeEventListener('scroll', move, true);
    };
  }, [open, button]);

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
  const close = () => {
    menu.current?.hidePopover();
    button.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    // The page's own shortcuts must not act on a key meant for the menu.
    e.stopPropagation();
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Tab') {
      // Focus goes on from the button.
      close();
      return;
    }
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowDown') list[(at + 1) % list.length]?.focus();
    else if (e.key === 'ArrowUp') list[at <= 0 ? list.length - 1 : at - 1]?.focus();
    else if (e.key === 'Home') list[0]?.focus();
    else if (e.key === 'End') list.at(-1)?.focus();
    else if (/^\S$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const key = e.key.toLowerCase();
      [...list.slice(at + 1), ...list.slice(0, at + 1)].find((el) => el.textContent!.toLowerCase().startsWith(key))?.focus();
    } else return;
    e.preventDefault();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn btn-sm btn-quiet flyout"
        popoverTarget={id}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name}: ${text}`}
        aria-busy={busy}
        aria-keyshortcuts={shortcut}
        title={title}
        data-testid={testId}
        onKeyDown={(e) => {
          if (open || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.click();
        }}
      >
        {text}
        <ChevronIcon />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        className="flyout-menu"
        onKeyDown={onKeyDown}
        onBeforeToggle={(e) => {
          if (e.newState === 'open' && button.current) place(button.current, e.currentTarget);
        }}
        onToggle={(e) => {
          const opened = e.newState === 'open';
          setOpen(opened);
          if (opened) (items().find((el) => el.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
        }}
      >
        <div role="menu" aria-label={name}>
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={o.value === value}
              tabIndex={-1}
              className="flyout-option"
              data-value={o.value}
              onClick={() => {
                close();
                if (o.value !== value) onChoose(o.value);
              }}
            >
              <span className="flyout-option-label">{o.label}</span>
              {o.detail && <span className={`flyout-option-detail${o.code ? ' is-code' : ''}`}>{o.detail}</span>}
              {o.value === value && <CheckIcon />}
            </button>
          ))}
        </div>
        {note && <p className="flyout-note">{note}</p>}
      </div>
    </>
  );
}
