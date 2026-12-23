// Catalog and permission bundle types that the server and the browser share
// (spec section 5, items 7 and 8, and section 6.12, items 1 to 3).

/** Spec section 5, item 7. */
export type CatalogKind = 'plugin' | 'skill' | 'agent' | 'mcp_server';

/** Spec section 5, item 7. */
export type ReviewState = 'unreviewed' | 'approved' | 'rejected';

export interface CatalogItem {
  id: number;
  kind: CatalogKind;
  /**
   * A stable key.
   * 1. A plugin uses "<plugin>@<marketplace>", as Claude Code's enabledPlugins does.
   * 2. A skill uses "<plugin key>/skill/<name>".
   * 3. An agent uses "<plugin key>/agent/<name>".
   * 4. A user-level MCP server uses "mcp/user/<name>".
   * 5. A plugin's MCP server uses "<plugin key>/mcp/<name>".
   */
  key: string;
  name: string;
  /** The plugin key for a skill, an agent, or a plugin's MCP server. Null otherwise. */
  pluginKey: string | null;
  marketplace: string | null;
  description: string | null;
  version: string | null;
  sourcePath: string | null;
  details: CatalogDetails;
  reviewState: ReviewState;
  reviewNote: string | null;
  reviewedAt: string | null;
  /** False when the last scan no longer found the item. */
  present: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Kind-specific details. Every field is optional. */
export interface CatalogDetails {
  /** A plugin's marketplace source, as known_marketplaces.json records it. */
  marketplaceSource?: Record<string, unknown> | null;
  /** True when installed_plugins.json lists the plugin. */
  installed?: boolean;
  /** For a plugin: the names of its skills, agents, and MCP servers. */
  skills?: string[];
  agents?: string[];
  mcpServers?: string[];
  /** For an agent: the model in its front matter, such as "sonnet". */
  model?: string | null;
  /** For an MCP server: its transport. */
  transport?: 'stdio' | 'http' | 'sse' | 'unknown';
  /** For a stdio MCP server: the command and arguments. */
  command?: string | null;
  args?: string[];
  /** For an http or sse MCP server: the URL. */
  url?: string | null;
  /** Names only. ACC never stores the values (spec section 10). */
  envNames?: string[];
  headerNames?: string[];
  /** Where an MCP server came from: "user" (~/.claude.json) or "plugin". */
  scope?: 'user' | 'plugin';
  /**
   * For an agent that ACC owns (key "acc/agent/<name>"): its definition, from
   * an agent trial (spec section 6.20, item 19). Project creation writes it
   * as `.claude/agents/<name>.md`.
   */
  accAgent?: { description: string; prompt: string; tools: string[] | null; model: string | null; suggestionId: number | null; trialId: number | null };
}

export interface CatalogFilter {
  kind?: CatalogKind;
  state?: ReviewState;
  /** The plugin key, to list one plugin's skills, agents, and MCP servers. */
  plugin?: string;
  /** Matches the name, key, or description. */
  q?: string;
  /** Includes items that the last scan no longer found. */
  includeMissing?: boolean;
}

export interface CatalogScanResult {
  scannedAt: string;
  added: number;
  updated: number;
  missing: number;
  /** Plugins approved by the first-scan seed (spec section 6.12, item 2). */
  seededApproved: string[];
  /** Problems with single files. A scan never fails because of one bad file. */
  warnings: string[];
}

/** Spec section 5, item 8. */
export interface PermissionBundle {
  id: number;
  name: string;
  description: string | null;
  allow: string[];
  deny: string[];
  /** A built-in bundle, such as "trial-safe", can't be deleted or renamed. */
  builtIn: boolean;
  createdAt: string;
  updatedAt: string;
}

/** One problem with one permission rule. */
export interface RuleProblem {
  rule: string;
  list: 'allow' | 'deny';
  message: string;
}

declare module './events.js' {
  interface ServerEventMap {
    'catalog.scanned': CatalogScanResult;
    'catalog.reviewed': { itemId: number; key: string; reviewState: ReviewState };
    'bundle.changed': { bundleId: number; change: 'created' | 'updated' | 'deleted' };
  }
}
