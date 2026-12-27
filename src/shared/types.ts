// Types shared by the server and the browser. Spec section 5 defines the
// concepts behind them.

/** Spec section 5, item 1. */
export type ProjectKind = 'repo' | 'topic' | 'created';

/** Spec section 5, item 2, and section 6.4. */
export type RuntimeChoice = 'devcontainer' | 'acc';

/**
 * Where a project's files live (milestone M19). A workspace project is a
 * folder under ~/workspace. A volume project lives in its own Docker volume,
 * which ACC created when it cloned the project.
 */
export type ProjectStorage = 'workspace' | 'volume';

/** The path prefix of a volume project's relPath. No workspace folder can start with it. */
export const VOLUME_REL_PREFIX = ':volume/';

export interface Project {
  id: number;
  slug: string;
  name: string;
  /** Path relative to the workspace, with forward slashes. */
  relPath: string;
  kind: ProjectKind;
  /** Path inside the app container, such as /workspace/sample-notes. */
  containerPath: string;
  /** Path on the host, or null when HOST_WORKSPACE_DIR is unset. */
  hostPath: string | null;
  parentId: number | null;
  hasDevcontainer: boolean;
  hasGit: boolean;
  gitRemote: string | null;
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  vcAccountId: string | null;
  /** One or two sentences on why the version-control account no longer fits the remote, or null. ACC then uses no login of that account. */
  accountProblem: string | null;
  /** The project's Asana account, or null for none (Phase 8 spec section 5.4). */
  asanaAccountId: string | null;
  runtime: RuntimeChoice | null;
  containerChoicePending: boolean;
  description: string | null;
  keywords: string[];
  descriptionLocked: boolean;
  indexedAt: string | null;
  indexError: string | null;
  storage: ProjectStorage;
  /** The Docker volume of a volume project, such as acc-project-demo. Null for a workspace project. */
  volumeName: string | null;
  /**
   * Phone push goes out for this project's alerts only when this is true and
   * the global push switch is also on (Phase 7, milestone M25, GitHub issue
   * #1). Dave decided on 2026-12-23 at 19:43 UTC that the default is
   * DEFAULT_PROJECT_PHONE_ALERTS, which starts every project, including an
   * existing one, with phone alerts off.
   */
  phoneAlertsEnabled: boolean;
}

/** The per-project default for phoneAlertsEnabled. A new project, and a project added before migration 012, both start here. Dave decided on 2026-12-23 at 19:43 UTC that this default is off. */
export const DEFAULT_PROJECT_PHONE_ALERTS = false;

export interface SearchResult {
  project: Project;
  /** bm25 score. Lower is a better match. */
  rank: number;
}

/** One indexer run over the projects that Dave added (milestone M19). */
export interface IndexRunStats {
  /** Added projects whose folders the run read again. */
  checked: number;
  /** Missing projects whose folders came back. */
  restored: number;
  /** Projects whose folders are gone now. */
  missing: number;
  described: number;
  skippedUnchanged: number;
  skippedLocked: number;
  failed: number;
  durationMs: number;
}

export interface IndexStatus {
  running: boolean;
  lastRunAt: string | null;
  lastStats: IndexRunStats | null;
  lastError: string | null;
}

// Runtime types for milestone M2 (spec section 6.4).
export * from './runtime.js';

/** What the About section on the settings page shows (spec section 6.16, item 7). */
export interface AboutInfo {
  instance: string;
  version: string;
  commit: string | null;
  commitDate: string | null;
  builtAt: string | null;
  projects: { connected: number; running: number };
}
