// Types for the read-only Asana integration that the server and the browser
// share (spec sections 6.10, items 8 to 10, and 6.13, item 1.2). ACC only
// reads Asana. It never creates, changes, or comments on an Asana task.

export interface AsanaWorkspace {
  gid: string;
  name: string;
}

export interface AsanaTask {
  gid: string;
  name: string;
  /** The task's description. ACC cuts it at 20000 characters. */
  notes: string;
  /** The task's permalink. It is "" when Asana returned no https link. */
  url: string;
  /** The due date as YYYY-MM-DD, or null. */
  dueOn: string | null;
  workspaceGid: string | null;
  /** The assignee's gid. Only a single-task lookup fills it. */
  assigneeGid?: string | null;
}

export interface AsanaTaskList {
  tasks: AsanaTask[];
  workspace: AsanaWorkspace;
}
