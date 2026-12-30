// Types for tasks, worktrees, and git that the server and the browser share
// (spec sections 5, item 3, and 6.13). This file also adds the task events to
// the event bus.

/** Spec section 5, item 3. "waiting" means waiting on Dave. */
export type TaskStatus = 'active' | 'waiting' | 'done';

/**
 * Where a task's conversations work (spec section 6.13, items 5, 9, and 10).
 * 1. "worktree" uses the task's own worktree at .claude/worktrees/<branch>.
 * 2. "main_checkout" uses the project folder and its checked-out branch.
 * 3. "project_folder" is for a project without git.
 */
export type TaskMode = 'worktree' | 'main_checkout' | 'project_folder';

export type TaskSource = 'manual' | 'asana' | 'github_issue';

export interface Task {
  id: number;
  projectId: number;
  name: string;
  description: string | null;
  /** "What does done look like?" (spec section 6.20, item 2). */
  doneCriteria: string | null;
  status: TaskStatus;
  source: TaskSource;
  issueNumber: number | null;
  issueUrl: string | null;
  /** The link to the task's Asana task. Dave can paste it or pick the Asana task (spec section 6.13, item 1.2). */
  asanaUrl: string | null;
  mode: TaskMode;
  branch: string | null;
  baseBranch: string | null;
  /** The worktree folder relative to the project root, such as ".claude/worktrees/issue-3-fix". */
  worktreeRelPath: string | null;
  /** True when git stores the worktree's links as relative paths (spec section 6.13, item 8). */
  worktreeRelative: boolean;
  worktreeRemovedAt: string | null;
  /** When ACC removed the task's empty worktree and branch. The next message recreates them (spec section 6.13, items 13 to 18). */
  branchRemovedAt: string | null;
  /** The git version of the runtime that decided relative or absolute paths. */
  runtimeGitVersion: string | null;
  /** A model pin overrides the model rules (spec section 6.20, item 11). */
  modelPin: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
}

/** What the start button will do (spec section 6.13, items 4 and 8b). */
export interface TaskPreview {
  mode: TaskMode;
  branch: string | null;
  /** True when the branch exists already, so ACC checks it out instead of creating it. */
  branchExists: boolean;
  base: string | null;
  /** The working folder relative to the project root. "" means the project folder. */
  folder: string;
  /** True when ACC will add ".claude/worktrees/" to .git/info/exclude. */
  addsExcludeEntry: boolean;
  /** True when ACC will pass --relative-paths to git worktree add. */
  relativePaths: boolean;
  /** True when the repo's .git/config will change because of relative paths. */
  changesGitConfig: boolean;
  runtimeGitVersion: string | null;
  accGitVersion: string | null;
  /** Each action as one plain-English sentence. */
  actions: string[];
  /** Problems that stop the start button. Empty when the task can start. */
  problems: string[];
  /** A fingerprint of the plan. Creating a task needs the key of the preview that Dave saw. */
  planKey: string;
  /** The Asana task that Dave picked, or null (spec section 6.13, item 1.2). */
  asanaTask?: { gid: string; name: string; url: string } | null;
  /** The text that seeds the task's first message, or null when the task has no name yet. */
  firstMessageSeed?: string | null;
}

export type ChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'type_changed'
  | 'unmerged'
  | 'untracked'
  | 'unknown';

export interface ChangedFile {
  path: string;
  /** The old path of a renamed or copied file. */
  oldPath: string | null;
  status: ChangeStatus;
  /** Null for a binary file. */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface ChangesResult {
  base: string;
  head: string;
  mergeBase: string;
  /** True when the list includes uncommitted work in the task's folder. */
  includesWorkingTree: boolean;
  files: ChangedFile[];
}

export interface DiffResult {
  diff: string;
  truncated: boolean;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  /** Size in bytes for a file or symlink, otherwise null. */
  size: number | null;
}

export interface TreeResult {
  ref: string;
  path: string;
  entries: TreeEntry[];
}

export interface FileContent {
  ref: string;
  path: string;
  size: number;
  content: string;
}

export interface WorktreeInfo {
  /** The path as ACC's container sees it. */
  path: string;
  /** The path relative to the project root, or null when it lies outside. */
  relPath: string | null;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
  /** The ACC task that owns this worktree, or null (spec section 6.13, item 12). */
  taskId: number | null;
  kind: 'main' | 'task' | 'other';
}

export interface BranchRef {
  name: string;
  sha: string;
  upstream: string | null;
}

export interface BranchList {
  defaultBranch: string | null;
  current: { branch: string | null; upstream: string | null; head: string | null } | null;
  local: BranchRef[];
  remote: BranchRef[];
}

export interface UnpushedReport {
  branch: string;
  hasRemotes: boolean;
  /** Commits on the branch that no remote ref holds. */
  count: number;
  /** The newest commits, at most 20. */
  commits: { sha: string; subject: string }[];
}

export interface TaskDoneReport {
  task: Task;
  /** Null when the task has no branch or the branch is gone. */
  unpushed: UnpushedReport | null;
  /** True when the task's worktree still exists and Dave may remove it. */
  canRemoveWorktree: boolean;
}

declare module './events.js' {
  interface ServerEventMap {
    'task.created': { taskId: number; projectId: number };
    'task.updated': { taskId: number; projectId: number; status: TaskStatus };
    'task.worktree_removed': { taskId: number; projectId: number };
    'task.worktree_restored': { taskId: number; projectId: number };
  }
}
