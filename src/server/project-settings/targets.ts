// Production targets (spec section 6.7, items 17.3 and 19).
//
// The projects table stores production_targets_json as an array of
// { kind, value, note } objects, which the project settings page writes.
// Older rows may hold plain strings. The baseline PreToolUse check needs the
// Salesforce org aliases, so this reader is the one place that turns the
// stored format into that list. A reader that dropped objects would fail
// open and let a deploy to production through.

/** Returns the Salesforce org aliases or user names that the project names as production. */
export function salesforceProductionOrgs(raw: string | null | undefined): string[] {
  let v: unknown;
  try {
    v = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const t of v) {
    // A legacy plain string counts as a Salesforce org, which is the safe side.
    const value =
      typeof t === 'string'
        ? t
        : typeof t === 'object' && t !== null && (t as { kind?: unknown }).kind === 'salesforce-org' && typeof (t as { value?: unknown }).value === 'string'
          ? (t as { value: string }).value
          : null;
    const trimmed = value?.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}
