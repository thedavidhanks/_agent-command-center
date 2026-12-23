// A thin wrapper around the docker CLI for the session manager.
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
  /** Text written to the command's stdin. */
  input?: string;
  timeoutMs?: number;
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
export function execArgs(container: string, command: string[], opts: ExecOptions & { interactive?: boolean } = {}): string[] {
  const args = ['exec'];
  if (opts.interactive || opts.input !== undefined) args.push('-i');
  if (opts.user) args.push('-u', opts.user);
  if (opts.workdir) args.push('-w', opts.workdir);
  for (const name of Object.keys(opts.env ?? {})) args.push('-e', name);
  args.push(container, ...command);
  return args;
}

export class CliDockerClient implements DockerClient {
  constructor(private readonly bin = 'docker') {}

  exec(container: string, command: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(execArgs(container, command, opts), dockerClientEnv(opts.env), opts.input, opts.timeoutMs ?? 60_000);
  }

  async cp(source: string, container: string, dest: string): Promise<void> {
    const r = await this.run(['cp', source, `${container}:${dest}`], dockerClientEnv(), undefined, 10 * 60_000);
    if (r.code !== 0) throw new Error(`docker cp failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  }

  private run(args: string[], env: Record<string, string>, input: string | undefined, timeoutMs: number): Promise<ExecResult> {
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
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    });
  }
}
