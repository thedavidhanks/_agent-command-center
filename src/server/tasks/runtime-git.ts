// The git version of a project's runtime decides whether a task worktree uses
// relative paths (spec section 6.13, items 8a to 8c).
//
// The runtime manager (milestone M2) knows each runtime's git version. Until
// it merges, the task service takes this small interface instead. M2 provides
// an implementation that runs "git --version" in the project's container.

import type { Project } from '../../shared/types.js';

export interface RuntimeGitProbe {
  /**
   * Returns the output of "git --version" in the project's runtime, such as
   * "git version 2.56.1", or null when the version is unknown.
   */
  gitVersion(project: Project): Promise<string | null>;
}

/**
 * Used until M2 merges. An unknown version makes ACC choose absolute paths,
 * because relative paths would lock a git older than 2.48 out of the repo.
 */
export class UnknownRuntimeGit implements RuntimeGitProbe {
  async gitVersion(): Promise<string | null> {
    return null;
  }
}

/** Returns a fixed version for every project. Tests use it. */
export class FixedRuntimeGit implements RuntimeGitProbe {
  constructor(private readonly version: string | null) {}
  async gitVersion(): Promise<string | null> {
    return this.version;
  }
}
