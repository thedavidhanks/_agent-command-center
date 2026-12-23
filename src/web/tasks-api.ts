// Browser helpers for the task, branch, and file API (spec section 6.13).
import type {
  BranchList,
  ChangesResult,
  DiffResult,
  FileContent,
  GitHubIssue,
  Task,
  TaskDoneReport,
  TaskPreview,
  TreeResult,
  WorktreeInfo,
} from '../shared/tasks';
import type { Project } from '../shared/types';

/** An API error that keeps the response body, such as a fresh preview after a 409. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: { error?: string; details?: { preview?: TaskPreview } } | null,
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as T & { error?: string };
  if (!res.ok) throw new ApiError(data?.error ?? `${method} ${url} failed with ${res.status}`, res.status, data);
  return data;
}

export interface StartForm {
  name: string;
  description?: string | null;
  doneCriteria?: string | null;
  mode?: 'worktree' | 'main_checkout';
  branch?: string | null;
  base?: string | null;
  modelPin?: string | null;
  asanaUrl?: string | null;
  issue?: { number: number; title: string; url?: string | null; body?: string | null } | null;
  /** The picked Asana task. The server copies its title and notes into the first message (spec section 6.13, item 1.2). */
  asanaTaskGid?: string | null;
}

export interface WorkingFolder {
  relPath: string;
  mode: Task['mode'];
  branch: string | null;
  worktreeRemoved: boolean;
}

const q = (v: string | undefined) => (v ? encodeURIComponent(v) : '');

export const tasksApi = {
  project: (id: number) => call<{ project: Project }>('GET', `/api/projects/${id}`).then((r) => r.project),
  list: (projectId: number) => call<{ tasks: Task[] }>('GET', `/api/projects/${projectId}/tasks`).then((r) => r.tasks),
  preview: (projectId: number, form: StartForm) =>
    call<{ preview: TaskPreview }>('POST', `/api/projects/${projectId}/tasks/preview`, form).then((r) => r.preview),
  create: (projectId: number, form: StartForm, planKey: string) =>
    call<{ task: Task }>('POST', `/api/projects/${projectId}/tasks`, { ...form, planKey }).then((r) => r.task),
  branches: (projectId: number) =>
    call<{ branches: BranchList }>('GET', `/api/projects/${projectId}/branches`).then((r) => r.branches),
  worktrees: (projectId: number) =>
    call<{ worktrees: WorktreeInfo[] }>('GET', `/api/projects/${projectId}/worktrees`).then((r) => r.worktrees),
  issues: (projectId: number) =>
    call<{ issues: GitHubIssue[] }>('GET', `/api/projects/${projectId}/issues`).then((r) => r.issues),
  task: (id: number) => call<{ task: Task; workingFolder: WorkingFolder }>('GET', `/api/tasks/${id}`),
  update: (id: number, patch: Partial<Pick<Task, 'name' | 'description' | 'doneCriteria' | 'modelPin' | 'asanaUrl'>> & { status?: 'active' | 'waiting' }) =>
    call<{ task: Task }>('PATCH', `/api/tasks/${id}`, patch).then((r) => r.task),
  done: (id: number) => call<TaskDoneReport>('POST', `/api/tasks/${id}/done`),
  doneReport: (id: number) => call<TaskDoneReport>('GET', `/api/tasks/${id}/done-report`),
  removeWorktree: (id: number) => call<TaskDoneReport>('POST', `/api/tasks/${id}/worktree/remove`, { confirm: true }),
  changes: (id: number) => call<{ changes: ChangesResult }>('GET', `/api/tasks/${id}/changes`).then((r) => r.changes),
  diff: (id: number, path?: string) => call<DiffResult>('GET', `/api/tasks/${id}/diff${path ? `?path=${q(path)}` : ''}`),
  tree: (id: number, path?: string) => call<TreeResult>('GET', `/api/tasks/${id}/tree?path=${q(path)}`),
  file: (id: number, path: string) => call<FileContent>('GET', `/api/tasks/${id}/file?path=${q(path)}`),
};
