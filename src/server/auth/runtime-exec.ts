// The interface that the auth monitor uses to run commands in runtimes.
// Milestone M2 builds the runtime manager, which implements both interfaces
// below. Until then, the monitor sees no runtimes and runs no checks.

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** The working folder inside the runtime. */
  cwd?: string;
  env?: Record<string, string>;
  /** The implementation should end the command after this long and reject. */
  timeoutMs?: number;
}

/** A project that a runtime serves. */
export interface RuntimeProject {
  projectId: number;
  /** The project's folder inside the runtime, such as /workspaces/chore-planner. */
  cwd: string;
}

/** A running runtime, as the auth monitor needs to know it. */
export interface MonitoredRuntime {
  /** The container name, such as acc-chore-planner. */
  id: string;
  /** A name to show Dave. Defaults to the ID. */
  label?: string;
  projects: RuntimeProject[];
  /**
   * The names of the shared login volumes that the runtime mounts. Runtimes
   * that mount the same volume share one sign-in alert (spec section 6.8,
   * item 4). Leave a field out when the runtime has no such volume or the
   * manager doesn't know. The monitor then keys that alert to the runtime.
   */
  volumes?: {
    gcloud?: string;
    gh?: string;
    sf?: string;
    bitbucket?: string;
  };
}

/** Runs one command in a runtime. A rejection means the command could not run at all. */
export interface RuntimeExec {
  exec(runtime: MonitoredRuntime, argv: string[], opts?: ExecOptions): Promise<ExecResult>;
}

/** Lists the runtimes that are running now (spec section 6.8, item 2). */
export interface RuntimeSource {
  list(): Promise<MonitoredRuntime[]>;
}

export const noRuntimes: RuntimeSource = {
  list: async () => [],
};

export const noExec: RuntimeExec = {
  exec: async () => {
    throw new Error('No runtime manager is connected yet');
  },
};
