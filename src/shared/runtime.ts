// Runtime types shared by the server and the browser (spec sections 6.4 and 6.5).
//
// The runtime manager in src/server/runtime turns a project into a running
// container. Other modules call it and receive a RuntimeHandle.

/** Which kind of container runs a project's agents (spec section 6.4). */
export type RuntimeKind = 'devcontainer' | 'acc';

export type RuntimeArch = 'x64' | 'arm64';
export type RuntimeLibc = 'glibc' | 'musl';

/** Everything another module needs to `docker exec` into a project's container. */
export interface RuntimeHandle {
  projectId: number;
  kind: RuntimeKind;
  /** The container's full ID. */
  containerId: string;
  /** The container's name without the leading slash. */
  containerName: string;
  /** The user that agents run as, such as "vscode". Pass it to `docker exec -u`. */
  remoteUser: string;
  /** The remote user's home folder inside the container. */
  remoteHome: string;
  /** The folder that a session opens by default, such as /workspaces/alpha. */
  workspaceFolder: string;
  /** The project folder's path inside the container. It equals workspaceFolder unless the container mounts a parent folder. */
  projectFolder: string;
  arch: RuntimeArch;
  libc: RuntimeLibc;
  /** The output of `git --version`, such as "2.56.1", or null when git is missing. */
  gitVersion: string | null;
  /** True when git is 2.48 or later, so relative worktree paths work (spec section 6.13). */
  gitSupportsRelativeWorktrees: boolean;
  /** True when this ACC instance started the container, so idle stop may stop it. */
  startedByAcc: boolean;
  /**
   * For a repo dev container: the provider variables it already names, from
   * its container environment and its `remoteEnv` (spec section 6.14, item
   * 3). `docker exec` does not see `remoteEnv` on its own, so the session
   * layer carries these along as `inheritedEnv`. Undefined for an ACC
   * container, which has no dev container config of its own.
   */
  providerEnv?: Record<string, string>;
}

export type RuntimeState = 'unknown' | 'missing' | 'stopped' | 'starting' | 'building' | 'running' | 'failed';

export type CheckStatus = 'pass' | 'warn' | 'fail';

/** The IDs of the capability check items (spec section 6.4). */
export type CapabilityItemId =
  | 'platform'
  | 'claude-config'
  | 'gcloud'
  | 'github'
  | 'acc-tools'
  | 'global-claude-md'
  | 'nested-projects';

export interface CapabilityItem {
  id: CapabilityItemId;
  title: string;
  status: CheckStatus;
  /** One or more full sentences for the project page. */
  reason: string;
}

export interface CapabilityResult {
  /** "fail" when any item fails, "warn" when any item warns, and "pass" otherwise. */
  overall: CheckStatus;
  items: CapabilityItem[];
  checkedAt: string;
  containerName: string;
}

/** ACC container templates (spec section 6.4, item 4, and section 12, item 20). */
export type AccTemplate = 'node' | 'python' | 'salesforce';

/** ACC container add-ons (spec section 6.4, item 4, and section 6.10, item 6). */
export type AccAddon = 'playwright' | 'bitbucket';

export const ACC_TEMPLATES: readonly AccTemplate[] = ['node', 'python', 'salesforce'];
export const ACC_ADDONS: readonly AccAddon[] = ['playwright', 'bitbucket'];

/** What the project page shows about a project's runtime. */
export interface RuntimeStatus {
  projectId: number;
  /** The container kind that ACC uses for this project. */
  choice: RuntimeKind;
  /** True when the project gained a dev container and Dave must choose (spec section 6.4). */
  choicePending: boolean;
  /** The kind that ACC recommends, from the last capability check, or null before a check. */
  recommended: RuntimeKind | null;
  state: RuntimeState;
  containerName: string | null;
  template: AccTemplate | null;
  addons: AccAddon[];
  lastError: string | null;
  /** A plain-English next step when ACC can't start the container itself. */
  hint: string | null;
  capability: CapabilityResult | null;
  startedAt: string | null;
  lastActivityAt: string | null;
}

/** One mount in the preview of an ACC container (milestone M17). */
export interface AccPreviewMount {
  type: 'bind' | 'volume' | 'tmpfs';
  /** The host path of a bind, the name of a named volume, or null for an anonymous volume. */
  source: string | null;
  target: string;
  readonly: boolean;
  /** Why the mount exists, in plain words. */
  purpose: string;
}

/**
 * What "Use an ACC container instead" means for a project (spec section 6.4,
 * item 7). ACC builds it from the same plan that `docker run` would use. It
 * starts and writes nothing.
 */
export interface AccSwitchPreview {
  projectId: number;
  containerName: string;
  image: string;
  workspaceFolder: string;
  template: AccTemplate | null;
  addons: AccAddon[];
  mounts: AccPreviewMount[];
  /** The names of the environment variables. Values stay on the server. */
  envNames: string[];
  /** What the switch does, as numbered full sentences. */
  sentences: string[];
  /** Notes from the plan, such as a skipped bind. */
  notes: string[];
}

/** One file in a definition preview (milestone M17). */
export interface DefinitionFilePlan {
  /** The path inside the app container. */
  path: string;
  /** The path relative to ACC's repo, such as containers/<slug>/Dockerfile. */
  relPath: string;
  content: string;
  existed: boolean;
  before: string | null;
  changed: boolean;
}

/** The preview of a template and add-on choice (spec section 6.4, item 4). */
export interface DefinitionPlan {
  folder: string;
  relFolder: string;
  files: DefinitionFilePlan[];
  /** True when any file would change. */
  changed: boolean;
  /** The confirm call must send this key. A key from an older preview gets a 409. */
  planKey: string;
}
