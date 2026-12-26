// Project creation and project settings types that the server and the
// browser share (spec sections 6.11 and 6.12, items 4 and 5).
import type { RemoteKind } from './account-model.js';
import type { AccAddon, AccTemplate } from './runtime.js';
import type { DetectedProvider, ProviderSetting } from './providers.js';

export type { ProviderSetting } from './providers.js';

/** The remote choices in spec section 6.11, item 1. The project's version-control account must be of the same kind (Phase 8 spec section 5.4, item 2). */
export type CreationRemote = 'nas' | 'github' | 'bitbucket';

/** The creation form (spec section 6.11, item 1). */
export interface CreationForm {
  name: string;
  /** The folder name in projects/. ACC proposes one from the name when it is empty. */
  slug?: string | null;
  description: string;
  /** Extra instructions for CLAUDE.md. */
  instructions?: string | null;
  kind: 'code' | 'topic';
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  remote: CreationRemote;
  template?: AccTemplate | 'none' | null;
  addons?: AccAddon[];
  /** Catalog item keys. Only approved items may be chosen (spec section 6.12, item 2). */
  catalogItems?: string[];
  /** Permission bundle names or IDs. */
  bundles?: (string | number)[];
}

/** One file that creation writes. */
export interface PlannedFile {
  /** The path relative to ACC's repo, such as "projects/notes/CLAUDE.md". */
  path: string;
  content: string;
}

export interface PlannedCommand {
  /** Where the command runs: ACC's own git, the NAS over SSH, GitHub through gh, Bitbucket's REST API, or a push. */
  where: 'local-git' | 'nas-ssh' | 'github' | 'bitbucket' | 'push';
  /** The command as a list of words. A NAS command is one shell string in argv[0]. */
  argv: string[];
  /** One plain-English sentence. */
  description: string;
}

export interface CreationRemotePlan {
  kind: 'nas' | 'github' | 'bitbucket';
  /** The origin URL. */
  url: string;
  /** For GitHub: "owner/name". Dave must send this exact value as confirmGitHubRepo (spec 6.11, item 5). */
  githubRepo: string | null;
  githubLogin: string | null;
  /** For Bitbucket: "workspace/name". Dave must send this exact value as confirmBitbucketRepo (milestone M19). */
  bitbucketRepo?: string | null;
  /** For the NAS: the bare repo path on the NAS. */
  nasPath: string | null;
  commands: PlannedCommand[];
}

export interface CreationPreview {
  slug: string;
  /** The project folder relative to ACC's repo, such as "projects/notes". */
  folder: string;
  files: PlannedFile[];
  gitCommands: PlannedCommand[];
  remote: CreationRemotePlan;
  push: PlannedCommand;
  /** The ACC container definition, or null when the project runs acc-runner unchanged. */
  definition: { folder: string; files: PlannedFile[] } | null;
  /** The plugins that settings.json enables. */
  enabledPlugins: string[];
  /** The MCP servers that .mcp.json holds. */
  mcpServers: string[];
  /** The merged permission rules. */
  permissions: { allow: string[]; deny: string[] };
  /** Each step as one plain-English sentence. */
  actions: string[];
  /** Things Dave should know, such as an unreviewed skill inside a chosen plugin. */
  warnings: string[];
  /** Problems that stop creation. */
  problems: string[];
  suggestedVcAccountId: string | null;
  remoteKind: RemoteKind;
  /** Creation needs the key of the preview that Dave saw. */
  planKey: string;
}

export type CreationStepName = 'files' | 'git' | 'remote' | 'push' | 'index' | 'definition';

export interface CreationStep {
  step: CreationStepName;
  ok: boolean;
  /** A full sentence. */
  message: string;
}

export interface CreationResult {
  creationId: number;
  status: 'created' | 'partial' | 'failed';
  projectId: number | null;
  folder: string;
  remoteUrl: string | null;
  steps: CreationStep[];
}

/** NAS settings (spec section 6.11, item 5). */
export interface NasSettings {
  host: string;
  user: string;
  port: number;
  basePath: string;
}

export interface NasKeyStatus {
  exists: boolean;
  /** The key file path inside ACC's container. */
  privateKeyPath: string;
  publicKey: string | null;
  fingerprint: string | null;
}

export interface NasTestResult {
  ok: boolean;
  message: string;
  /** Steps that fix a failed test (spec section 6.11, item 5). Empty when the test passed. */
  setupSteps: string[];
  gitVersion: string | null;
  basePathExists: boolean | null;
}

// ---- NAS host key pinning (milestone M23, spec section 12, item 73) ----

/** One SSH host key, as a ready-to-write known_hosts line. */
export interface ScannedHostKey {
  keyType: string;
  /** The OpenSSH "SHA256:..." fingerprint. */
  fingerprint: string;
  line: string;
}

export type HostKeyCheckStatus = 'no-key' | 'match' | 'changed' | 'scan-failed';

export interface HostKeyCheckResult {
  status: HostKeyCheckStatus;
  /** True only when the NAS's current key matches the one Dave trusted. */
  ok: boolean;
  message: string;
  pinned: ScannedHostKey | null;
  scanned: ScannedHostKey | null;
}

// ---- Project settings (spec section 6.12, items 4 and 5) ----

export interface ProductionTarget {
  /** "salesforce-org" for a Salesforce org alias (spec section 6.7, item 17.3). */
  kind: 'salesforce-org' | 'other';
  value: string;
  note?: string | null;
}

export interface ProjectRule {
  id: number;
  text: string;
  source: 'dave' | 'finding';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectPermissionRule {
  id: number;
  behavior: 'allow' | 'deny';
  rule: string;
  source: 'prompt' | 'dave' | 'finding' | 'suggestion';
  createdAt: string;
}

export interface SettingsFileView {
  /** The path relative to the project folder. */
  path: string;
  exists: boolean;
  /** Null when the file is missing or is not valid JSON. */
  json: unknown;
  /** Set when the file exists but can't be parsed. */
  error: string | null;
}

export interface InstalledPlugin {
  key: string;
  enabled: boolean;
  /** The catalog item, or null when the catalog doesn't know the plugin. */
  catalogId: number | null;
  reviewState: string | null;
  skills: string[];
  agents: string[];
}

export interface ProjectSettingsView {
  projectId: number;
  folder: string;
  /** Set for a project in an ACC volume, whose files ACC can't read from outside yet (milestone M19). */
  filesUnavailable?: string | null;
  files: {
    settings: SettingsFileView;
    /** Shown read-only. ACC never changes it. */
    settingsLocal: SettingsFileView;
    mcp: SettingsFileView;
    claudeMd: { exists: boolean; content: string | null };
  };
  plugins: InstalledPlugin[];
  /** Project-level skills in .claude/skills/ and agents in .claude/agents/. */
  projectSkills: string[];
  projectAgents: string[];
  mcpServers: { name: string; source: '.mcp.json' | 'plugin'; plugin: string | null }[];
  permissions: { allow: string[]; deny: string[]; ask: string[]; defaultMode: string | null };
  provider: ProviderSetting;
  /**
   * What ACC detected in the project's own dev container and Claude settings
   * files, shown for the "own setup" choice (spec section 6.14, item 3). Null
   * for a project in an ACC volume, whose files ACC can't read from outside
   * yet.
   */
  ownProvider: DetectedProvider | null;
  /** ACC's current default Vertex project ID and region, for the "default provider" hint (spec section 6.14, item 2). */
  defaultProvider: { projectId: string; region: string };
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  remote: string | null;
  runtime: { choice: 'devcontainer' | 'acc' | null; template: string | null; addons: string[] };
  rules: ProjectRule[];
  permissionRules: ProjectPermissionRule[];
  productionTargets: ProductionTarget[];
  /** The creation record for a project that ACC created. */
  creation: { remoteKind: 'nas' | 'github' | 'bitbucket'; remoteUrl: string | null; status: string; createdAt: string } | null;
  /**
   * The project's lead model, or null to use the default (milestone M23). A
   * task's own model pin still wins over this one when both are set.
   */
  leadModel: string | null;
  /**
   * Phone push goes out for this project's alerts only when this is also true
   * and the global push switch is on (Phase 7, milestone M25, GitHub issue
   * #1).
   */
  phoneAlertsEnabled: boolean;
}

/** A change to a project's files. Every field is optional. */
export interface SettingsFileChange {
  /** Catalog keys of approved plugins, or of skills, agents, or plugin MCP servers whose plugin is approved. */
  enablePlugins?: string[];
  /** Plugin keys to turn off. */
  disablePlugins?: string[];
  /** Bundles whose rules are merged into permissions. */
  addBundles?: (string | number)[];
  addAllow?: string[];
  addDeny?: string[];
  removeAllow?: string[];
  removeDeny?: string[];
  /** Catalog keys of approved user-level MCP servers to add to .mcp.json. */
  addMcpServers?: string[];
  /** Server names to remove from .mcp.json. */
  removeMcpServers?: string[];
  /** The full new CLAUDE.md text. */
  claudeMd?: string;
}

export interface FileChangePreview {
  /** The path relative to the project folder. */
  path: string;
  existed: boolean;
  before: string | null;
  after: string;
  /** A unified diff. */
  diff: string;
}

export interface SettingsChangePreview {
  projectId: number;
  /** Each change as one plain-English sentence. */
  description: string[];
  files: FileChangePreview[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

/** What a database-only change changed. */
export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

declare module './events.js' {
  interface ServerEventMap {
    'project.created': { creationId: number; projectId: number | null; status: CreationResult['status'] };
    'project.settings_changed': { projectId: number; files: string[]; fields: string[] };
  }
}
