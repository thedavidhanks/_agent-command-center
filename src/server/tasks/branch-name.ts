// Branch name proposals (spec section 6.13, item 2). A task from a GitHub
// issue gets "issue-<number>-<short-title>". Any other task gets a short form
// of its name. Dave can edit the proposal.

/** Words that add nothing to a branch name. */
const FILLER = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'at', 'with', 'is', 'be']);

/**
 * Turns free text into a short branch slug. It keeps at most maxWords words
 * and maxLength characters, and it cuts only between words.
 */
export function shortSlug(text: string, maxWords = 5, maxLength = 40): string {
  const words = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const meaningful = words.filter((w) => !FILLER.has(w));
  const chosen = (meaningful.length > 0 ? meaningful : words).slice(0, maxWords);
  let slug = '';
  for (const w of chosen) {
    const next = slug ? `${slug}-${w}` : w;
    if (next.length > maxLength) {
      if (!slug) slug = w.slice(0, maxLength);
      break;
    }
    slug = next;
  }
  return slug;
}

export interface BranchProposalInput {
  name: string;
  issue?: { number: number; title: string } | null;
}

export function proposeBranchName(input: BranchProposalInput): string {
  if (input.issue) {
    const title = shortSlug(input.issue.title, 4, 30);
    return title ? `issue-${input.issue.number}-${title}` : `issue-${input.issue.number}`;
  }
  return shortSlug(input.name) || 'task';
}

/** Adds "-2", "-3", and so on until isTaken returns false. */
export async function uniqueBranchName(proposal: string, isTaken: (name: string) => Promise<boolean>): Promise<string> {
  if (!(await isTaken(proposal))) return proposal;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${proposal}-${n}`;
    if (!(await isTaken(candidate))) return candidate;
  }
  return `${proposal}-${Date.now()}`;
}
