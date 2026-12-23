// The effective Claude setup of a running runtime (spec section 6.12, item 4,
// and milestone M17). The server reads it with one read-only `docker exec`
// and compares it with what the project's files say.
//
// No value of an environment variable, an MCP server's arguments, its URL, or
// its headers ever leaves the server. The types hold names and counts only.

export type SettingsScope = 'user' | 'project' | 'local';

/** What one settings file in the runtime holds, without any secret value. */
export interface RuntimeSettingsFile {
  scope: SettingsScope;
  /** The path inside the container. */
  path: string;
  exists: boolean;
  /** A full sentence when ACC can't read or parse the file. */
  error: string | null;
  /** Plugin keys that the file turns on. */
  enabledPlugins: string[];
  /** Plugin keys that the file turns off. */
  disabledPlugins: string[];
  permissions: { allow: number; deny: number; ask: number; defaultMode: string | null };
  /** The names of the `env` entries. Their values stay on the server. */
  envNames: string[];
  /** The hook events that the file sets, such as PreToolUse. */
  hookEvents: string[];
  model: string | null;
}

export type SetupItemKind = 'plugin' | 'skill' | 'agent' | 'mcp';

/** Where the runtime gets an item from. */
export type RuntimeSource = 'user' | 'project' | 'local' | 'plugin' | '.mcp.json' | 'user config' | 'project config';

/** One plugin, skill, agent, or MCP server, compared between the files and the runtime. */
export interface SetupRow {
  kind: SetupItemKind;
  name: string;
  /** The plugin that brings a skill, agent, or MCP server, or null. */
  plugin: string | null;
  inFiles: boolean;
  inRuntime: boolean;
  /** Where the runtime gets it, or null when the runtime does not see it. */
  runtimeSource: RuntimeSource | null;
  /** A full sentence that explains a difference, or null. */
  note: string | null;
}

/** A difference that Dave should know about, as one full sentence. */
export interface SetupDifference {
  kind: SetupItemKind | 'file';
  name: string;
  /** "missing" means the files have it and the runtime does not. "changed" means both have it with different content. */
  status: 'missing' | 'changed';
  sentence: string;
}

export interface EffectiveSetup {
  /** The Claude config folder in the container. */
  configDir: string;
  /** The project folder in the container. */
  projectFolder: string;
  settingsFiles: RuntimeSettingsFile[];
  /** Plugin keys that the runtime turns on and has installed. */
  plugins: { key: string; installed: boolean; enabled: boolean; enabledBy: SettingsScope | null; version: string | null }[];
  rows: SetupRow[];
  /** Files that ACC skipped because they were too large, as full sentences. */
  skipped: string[];
}

export interface EffectiveSetupResult {
  projectId: number;
  /** False when no runtime runs. ACC then starts nothing and `message` says so. */
  running: boolean;
  message: string | null;
  /** A full sentence when the read failed. */
  error: string | null;
  container: { name: string; kind: 'devcontainer' | 'acc'; remoteUser: string } | null;
  readAt: string;
  setup: EffectiveSetup | null;
  /** Items that the files set up and the runtime lacks, and files that differ. */
  differences: SetupDifference[];
}
