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
}

export interface TaskPatch {
  name?: string;
  description?: string | null;
  doneCriteria?: string | null;
  status?: TaskStatus;
  modelPin?: string | null;
  asanaUrl?: string | null;
  worktreeRemovedAt?: string;
}

export class TaskStore {
  constructor(private readonly db: Db) {}

  get(id: number): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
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
          created_at, updated_at
        ) VALUES (
          @projectId, @name, @description, @doneCriteria, 'active', @source, @sourceRef, @sourceUrl,
          @issueNumber, @issueUrl, @asanaUrl, @mode, @inMain, @branch, @baseBranch,
          @worktreePath, @worktreeRelPath, @worktreeRelative, @runtimeGitVersion, @modelPin,
          @now, @now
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
