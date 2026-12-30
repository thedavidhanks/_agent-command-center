// The rules of Home's one-step New conversation (spec section 6.16, item 1.6).
import type { TaskPreview } from '../../shared/tasks.js';

const MAX_NAME = 80;

/** A task's name from a prompt: its first sentence, cut between words. "" when the prompt has no text. */
export function taskNameFrom(prompt: string): string {
  const line = prompt
    .split('\n')
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .find(Boolean);
  if (!line) return '';
  const sentence = (/^.+?[.?!](?=\s|$)/.exec(line)?.[0] ?? line).replace(/[.:]+$/, '') || line;
  if (sentence.length <= MAX_NAME) return sentence;
  const cut = sentence.slice(0, MAX_NAME - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > MAX_NAME / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** What Start will create or change, in plain sentences. Pressing Start approves it (anti-goal 2). */
export function startPlanText(p: TaskPreview): string {
  if (p.mode !== 'worktree') return 'The agent works in the project folder. Start creates no branch and no worktree.';
  const parts = [
    p.branchExists
      ? `Start checks out the branch ${p.branch} in the new folder ${p.folder}.`
      : `Start creates the branch ${p.branch} from ${p.base} and the folder ${p.folder}.`,
  ];
  if (p.addsExcludeEntry) parts.push('It adds .claude/worktrees/ to .git/info/exclude, which git never commits.');
  if (p.changesGitConfig) parts.push("It also changes the repo's git config. Git older than 2.48 then can't work in this repo.");
  return parts.join(' ');
}
