// The part of the runtime manager (milestone M2) that sessions need.
//
// M2's RuntimeManager lives in src/server/runtime/. The context wraps it with
// adaptRuntimeManager() and passes it to the session manager as the default
// provider. Tests pass their own provider with the same shape.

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
  markActivity?(projectId: number): void;
  /** A conversation started working in the runtime. M2's idle timer waits while any conversation is active. */
  conversationActive?(projectId: number, conversationId: number): void;
  /** A conversation went idle or ended. */
  conversationIdle?(projectId: number, conversationId: number): void;
}

/**
 * The fields of M2's RuntimeHandle (src/shared/runtime.ts) that sessions use. M2's handle names the folder and container differently.
 */
export interface M2RuntimeHandleLike {
  kind?: 'devcontainer' | 'acc' | string;
  containerId?: string;
  containerName?: string;
  remoteUser: string;
  /** The project's folder inside the container. */
  projectFolder?: string;
  /** The workspace folder inside the container. */
  workspaceFolder?: string;
  arch: 'x64' | 'arm64';
  libc: 'glibc' | 'musl';
  /** The provider variables a repo dev container already names (spec section 6.14, item 3). */
  providerEnv?: Record<string, string>;
}

/** Converts M2's handle to the session manager's handle. */
export function adaptRuntimeHandle(h: M2RuntimeHandleLike, inheritedEnv?: Record<string, string>): RuntimeHandle {
  const container = h.containerName || h.containerId;
  const workdir = h.projectFolder || h.workspaceFolder;
  if (!container || !workdir) throw new Error('The runtime handle names no container or no folder');
  return {
    container,
    remoteUser: h.remoteUser,
    workdir,
    arch: h.arch,
    libc: h.libc,
    kind: h.kind === 'devcontainer' ? 'devcontainer' : 'acc',
    ...(inheritedEnv ? { inheritedEnv } : {}),
  };
}

/** Wraps M2's runtime manager (src/server/runtime/manager.ts) as a RuntimeProvider. */
export function adaptRuntimeManager(m: {
  ensureRunning(projectId: number): Promise<M2RuntimeHandleLike>;
  touch?(projectId: number): void;
  conversationActive?(projectId: number, conversationId: number): void;
  conversationIdle?(projectId: number, conversationId: number): void;
}): RuntimeProvider {
  return {
    ensureRunning: async (projectId) => {
      // The dev container's provider variables cross over as inheritedEnv, so
      // a session can tell a container that names a provider from one that
      // names none (spec section 6.14, item 3, and a bug this milestone fixed:
      // this call used to drop them, so inheritedEnv was always empty).
      const h = await m.ensureRunning(projectId);
      return adaptRuntimeHandle(h, h.providerEnv);
    },
    markActivity: (p) => m.touch?.(p),
    conversationActive: (p, c) => m.conversationActive?.(p, c),
    conversationIdle: (p, c) => m.conversationIdle?.(p, c),
  };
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
  /** `active:<project>:<conversation>` and `idle:<project>:<conversation>` entries, in order. */
  readonly conversationEvents: string[] = [];
  constructor(private readonly handle: RuntimeHandle | ((projectId: number) => RuntimeHandle)) {}
  async ensureRunning(projectId: number): Promise<RuntimeHandle> {
    return typeof this.handle === 'function' ? this.handle(projectId) : this.handle;
  }
  markActivity(projectId: number): void {
    this.activity.push(projectId);
  }
  conversationActive(projectId: number, conversationId: number): void {
    this.conversationEvents.push(`active:${projectId}:${conversationId}`);
  }
  conversationIdle(projectId: number, conversationId: number): void {
    this.conversationEvents.push(`idle:${projectId}:${conversationId}`);
  }
}
