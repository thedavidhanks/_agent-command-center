// Reads and writes the tasks table (spec sections 5, item 3, and 6.18).
import type { Task, TaskMode, TaskSource, TaskStatus } from '../../shared/tasks.js';
import type { Db } from '../db/index.js';

interface TaskRow {
  id: number;
  project_id: number;
  title: string;
  description: string | null;
  done_criteria: string | null;
  status: TaskStatus;
  source: TaskSource;
  issue_number: number | null;
  issue_url: string | null;
  asana_url: string | null;
  work_mode: TaskMode;
  branch: string | null;
  base_branch: string | null;
  worktree_rel_path: string | null;
  worktree_relative: number;
  worktree_removed_at: string | null;
  branch_start_commit: string | null;
  branch_removed_at: string | null;
  runtime_git_version: string | null;
  model_pin: string | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.title,
    description: row.description,
    doneCriteria: row.done_criteria,
    status: row.status,
    source: row.source,
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    asanaUrl: row.asana_url,
    mode: row.work_mode,
    branch: row.branch,
    baseBranch: row.base_branch,
    worktreeRelPath: row.worktree_rel_path,
    worktreeRelative: row.worktree_relative === 1,
    worktreeRemovedAt: row.worktree_removed_at,
    branchRemovedAt: row.branch_removed_at,
    runtimeGitVersion: row.runtime_git_version,
    modelPin: row.model_pin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: row.done_at,
  };
}

export interface NewTask {
  projectId: number;
  name: string;
  description: string | null;
  doneCriteria: string | null;
  source: TaskSource;
  /** The Asana task's gid for an "asana" task. A "github_issue" task stores its issue number instead. */
  sourceRef?: string | null;
  issueNumber: number | null;
  issueUrl: string | null;
  asanaUrl: string | null;
  mode: TaskMode;
  branch: string | null;
  baseBranch: string | null;
  worktreeRelPath: string | null;
  /** The worktree path that ACC's container sees. */
  worktreePath: string | null;
  worktreeRelative: boolean;
  runtimeGitVersion: string | null;
  modelPin: string | null;
  /** The commit that a branch started from, when ACC created the branch. */
  branchStartCommit?: string | null;
}

export interface TaskPatch {
  name?: string;
  description?: string | null;
  doneCriteria?: string | null;
  status?: TaskStatus;
  modelPin?: string | null;
  asanaUrl?: string | null;
  worktreeRemovedAt?: string | null;
  branchRemovedAt?: string | null;
  branchStartCommit?: string | null;
}

export class TaskStore {
  constructor(private readonly db: Db) {}

  get(id: number): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  /** The commit that the task's branch started from, or null when ACC did not create the branch. */
  branchStartCommit(id: number): string | null {
    const row = this.db.prepare('SELECT branch_start_commit AS c FROM tasks WHERE id = ?').get(id) as { c: string | null } | undefined;
    return row?.c ?? null;
  }

  /**
   * Tasks whose worktree ACC may remove, with no activity since `before`: no
   * change of the task and nothing new in its conversations (spec section
   * 6.13, item 13).
   */
  idleWithOwnBranch(before: string): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks t
         WHERE work_mode = 'worktree' AND branch_start_commit IS NOT NULL AND worktree_removed_at IS NULL AND updated_at < @before
           AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.task_id = t.id AND (c.updated_at >= @before OR c.last_activity_at >= @before))
         ORDER BY id`,
      )
      .all({ before }) as TaskRow[];
    return rows.map(toTask);
  }

  listByProject(projectId: number): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE project_id = ?
         ORDER BY CASE status WHEN 'waiting' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, created_at DESC, id DESC`,
      )
      .all(projectId) as TaskRow[];
    return rows.map(toTask);
  }

  insert(t: NewTask, now: string = new Date().toISOString()): Task {
    const info = this.db
      .prepare(
        `INSERT INTO tasks (
          project_id, title, description, done_criteria, status, source, source_ref, source_url,
          issue_number, issue_url, asana_url, work_mode, work_in_main_checkout, branch, base_branch,
          worktree_path, worktree_rel_path, worktree_relative, runtime_git_version, model_pin,
          branch_start_commit, created_at, updated_at
        ) VALUES (
          @projectId, @name, @description, @doneCriteria, 'active', @source, @sourceRef, @sourceUrl,
          @issueNumber, @issueUrl, @asanaUrl, @mode, @inMain, @branch, @baseBranch,
          @worktreePath, @worktreeRelPath, @worktreeRelative, @runtimeGitVersion, @modelPin,
          @branchStartCommit, @now, @now
        )`,
      )
      .run({
        ...t,
        sourceRef:
          t.source === 'github_issue' && t.issueNumber !== null
            ? String(t.issueNumber)
            : t.source === 'asana'
              ? (t.sourceRef ?? null)
              : null,
        sourceUrl: t.source === 'github_issue' ? t.issueUrl : t.source === 'asana' ? t.asanaUrl : null,
        branchStartCommit: t.branchStartCommit ?? null,
        inMain: t.mode === 'main_checkout' ? 1 : 0,
        worktreeRelative: t.worktreeRelative ? 1 : 0,
        now,
      });
    return this.get(Number(info.lastInsertRowid))!;
  }

  patch(id: number, p: TaskPatch, now: string = new Date().toISOString()): Task | null {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id, now };
    const add = (col: string, key: string, value: unknown) => {
      sets.push(`${col} = @${key}`);
      params[key] = value;
    };
    if (p.name !== undefined) add('title', 'name', p.name);
    if (p.description !== undefined) add('description', 'description', p.description);
    if (p.doneCriteria !== undefined) add('done_criteria', 'doneCriteria', p.doneCriteria);
    if (p.modelPin !== undefined) add('model_pin', 'modelPin', p.modelPin);
    if (p.asanaUrl !== undefined) add('asana_url', 'asanaUrl', p.asanaUrl);
    if (p.worktreeRemovedAt !== undefined) add('worktree_removed_at', 'worktreeRemovedAt', p.worktreeRemovedAt);
    if (p.branchRemovedAt !== undefined) add('branch_removed_at', 'branchRemovedAt', p.branchRemovedAt);
    if (p.branchStartCommit !== undefined) add('branch_start_commit', 'branchStartCommit', p.branchStartCommit);
    if (p.status !== undefined) {
      add('status', 'status', p.status);
      // done_at records when the task last became done. Reopening clears it.
      sets.push(p.status === 'done' ? "done_at = CASE WHEN status = 'done' THEN done_at ELSE @now END" : 'done_at = NULL');
    }
    if (sets.length === 0) return this.get(id);
    sets.push('updated_at = @now');
    const info = this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = @id`).run(params);
    return info.changes > 0 ? this.get(id) : null;
  }
}
