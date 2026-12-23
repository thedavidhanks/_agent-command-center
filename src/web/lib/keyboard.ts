// Keyboard shortcuts for clearing the "needs you" queue (milestone M7 brief,
// item 8). The mapping is pure, so the Vitest suite checks it.

export type QueueAction =
  | 'next'
  | 'prev'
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
  o: 'toggle',
  l: 'later',
  d: 'resolve',
  y: 'allowOnce',
  a: 'allowAlways',
  n: 'deny',
  '/': 'search',
  '?': 'help',
};

export function queueKey(e: KeyLike, ctx: KeyContext): QueueAction | null {
  if (e.key === 'Escape') return 'escape';
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (ctx.inField) return null;
  if (ctx.inBay && e.key === 'ArrowDown') return 'next';
  if (ctx.inBay && e.key === 'ArrowUp') return 'prev';
  return LETTERS[e.key] ?? null;
}

/** The legend that the help panel shows. */
export const SHORTCUTS: { keys: string[]; does: string }[] = [
  { keys: ['j', '↓'], does: 'Moves to the next alert.' },
  { keys: ['k', '↑'], does: 'Moves to the previous alert.' },
  { keys: ['o', 'Enter'], does: 'Opens or closes the alert.' },
  { keys: ['l'], does: 'Moves the alert to Later.' },
  { keys: ['d'], does: 'Marks the alert done when it is not a prompt.' },
  { keys: ['y'], does: 'Allows a permission prompt once.' },
  { keys: ['a'], does: 'Allows a permission prompt always.' },
  { keys: ['n'], does: 'Starts a denial, so you can type the reason.' },
  { keys: ['1', '…', '9'], does: 'Picks an option in an open question.' },
  { keys: ['/'], does: 'Moves to the search bar.' },
  { keys: ['?'], does: 'Shows or hides this list.' },
  { keys: ['Esc'], does: 'Leaves a field or closes this list.' },
];

/** Moves a selection through a list. It stops at both ends. */
export function step(ids: number[], current: number | null, delta: 1 | -1): number | null {
  if (ids.length === 0) return null;
  const i = current === null ? -1 : ids.indexOf(current);
  if (i === -1) return delta === 1 ? ids[0]! : ids[ids.length - 1]!;
  const next = Math.min(ids.length - 1, Math.max(0, i + delta));
  return ids[next]!;
}
