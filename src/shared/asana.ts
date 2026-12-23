// Types for the read-only Asana integration that the server and the browser
// share (spec sections 6.10, items 8 to 10, and 6.13, item 1.2). ACC only
// reads Asana. It never creates, changes, or comments on an Asana task.

/** The two Asana accounts. A project with the account "none" has no Asana workspace. */
export type AsanaAccount = 'work' | 'personal';

export const ASANA_ACCOUNTS: readonly AsanaAccount[] = ['work', 'personal'];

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

/** The result of the most recent token test. */
export interface AsanaLastTest {
  ok: boolean;
  at: string;
  message: string;
}

/** One account's Asana settings. It never holds the token. */
export interface AsanaAccountStatus {
  account: AsanaAccount;
  configured: boolean;
  workspaceGid: string | null;
  workspaceName: string | null;
  savedAt: string | null;
  lastTest: AsanaLastTest | null;
}

export interface AsanaTestResult {
  ok: boolean;
  userName: string | null;
  workspaces: AsanaWorkspace[];
  message: string;
}

/** What saving a token returns. Dave picks a workspace when the list holds more than one. */
export interface AsanaSaveResult {
  account: AsanaAccountStatus;
  workspaces: AsanaWorkspace[];
}

export interface AsanaTaskList {
  tasks: AsanaTask[];
  workspace: AsanaWorkspace;
}
