// Runs external commands, such as the Docker CLI, without a shell
// (spec section 9, item 6). Tests replace the runner with a fake.
import { execFile } from 'node:child_process';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the runner killed the command at its time limit. */
  timedOut?: boolean;
}

export interface CommandOptions {
  /** Text written to the command's stdin. Stdin closes after it unless `holdStdin` is set. */
  input?: string | Buffer;
  /**
   * Keeps stdin open after `input` until the command exits. The docker client
   * drops output about half a second after its stdin closes, so a command that
   * reads one line and then works for longer needs this (milestone M18).
   */
  holdStdin?: boolean;
  /** The command is killed after this many milliseconds. */
  timeoutMs?: number;
  /** Extra environment variables. They extend the server's own environment. */
  env?: Record<string, string | undefined>;
  /** Names to remove from the environment, such as USER for a Windows host. */
  unsetEnv?: string[];
  /** Receives output as it arrives, for long builds. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface CommandRunner {
  run(command: string, args: string[], opts?: CommandOptions): Promise<CommandResult>;
}

const MAX_BUFFER = 64 * 1024 * 1024;

/** The real runner. It uses execFile, so arguments never pass through a shell. */
export class ExecFileRunner implements CommandRunner {
  run(command: string, args: string[], opts: CommandOptions = {}): Promise<CommandResult> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    for (const k of opts.unsetEnv ?? []) delete env[k];

    return new Promise((resolve) => {
      const child = execFile(
        command,
        args,
        { env, maxBuffer: MAX_BUFFER, timeout: opts.timeoutMs ?? 0, encoding: 'utf8', windowsHide: true },
        (err, stdout, stderr) => {
          let code = 0;
          let timedOut = false;
          if (err) {
            const e = err as NodeJS.ErrnoException & { code?: unknown; killed?: boolean };
            if (typeof e.code === 'number') code = e.code;
            else code = 1;
            if (e.code === 'ENOENT') stderr = `${command}: command not found`;
            else if (e.killed) {
              timedOut = true;
              stderr = `${stderr}\n${command} timed out`.trim();
            }
          }
          resolve({ code, stdout: String(stdout), stderr: String(stderr), ...(timedOut ? { timedOut } : {}) });
        },
      );
      if (opts.onOutput) {
        child.stdout?.on('data', (c: Buffer | string) => opts.onOutput!(String(c), 'stdout'));
        child.stderr?.on('data', (c: Buffer | string) => opts.onOutput!(String(c), 'stderr'));
      }
      // With no input, stdin stays open until the command exits. The docker
      // client returns from `docker exec` about half a second after its
      // stdin closes, even without -i, and drops the rest of the output
      // (seen with client 29.10.2 and Docker Desktop 29.8.1 on 2026-12-23).
      if (opts.input !== undefined && !opts.holdStdin) child.stdin?.end(opts.input);
      else {
        child.stdin?.on('error', () => {
          // The command exited first.
        });
        if (opts.input !== undefined) child.stdin?.write(opts.input);
        child.once('exit', () => child.stdin?.destroy());
      }
    });
  }
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly result: CommandResult,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

/**
 * A runner that refuses every command. The test suite uses it by default, so
 * a test never reaches the real Docker daemon by accident.
 */
export const disabledDockerRunner: CommandRunner = {
  run: async (command) => ({
    code: 127,
    stdout: '',
    stderr: `${command} is disabled in tests. Inject a runner or set ACC_DOCKER_TESTS=1.`,
  }),
};
