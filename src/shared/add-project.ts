// Types for adding a project by its folder or by its git origin (milestone
// M19). Dave decided on 2026-12-23 that ACC never scans the workspace. He adds
// each project himself. The server and the browser share these types.
import type { Account, Project, ProjectKind, RuntimeChoice } from './types.js';

/** What a project folder holds, as the preview shows it. */
export interface FolderFactsView {
  /** The folder relative to the workspace. */
  relPath: string;
  /** The folder inside ACC's container, such as /workspace/garden-planner. */
  containerPath: string;
  /** The folder on the host, or null when HOST_WORKSPACE_DIR is unset. */
  hostPath: string | null;
  name: string;
  slug: string;
  kind: ProjectKind;
  hasGit: boolean;
  gitRemote: string | null;
  hasDevcontainer: boolean;
  hasClaudeFiles: boolean;
  /** Host conversation folders that ACC confirmed for this path. */
  conversationFolders: number;
  /** The runtime that ACC would use. */
  runtime: RuntimeChoice;
  /** The project that holds this folder, when one is added already. */
  parentRelPath: string | null;
}

export interface AddFolderInput {
  /** A host path, a path under the workspace mount, or a path relative to the workspace. */
  path: string;
  account: Account;
}

export interface AddFolderPreview {
  /** Null when ACC could not resolve the path. */
  folder: FolderFactsView | null;
  account: Account;
  /** The account that the remote's owner suggests, or null. */
  suggestedAccount: Account | null;
  /** Each step as one plain-English sentence. */
  actions: string[];
  warnings: string[];
  /** Problems that stop the add. */
  problems: string[];
  planKey: string;
}

export interface AddFolderResult {
  project: Project;
  /** Full sentences about what ACC did. */
  messages: string[];
}

export type CloneProvider = 'github' | 'bitbucket' | 'nas' | 'other';

export interface AddCloneInput {
  url: string;
  account: Account;
  /** The project's slug, which also names its volume. The default comes from the repo name. */
  slug?: string | null;
}

/** Where a cloned project lives: its own Docker volume (Dave's decision of 2026-12-23). */
export interface VolumePlace {
  /** The Docker volume, such as acc-project-demo. */
  volume: string;
  /** The folder where the project's ACC container mounts the volume. */
  workFolder: string;
  /** The project's ACC container, which mounts only this volume. */
  container: string;
}

export interface AddClonePreview {
  /** The URL that ACC clones, with any user name removed. Null when ACC refused the URL. */
  url: string | null;
  provider: CloneProvider | null;
  host: string | null;
  account: Account;
  suggestedAccount: Account | null;
  /** The slug, or null when ACC can't propose one. */
  slug: string | null;
  /** The volume and container, or null when ACC refused the slug. */
  place: VolumePlace | null;
  /** The exact git command that runs in the clone container. It never holds a token. */
  command: string[];
  /** The image of the throwaway clone container. */
  image: string;
  /** One sentence about the credentials that the clone uses. */
  credentials: string;
  /** One sentence about the remote host that the clone contacts. */
  contacts: string;
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

export interface AddCloneResult {
  /** Null when the clone failed. */
  project: Project | null;
  ok: boolean;
  messages: string[];
}

/** What adding by folder can do on this computer. */
export interface AddProjectStatus {
  /** Whether ACC's container has the workspace mount. Adding by folder needs it. */
  workspaceMounted: boolean;
  workspaceDir: string;
  /** The host path of the workspace, or null when HOST_WORKSPACE_DIR is unset. */
  hostWorkspaceDir: string | null;
  /** Whether ACC can reach Docker. Adding by git origin needs it. */
  dockerEnabled: boolean;
}

export interface RemoveProjectInput {
  /** For a volume project: delete the volume too. The files are lost unless they were pushed. */
  deleteVolume?: boolean;
}

export interface RemoveProjectPreview {
  projectId: number;
  storage: 'workspace' | 'volume';
  volume: string | null;
  deleteVolume: boolean;
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}
