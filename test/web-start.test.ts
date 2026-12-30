// Tests for Home's one-step New conversation (spec section 6.16, item 1.6).
import { describe, expect, it } from 'vitest';
import type { TaskPreview } from '../src/shared/tasks.js';
import { startPlanText, taskNameFrom } from '../src/web/lib/start-logic.js';

describe('taskNameFrom', () => {
  it.each([
    ['', ''],
    ['  \n ', ''],
    ['Fix the login. Then test it.', 'Fix the login'],
    ['Why does v1.2 fail? Look at src/app.ts.', 'Why does v1.2 fail?'],
    ['\n\nFirst line\nSecond line', 'First line'],
    ['...', '...'],
  ])('names %j as %j', (prompt, name) => expect(taskNameFrom(prompt)).toBe(name));

  it('cuts a long sentence between words', () => {
    const name = taskNameFrom('word '.repeat(60));
    expect(name.length).toBeLessThanOrEqual(80);
    expect(name).toMatch(/word…$/);
    expect(taskNameFrom('x'.repeat(300))).toHaveLength(80);
  });
});

describe('startPlanText', () => {
  const base = { mode: 'worktree', branch: 'fix-it', branchExists: false, base: 'main', folder: '.claude/worktrees/fix-it', addsExcludeEntry: false, changesGitConfig: false } as TaskPreview;
  it('names the branch and the folder, and every other change', () => {
    expect(startPlanText(base)).toBe('Start creates the branch fix-it from main and the folder .claude/worktrees/fix-it.');
    const all = startPlanText({ ...base, addsExcludeEntry: true, changesGitConfig: true });
    expect(all).toContain('.git/info/exclude');
    expect(all).toContain('git config');
    expect(startPlanText({ ...base, mode: 'project_folder' })).toContain('no branch');
  });
});
