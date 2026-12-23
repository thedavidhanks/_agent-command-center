// The live check for outside conversations (spec section 6.15, items 4 and 9.1).
//
// A conversation is live when its hook is waiting or its record changed in the
// last 10 minutes. Continuing a live conversation would split it into two
// copies, so ACC warns and needs Dave's confirmation.

export const LIVE_WINDOW_MS = 10 * 60_000;

/**
 * A hook point for the outside-session hook (milestone M10). It returns a
 * full sentence when the hook knows that the session is waiting, and null
 * otherwise. ACC also reads open outside prompts from the prompts table.
 */
export type LiveProbe = (sessionId: string) => string | null;

export interface LiveFacts {
  /** Milliseconds since the record last changed, or null when unknown. */
  ageMs: number | null;
  /**
   * For a conversation in VS Code: whether the record grew since the handoff.
   * A record that ACC itself wrote just before the handoff does not count.
   */
  changedSinceHandoff?: boolean;
  openOutsidePrompts: number;
  /** Sentences from LiveProbe hooks. */
  probeReasons?: string[];
}

/** Full sentences that say why a conversation counts as live. An empty list means it is not live. */
export function liveReasons(f: LiveFacts): string[] {
  const reasons: string[] = [];
  const recent = f.ageMs !== null && f.ageMs < LIVE_WINDOW_MS;
  if (recent && f.changedSinceHandoff !== false) {
    const minutes = Math.max(1, Math.round((f.ageMs ?? 0) / 60_000));
    reasons.push(`The conversation record changed ${minutes === 1 ? 'about a minute' : `about ${minutes} minutes`} ago.`);
  }
  if (f.openOutsidePrompts > 0) {
    reasons.push(
      f.openOutsidePrompts === 1
        ? 'A question or permission prompt from this session is waiting in the hook.'
        : `${f.openOutsidePrompts} questions or permission prompts from this session are waiting in the hook.`,
    );
  }
  for (const r of f.probeReasons ?? []) if (r) reasons.push(r);
  return reasons;
}
