// Keyboard shortcuts for clearing the "needs you" queue (milestone M7 brief,
// item 8). The mapping is pure, so the Vitest suite checks it.

export type QueueAction =
  | 'next'
  | 'prev'
  | 'nextNeed'
  | 'toggle'
  | 'later'
  | 'resolve'
  | 'allowOnce'
  | 'allowAlways'
  | 'deny'
  | 'search'
  | 'help'
  | 'escape';

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** The key is held down and the browser is repeating it. */
  repeat?: boolean;
}

/** Where the key was pressed. */
export interface KeyContext {
  /** Focus is in a text field, a select, or a text area. */
  inField: boolean;
  /** Focus is inside the needs-you bay. Arrow keys move only there, so they still scroll the page elsewhere. */
  inBay: boolean;
}

const LETTERS: Record<string, QueueAction> = {
  j: 'next',
  k: 'prev',
  g: 'nextNeed',
  o: 'toggle',
  l: 'later',
  d: 'resolve',
  y: 'allowOnce',
  a: 'allowAlways',
  n: 'deny',
  '/': 'search',
  '?': 'help',
};

/** Actions that a held key may repeat. Every other action needs a fresh press. */
const REPEATABLE = new Set<QueueAction>(['next', 'prev']);

export function queueKey(e: KeyLike, ctx: KeyContext): QueueAction | null {
  if (e.key === 'Escape') return e.repeat ? null : 'escape';
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (ctx.inField) return null;
  let action: QueueAction | null = null;
  if (ctx.inBay && e.key === 'ArrowDown') action = 'next';
  else if (ctx.inBay && e.key === 'ArrowUp') action = 'prev';
  else action = LETTERS[e.key] ?? null;
  // A held key must not act on the alert that opens next.
  if (action && e.repeat && !REPEATABLE.has(action)) return null;
  return action;
}

/** Picks the option index for a number key, or null. Number keys work only inside the bay (or with nothing focused) and never repeat. */
export function optionKey(e: KeyLike, ctx: KeyContext): number | null {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return null;
  if (ctx.inField || !ctx.inBay) return null;
  if (!/^[1-9]$/.test(e.key)) return null;
  return Number(e.key) - 1;
}

/** Tells a text field apart from a control that the keyboard shortcuts may pass through. */
export function isTextEntry(tag: string, type: string | null, editable: boolean): boolean {
  if (editable) return true;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const t = (type ?? 'text').toLowerCase();
  return !['radio', 'checkbox', 'button', 'submit', 'reset'].includes(t);
}

/** The legend that the help panel shows. */
export const SHORTCUTS: { keys: string[]; does: string }[] = [
  { keys: ['j', '↓'], does: 'Moves to the next row of the list.' },
  { keys: ['k', '↑'], does: 'Moves to the previous row of the list.' },
  { keys: ['o', 'Enter'], does: 'Opens the row.' },
  { keys: ['g'], does: 'Goes to the next item that needs you.' },
  { keys: ['l'], does: 'Moves the alert to Later.' },
  { keys: ['d'], does: 'Marks the alert done. A prompt alert offers Done only when ACC cannot answer it.' },
  { keys: ['y'], does: 'Allows a permission prompt once.' },
  { keys: ['a'], does: 'Allows a permission prompt always.' },
  { keys: ['n'], does: 'Starts a denial, so you can type the reason.' },
  { keys: ['1', '…', '9'], does: 'Picks an option in the active question. Focus must be on this page outside a field, or nowhere.' },
  { keys: ['/'], does: 'Moves to the search bar.' },
  { keys: ['?'], does: 'Shows or hides this list.' },
  { keys: ['Shift', 'Tab'], does: 'Changes the permission mode of a conversation. Focus must be in its message box or its message list.' },
  { keys: ['Esc'], does: 'Leaves a field or closes this list.' },
];

/** Moves a selection through a list. It stops at both ends. */
export function step<T>(ids: T[], current: T | null, delta: 1 | -1): T | null {
  if (ids.length === 0) return null;
  const i = current === null ? -1 : ids.indexOf(current);
  if (i === -1) return delta === 1 ? ids[0]! : ids[ids.length - 1]!;
  const next = Math.min(ids.length - 1, Math.max(0, i + delta));
  return ids[next]!;
}
