// Names and paths that the runtime manager uses (spec sections 2, 6.4, 6.10, 6.14, 7.3).
import type { Account } from '../../shared/types.js';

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
  /** The shared GitHub volume that holds both accounts (spec section 6.10, item 1a). */
  ghShared: string;
  /** Holds only thedavidhanks (spec section 6.10, item 1). */
  ghPersonal: string;
  /** Holds only rice-dh55 (spec section 6.10, item 1). */
  ghWork: string;
  /** Salesforce logins (spec section 6.4, item 5). */
  sf: string;
  /** A git credential store for Bitbucket (spec section 6.10, item 6). */
  bitbucket: string;
}

export const DEFAULT_VOLUMES: VolumeNames = {
  claudeConfig: 'claude-code-config',
  gcloud: 'gcloud-config',
  ghShared: 'gh-config',
  ghPersonal: 'gh-config-personal',
  ghWork: 'gh-config-work',
  sf: 'sf-config',
  bitbucket: 'bitbucket-config',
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

/** The GitHub login of each account (spec section 2, item 5). */
export const GITHUB_LOGINS: Record<Exclude<Account, 'none'>, string> = {
  personal: 'thedavidhanks',
  work: 'rice-dh55',
};

/** The commit identity of each account (spec section 2, item 5, and section 6.10, item 3). */
export const GIT_IDENTITIES: Record<Exclude<Account, 'none'>, { name: string; email: string }> = {
  personal: { name: 'David Hanks', email: 'dphanks@gmail.com' },
  work: { name: 'David Hanks', email: 'dh55@rice.edu' },
};

/** The GitHub login volume for an account, or null for "none" (spec section 6.10, item 1). */
export function ghVolumeFor(account: Account, volumes: VolumeNames): string | null {
  if (account === 'personal') return volumes.ghPersonal;
  if (account === 'work') return volumes.ghWork;
  return null;
}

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
