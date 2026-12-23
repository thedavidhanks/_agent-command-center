// The part of the runtime manager (milestone M2) that sessions need.
//
// M2 builds `RuntimeManager.ensureRunning(projectId)` in src/server/runtime/.
// The session manager accepts any object with this shape by injection, so the
// two milestones join at merge time without either one importing the other.

/** A running container that can host a project's agents (spec section 6.4). */
export interface RuntimeHandle {
  /** The container's name or ID, as `docker exec` accepts it. */
  container: string;
  /** The user that agents run as, such as `vscode` or `node`. */
  remoteUser: string;
  /** The project folder inside the container, such as `/workspaces/demo`. */
  workdir: string;
  arch: 'x64' | 'arm64';
  libc: 'glibc' | 'musl';
  /**
   * `devcontainer` for a repo's own dev container and `acc` for an ACC
   * container. A repo dev container keeps its own provider variables unless
   * the project sets a provider (spec section 6.14, item 3). Defaults to `acc`.
   */
  kind?: 'devcontainer' | 'acc';
  /**
   * Provider variables that the dev container sets for VS Code sessions, such
   * as values from `remoteEnv`. `docker exec` does not see `remoteEnv`, so the
   * runtime manager may pass them here. ACC passes them on when the project
   * inherits its container's provider.
   */
  inheritedEnv?: Record<string, string>;
}

export interface RuntimeProvider {
  /** Starts the project's runtime when needed and returns it. */
  ensureRunning(projectId: number): Promise<RuntimeHandle>;
  /** Tells the runtime manager that the project's runtime is in use, so it does not stop it. */
  markActivity(projectId: number): void;
}

/** The provider to use until the runtime manager is merged. It refuses every request. */
export class UnavailableRuntimeProvider implements RuntimeProvider {
  async ensureRunning(): Promise<RuntimeHandle> {
    throw new Error('No runtime manager is connected yet. Milestone M2 provides it.');
  }
  markActivity(): void {}
}

/** A provider that always returns the same container. Tests and manual trials use it. */
export class StaticRuntimeProvider implements RuntimeProvider {
  readonly activity: number[] = [];
  constructor(private readonly handle: RuntimeHandle | ((projectId: number) => RuntimeHandle)) {}
  async ensureRunning(projectId: number): Promise<RuntimeHandle> {
    return typeof this.handle === 'function' ? this.handle(projectId) : this.handle;
  }
  markActivity(projectId: number): void {
    this.activity.push(projectId);
  }
}
