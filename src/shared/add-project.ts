// Types for adding a project by its folder or by its git origin (milestone
// M19). Dave decided on 2026-12-23 that ACC never scans the workspace. He adds
// each project himself. The server and the browser share these types.
//
// Milestone M36b adds a provider choice to this flow (spec section 6.14, item
// 1). Dave asked on 2026-12-24 that Add project offer a default model
// provider, with a way to configure a different one, matching the choice that
// milestone M36a already added to a project's own settings page.
import type { RemoteKind } from './account-model.js';
import type { Project, ProjectKind, RuntimeChoice } from './types.js';
import type { DetectedProvider, ProviderKind, ProviderSetting } from './providers.js';

/**
 * A provider choice from the Add project form: the folder or repo's own
 * setup, ACC's default provider, or a specific Vertex setup. It has the same
 * shape as the project settings page's provider PUT body.
 */
export interface ProviderChoice {
  kind: ProviderKind;
  projectId?: string | null;
  region?: string | null;
  model?: string | null;
}

/**
 * What a preview shows about the provider choice, for both the folder tab and
 * the git origin tab (spec section 6.14, item 1).
 */
export interface ProviderPreview {
  kind: ProviderKind;
  /** The resolved provider for this choice: its env and model. Empty for "own". */
  provider: ProviderSetting;
  /**
   * What ACC detected in the folder's own dev container and Claude settings
   * files. Null for the git origin tab, because ACC can't read a repo before
   * it clones it.
   */
  detected: DetectedProvider | null;
  /** True when ACC found a dev container config but could not read its provider setup, such as a Docker Compose config. */
  detectedUnknown: boolean;
  /** ACC's default provider's Vertex project ID, for the "default" sentence and the "own setup names nothing" fallback. */
  defaultProjectId: string;
  /** ACC's default provider's region, for the same sentences. */
  defaultRegion: string;
  /** One sentence about the provider choice, for the preview's short summary. */
  sentence: string;
  /**
   * A longer explanation for each of the three choices, for the preview's
   * "Model provider" details row, matching the wording on a project's own
   * settings page. All three are ready at once, so the shared ProviderField
   * control can switch between them without another round trip.
   */
  hints: { own: string; default: string; vertex: string };
}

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
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  /** Defaults to "own" when the folder's own setup names a provider, and to "default" otherwise (spec section 6.14, item 1). */
  modelProvider?: ProviderChoice;
}

export interface AddFolderPreview {
  /** Null when ACC could not resolve the path. */
  folder: FolderFactsView | null;
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  /** The account that the owner map suggests for the remote, or null (Phase 8 spec section 5.5). */
  suggestedVcAccountId: string | null;
  /** The kind of account that the remote needs. */
  remoteKind: RemoteKind;
  /** Each step as one plain-English sentence. */
  actions: string[];
  warnings: string[];
  /** Problems that stop the add. */
  problems: string[];
  modelProvider: ProviderPreview;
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
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  /** The project's slug, which also names its volume. The default comes from the repo name. */
  slug?: string | null;
  /** Defaults to "own", because ACC can't read the repo's own setup before it clones it (spec section 6.14, item 1). */
  modelProvider?: ProviderChoice;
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

/** One repo that an account can clone (Phase 8 spec section 2, item 17). */
export interface AccountRepo {
  /** The repo as its host names it, such as "example-team/widgets", or the bare repo's folder name on a NAS. */
  name: string;
  /** The URL that ACC clones: https for GitHub and Bitbucket, ssh for a NAS. */
  url: string;
  /** Null when the host has no such idea, as on a NAS. */
  isPrivate: boolean | null;
}

export interface AccountRepoList {
  repos: AccountRepo[];
  /** Where ACC looked, such as "the Bitbucket workspace example-team". */
  place: string;
  /** True when the account has more repos than ACC lists. */
  truncated: boolean;
}

export interface AddClonePreview {
  /** The URL that ACC clones, with any user name removed. Null when ACC refused the URL. */
  url: string | null;
  /** True when Dave gave an SSH address of GitHub or Bitbucket, and ACC turned it into https (Phase 8 spec section 2, item 16). */
  convertedFromSsh: boolean;
  provider: CloneProvider | null;
  host: string | null;
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  /** The account that the owner map suggests for the remote, or null (Phase 8 spec section 5.5). */
  suggestedVcAccountId: string | null;
  /** The kind of account that the remote needs. */
  remoteKind: RemoteKind;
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
  modelProvider: ProviderPreview;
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
