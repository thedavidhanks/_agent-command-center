// Names and paths that the runtime manager uses (spec sections 2, 6.4, 6.10, 6.14, 7.3).
import type { VcAccount } from '../accounts/store.js';

/** The home folder that Dave's shared volumes expect (spec section 6.4, check item 2). */
export const VSCODE_HOME = '/home/vscode';
export const VSCODE_USER = 'vscode';

/**
 * Volume names. Tests replace every one with an `acc-test-` name, so a test
 * never touches Dave's real volumes.
 */
export interface VolumeNames {
  /** Claude Code state, shared by every container (spec section 10, item 3a). */
  claudeConfig: string;
  /** gcloud and Vertex credentials. */
  gcloud: string;
  /** ACC's own GitHub volume, which holds every login (spec section 6.10, item 1a). No ACC container of a project mounts it. */
  ghShared: string;
  /** Salesforce logins (spec section 6.4, item 5). */
  sf: string;
}

export const DEFAULT_VOLUMES: VolumeNames = {
  claudeConfig: 'claude-code-config',
  gcloud: 'gcloud-config',
  ghShared: 'gh-config',
  sf: 'sf-config',
};

/** Mount targets inside an ACC container. */
export const TARGETS = {
  claudeConfig: `${VSCODE_HOME}/.claude`,
  gcloud: `${VSCODE_HOME}/.config/gcloud`,
  gh: `${VSCODE_HOME}/.config/gh`,
  sf: `${VSCODE_HOME}/.sf`,
  bitbucket: `${VSCODE_HOME}/.config/acc-bitbucket`,
  claudeMd: `${VSCODE_HOME}/.claude/CLAUDE.md`,
  styleExamples: `${VSCODE_HOME}/.claude/style-examples.md`,
} as const;

/**
 * The login volume that a project's container mounts, or null when it mounts
 * none (Phase 8 spec section 5.2, item 1). Only GitHub and Bitbucket keep a
 * login in a volume. A NAS key stays in ACC's own SSH folder, because only ACC
 * itself pushes to the NAS.
 */
export function loginMount(account: VcAccount | null): { volume: string; target: string } | null {
  if (account?.kind === 'github') return { volume: account.loginStore, target: TARGETS.gh };
  if (account?.kind === 'bitbucket') return { volume: account.loginStore, target: TARGETS.bitbucket };
  return null;
}

/** Points git at the credential store in a Bitbucket account's volume. */
export const BITBUCKET_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'credential.https://bitbucket.org.helper',
  GIT_CONFIG_VALUE_0: `store --file=${TARGETS.bitbucket}/credentials`,
};

/** Labels that ACC puts on its containers and images (spec section 6.17, item 4). */
export const LABELS = {
  instance: 'acc.instance',
  projectId: 'acc.project-id',
  projectSlug: 'acc.project',
  kind: 'acc.kind',
  configHash: 'acc.config-hash',
  test: 'acc.test',
} as const;

/** Stop an ACC-started container this long after its last conversation goes idle (spec 6.4, 12.3). */
export const DEFAULT_IDLE_MS = 30 * 60_000;

/** Git 2.48 added relative worktree paths (spec section 6.13). */
export function gitSupportsRelativeWorktrees(version: string | null): boolean {
  if (!version) return false;
  const m = /(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 48);
}
