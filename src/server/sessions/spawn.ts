// Runs the Claude process inside the project's container (spec section 6.6,
// item 2, and spike section 3).
//
// The SDK calls `spawnClaudeCodeProcess` instead of starting a local binary.
// This module answers with `docker exec -i` into the runtime. It follows the
// spike's rules:
//   1. Only an exact allow-list of variables crosses into the container.
//   2. Each variable goes as `-e NAME` without a value, so no secret appears
//      on a command line. The value sits in the docker client's environment.
//   3. Killing the docker client does not stop the process inside the
//      container. The process therefore writes its PID to a file, and a forced
//      stop kills that PID inside the container.
import { spawn, type ChildProcess } from 'node:child_process';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { dockerClientEnv, execArgs, type DockerClient } from './docker.js';
import { CONTAINER_BIN_DIR } from './binary.js';
import type { RuntimeHandle } from './runtime-port.js';

/** Keys that the SDK adds to the env it passes to the spawn function (spike section 3). */
export const SDK_ADDED_ENV = ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_SDK_READS_SESSION_STATE', 'BUN_ENABLE_CRASH_REPORTING'];

export interface DockerSpawnOptions {
  handle: RuntimeHandle;
  /** The binary's path inside the container. */
  binPath: string;
  /** The names that ACC put in the session env. Only these and SDK_ADDED_ENV cross over. */
  allowedEnv: string[];
  /** A unique name for this process's PID file. */
  processId: string;
  docker: DockerClient;
  /** Replaces child_process.spawn, for tests. */
  spawnFn?: typeof spawn;
  onStderr?: (text: string) => void;
  /** Called when the docker client exits. */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface DockerSpawner {
  spawn: (options: SpawnOptions) => SpawnedProcess;
  /** Stops the process inside the container. Safe to call more than once. */
  killInner(signal?: 'TERM' | 'KILL'): Promise<void>;
  /** The docker arguments of the last spawn, for tests. */
  lastArgs: string[] | null;
}

export function pidFile(processId: string): string {
  return `${CONTAINER_BIN_DIR}/pids/${processId}`;
}

export function createDockerSpawner(o: DockerSpawnOptions): DockerSpawner {
  const allowed = new Set([...o.allowedEnv, ...SDK_ADDED_ENV]);
  const pf = pidFile(o.processId);
  let child: ChildProcess | null = null;

  const killInner = async (signal: 'TERM' | 'KILL' = 'TERM') => {
    const script = `[ -f "$1" ] && kill -${signal} "$(cat "$1")" 2>/dev/null; true`;
    try {
      await o.docker.exec(o.handle.container, ['sh', '-c', script, 'acc-kill', pf], { user: o.handle.remoteUser, timeoutMs: 15_000 });
    } catch {
      // The container may already be gone.
    }
  };

  const spawner: DockerSpawner = {
    lastArgs: null,
    killInner,
    spawn(options: SpawnOptions): SpawnedProcess {
      const forwarded: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.env)) {
        if (v !== undefined && allowed.has(k)) forwarded[k] = v;
      }
      // `exec "$0" "$@"` keeps the PID that the file records.
      const wrapper = `mkdir -p "${CONTAINER_BIN_DIR}/pids" && echo $$ > "${pf}" && exec "$0" "$@"`;
      const args = execArgs(o.handle.container, ['sh', '-c', wrapper, o.binPath, ...options.args], {
        user: o.handle.remoteUser,
        workdir: options.cwd ?? o.handle.workdir,
        env: forwarded,
      });
      spawner.lastArgs = args;
      const proc = (o.spawnFn ?? spawn)('docker', args, { env: dockerClientEnv(forwarded), stdio: ['pipe', 'pipe', 'pipe'] });
      child = proc;
      proc.stderr?.on('data', (d: Buffer) => o.onStderr?.(d.toString()));
      proc.on('exit', (code, signal) => o.onExit?.(code, signal));

      // The SDK kills the process only after stdin EOF and a grace window.
      // Killing the docker client alone would leave Claude running.
      const originalKill = proc.kill.bind(proc);
      proc.kill = ((sig?: NodeJS.Signals | number) => {
        void killInner(sig === 'SIGKILL' || sig === 9 ? 'KILL' : 'TERM');
        return originalKill(sig);
      }) as typeof proc.kill;
      options.signal.addEventListener('abort', () => {
        if (child && child.exitCode === null) proc.kill('SIGTERM');
      });
      return proc as unknown as SpawnedProcess;
    },
  };
  return spawner;
}
