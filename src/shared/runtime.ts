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
