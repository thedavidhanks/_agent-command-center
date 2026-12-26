// The permission modes as the chat panel shows them (spec section 6.7, item
// 16). The functions are pure, so the Vitest suite checks them.
import type { PermissionMode } from '../../shared/sessions.js';

export const MODE_HELP: Record<PermissionMode, string> = {
  acceptEdits: 'The agent edits files without asking. It asks before other actions, unless a rule allows them.',
  plan: 'The agent reads and plans. It changes nothing until you approve the plan.',
  default: 'The agent asks before each file edit and command, unless a rule allows it.',
  auto: 'The agent works without asking. A safety check blocks risky actions, and ACC still blocks merges and pushes to the main branch.',
};

/** The mode that Shift+Tab goes to, out of the modes that the model offers. The last mode leads back to the first. */
export function nextMode(mode: PermissionMode, modes: readonly PermissionMode[]): PermissionMode {
  return modes[(modes.indexOf(mode) + 1) % modes.length]!;
}

/** True for Shift+Tab without another modifier key. */
export function isModeKey(e: { key: string; shiftKey: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): boolean {
  return e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
}
