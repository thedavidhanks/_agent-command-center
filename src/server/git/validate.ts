// Checks every ref and path that reaches a git command line. User input must
// never become a git option, and a path must never leave the repo.
//
// The git service also passes "--" or "--end-of-options" before user values,
// so these checks are a second wall, not the only one.

import { InvalidInputError } from './errors.js';

export { InvalidInputError };

// Characters that git refuses in ref names, plus a few that we never need.
// See git-check-ref-format(1).
const BAD_REF_CHARS = /[\x00-\x20\x7f~^:?*[\\]/;

/**
 * Checks a ref that names an existing commit, such as "main", "origin/main",
 * "refs/heads/x", "HEAD", or a commit ID. Returns the ref unchanged.
 */
export function assertRef(ref: unknown, what = 'ref'): string {
  if (typeof ref !== 'string' || ref.length === 0) throw new InvalidInputError(`The ${what} is empty.`);
  if (ref.length > 250) throw new InvalidInputError(`The ${what} is too long.`);
  if (ref.startsWith('-')) throw new InvalidInputError(`The ${what} must not start with "-".`);
  if (BAD_REF_CHARS.test(ref)) throw new InvalidInputError(`The ${what} "${ref}" has a character that git does not allow.`);
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//')) {
    throw new InvalidInputError(`The ${what} "${ref}" is not a valid git ref.`);
  }
  if (ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock') || ref === '@') {
    throw new InvalidInputError(`The ${what} "${ref}" is not a valid git ref.`);
  }
  if (ref.split('/').some((part) => part.startsWith('.'))) {
    throw new InvalidInputError(`The ${what} "${ref}" has a part that starts with ".".`);
  }
  return ref;
}

const BRANCH_CHARS = /^[A-Za-z0-9._/-]+$/;

/**
 * Checks a name for a new branch. It is stricter than assertRef, because the
 * name also becomes a folder under .claude/worktrees (spec section 6.13, item 5).
 */
export function assertBranchName(name: unknown): string {
  const ref = assertRef(name, 'branch name');
  if (ref.length > 100) throw new InvalidInputError('The branch name is longer than 100 characters.');
  if (!BRANCH_CHARS.test(ref)) {
    throw new InvalidInputError('A branch name may use only letters, digits, ".", "_", "-", and "/".');
  }
  if (ref === 'HEAD' || ref.startsWith('refs/') || ref.split('/').some((p) => p.startsWith('-'))) {
    throw new InvalidInputError(`"${ref}" can't be used as a branch name.`);
  }
  return ref;
}

/**
 * Normalizes a path inside a repo. It returns "" for the repo root and a path
 * with forward slashes otherwise. It rejects absolute paths, ".." parts, the
 * .git folder, backslashes, and control characters.
 */
export function normalizeRepoPath(p: unknown): string {
  if (p === undefined || p === null) return '';
  if (typeof p !== 'string') throw new InvalidInputError('The path must be text.');
  if (p.length > 4096) throw new InvalidInputError('The path is too long.');
  if (/[\x00-\x1f\x7f\\]/.test(p)) throw new InvalidInputError('The path has a character that is not allowed.');
  if (p.startsWith('/')) throw new InvalidInputError('The path must be relative to the repo.');
  const parts: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new InvalidInputError('The path must stay inside the repo.');
    if (part.toLowerCase() === '.git') throw new InvalidInputError('The path must not enter the .git folder.');
    parts.push(part);
  }
  return parts.join('/');
}
