// A thin wrapper around the docker CLI for the session manager.
//
// Every exec runs with `-i` and keeps stdin open until the command ends. ACC's
// dev container reaches Docker through a socat proxy. When the docker client
// closes stdin, socat closes the whole stream 0.5 seconds later (its default
// `-t` timeout). A plain `docker exec` then returns early with exit code 0 and
// no output, while the command keeps running in the container. ACC saw this on
// 2026-12-23 with `sh -c 'sleep 2; echo done'`.
//
// Values of secret variables never go on a command line. Each one is passed
// as `-e NAME` without a value, and docker reads the value from its own
// environment (spike section 3).
import { spawn } from 'node:child_process';

export interface ExecOptions {
  user?: string;
  workdir?: string;
  /** Variables for the command inside the container. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Text for the command's stdin. Stdin closes after it, so the proxy may cut
   * the output about 0.5 seconds later. Use it only for quick commands, such
   * as `cat > file`, and check the result with a second exec.
   */
  input?: string | Buffer;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DockerClient {
  exec(container: string, command: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Copies a local file into a container. */
  cp(source: string, container: string, dest: string): Promise<void>;
}

/** The variables that the docker CLI itself needs from ACC's environment. */
const DOCKER_CLIENT_VARS = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'];

/** Builds the docker CLI's own environment, plus the given values for `-e NAME` forwarding. */
export function dockerClientEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of DOCKER_CLIENT_VARS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}

/** Builds `docker exec` arguments. Variable values stay out of the arguments. */
export function execArgs(container: string, command: string[], opts: ExecOptions = {}): string[] {
  // `-i` keeps the stream open through the socat proxy. See the note above.
  const args = ['exec', '-i'];
  if (opts.user) args.push('-u', opts.user);
  if (opts.workdir) args.push('-w', opts.workdir);
  for (const name of Object.keys(opts.env ?? {})) args.push('-e', name);
  args.push(container, ...command);
  return args;
}

export class CliDockerClient implements DockerClient {
  constructor(private readonly bin = 'docker') {}

  exec(container: string, command: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(execArgs(container, command, opts), dockerClientEnv(opts.env), true, opts.timeoutMs ?? 60_000, opts.input);
  }

  async cp(source: string, container: string, dest: string): Promise<void> {
    const r = await this.run(['cp', source, `${container}:${dest}`], dockerClientEnv(), false, 10 * 60_000);
    if (r.code !== 0) throw new Error(`docker cp failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  }

  private run(args: string[], env: Record<string, string>, holdStdin: boolean, timeoutMs: number, input?: string | Buffer): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`docker ${args[0]} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
      // Closing stdin early would let the proxy cut the stream. It closes with the process.
      child.stdin.on('error', () => {});
      if (input !== undefined) child.stdin.end(input);
      else if (!holdStdin) child.stdin.end();
    });
  }
}
