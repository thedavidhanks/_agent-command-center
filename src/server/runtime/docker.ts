// A thin, typed wrapper over the Docker CLI (spec sections 6.5 and 9, item 6).
//
// Every call goes through a CommandRunner, so no argument passes through a
// shell. Tests give it a fake runner.
import { CommandError, type CommandOptions, type CommandResult, type CommandRunner } from './command.js';

export interface MountInfo {
  type: 'bind' | 'volume' | 'tmpfs' | string;
  /** For a bind, the host path. For a volume, Docker's own data folder. */
  source: string;
  /** The volume's name, for a volume. Anonymous volumes have a long hex name. */
  name: string | null;
  destination: string;
  rw: boolean;
}

export interface ContainerInfo {
  id: string;
  /** The name without Docker's leading slash. */
  name: string;
  image: string;
  running: boolean;
  status: string;
  /** State.StartedAt, which changes every time the container starts. */
  startedAt: string | null;
  created: string;
  labels: Record<string, string>;
  mounts: MountInfo[];
  env: Record<string, string>;
  /** Config.User, which may be empty. */
  user: string;
}

export interface ExecOptions {
  user?: string;
  workdir?: string;
  /**
   * Variables for the process inside the container. Each one is passed as
   * `-e NAME` without a value, and Docker reads the value from the docker
   * client's own environment. No value therefore appears on a command line
   * (spike 3).
   */
  env?: Record<string, string>;
  /**
   * Text for the process's stdin. Stdin closes after it. The docker client
   * drops output that arrives more than about half a second after its stdin
   * closes, so a long-running process should not rely on input here.
   */
  input?: string | Buffer;
  timeoutMs?: number;
  onOutput?: CommandOptions['onOutput'];
}

interface RawInspect {
  Id: string;
  Name: string;
  Created: string;
  Image: string;
  State?: { Running?: boolean; Status?: string; StartedAt?: string };
  Config?: { Labels?: Record<string, string> | null; Env?: string[] | null; User?: string; Image?: string };
  Mounts?: { Type: string; Source: string; Name?: string; Destination: string; RW: boolean }[] | null;
}

const ZERO_TIME = '0001-01-01T00:00:00Z';

/**
 * Docker Desktop on Windows reports some bind sources, such as file binds, as
 * /run/desktop/mnt/host/c/Users/... in docker inspect. This turns that form
 * back into the Windows path that ACC passed, so comparisons still work.
 */
export function desktopHostPath(source: string): string {
  const m = /^\/run\/desktop\/mnt\/host\/([a-zA-Z])(?:\/(.*))?$/.exec(source);
  if (!m) return source;
  return `${m[1]!.toLowerCase()}:\\${(m[2] ?? '').split('/').join('\\')}`;
}

export function parseInspect(raw: RawInspect): ContainerInfo {
  const env: Record<string, string> = {};
  for (const line of raw.Config?.Env ?? []) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  const startedAt = raw.State?.StartedAt && raw.State.StartedAt !== ZERO_TIME ? raw.State.StartedAt : null;
  return {
    id: raw.Id,
    name: raw.Name.replace(/^\//, ''),
    image: raw.Config?.Image ?? raw.Image,
    running: raw.State?.Running === true,
    status: raw.State?.Status ?? 'unknown',
    startedAt,
    created: raw.Created,
    labels: raw.Config?.Labels ?? {},
    mounts: (raw.Mounts ?? []).map((m) => ({
      type: m.Type,
      source: m.Type === 'bind' ? desktopHostPath(m.Source) : m.Source,
      name: m.Name ?? null,
      destination: m.Destination,
      rw: m.RW,
    })),
    env,
    user: raw.Config?.User ?? '',
  };
}

export class Docker {
  constructor(
    readonly runner: CommandRunner,
    readonly binary = 'docker',
  ) {}

  /** Runs a docker command and returns its result, even on failure. */
  raw(args: string[], opts?: CommandOptions): Promise<CommandResult> {
    return this.runner.run(this.binary, args, opts);
  }

  /** Runs a docker command and throws a CommandError when it fails. */
  async ok(args: string[], opts?: CommandOptions): Promise<string> {
    const r = await this.raw(args, opts);
    if (r.code !== 0) {
      throw new CommandError(`docker ${args[0]} failed: ${firstLine(r.stderr) || `exit ${r.code}`}`, r);
    }
    return r.stdout;
  }

  /** Returns the IDs of containers that match every filter, such as "label=acc.instance=dev". */
  async listIds(filters: string[], all = true): Promise<string[]> {
    const args = ['ps', '--no-trunc', '--format', '{{.ID}}'];
    if (all) args.splice(1, 0, '-a');
    for (const f of filters) args.push('--filter', f);
    const out = await this.ok(args);
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  /** Inspects several containers. Missing containers are left out. */
  async inspectMany(ids: string[]): Promise<ContainerInfo[]> {
    if (ids.length === 0) return [];
    const r = await this.raw(['container', 'inspect', ...ids]);
    // docker prints the containers it found even when one ID is missing.
    let parsed: RawInspect[] = [];
    try {
      parsed = JSON.parse(r.stdout || '[]') as RawInspect[];
    } catch {
      if (r.code !== 0) throw new CommandError(`docker inspect failed: ${firstLine(r.stderr)}`, r);
      throw new Error('docker inspect returned output that is not JSON');
    }
    return parsed.map(parseInspect);
  }

  async inspect(nameOrId: string): Promise<ContainerInfo | null> {
    const [info] = await this.inspectMany([nameOrId]);
    return info ?? null;
  }

  async imageExists(tag: string): Promise<boolean> {
    const r = await this.raw(['image', 'inspect', '--format', '{{.Id}}', tag]);
    return r.code === 0;
  }

  async start(id: string): Promise<void> {
    await this.ok(['start', id]);
  }

  async stop(id: string, timeoutSeconds = 10): Promise<void> {
    await this.ok(['stop', '--time', String(timeoutSeconds), id]);
  }

  /** Removes a container and its anonymous volumes. */
  async remove(id: string): Promise<void> {
    await this.ok(['rm', '-f', '-v', id]);
  }

  /** Builds the `docker exec` argument list. Exported for the session manager's spawn function. */
  static execArgs(container: string, argv: string[], opts: ExecOptions = {}): string[] {
    // Always -i. The docker client 29.10.2 dropped output and the exit code of
    // a `docker exec` without -i after about half a second. With -i it works
    // while the client's stdin stays open (seen on 2026-12-23).
    const args = ['exec', '-i'];
    if (opts.user) args.push('-u', opts.user);
    if (opts.workdir) args.push('-w', opts.workdir);
    for (const name of Object.keys(opts.env ?? {})) args.push('-e', name);
    args.push(container, ...argv);
    return args;
  }

  /** Runs a command inside a running container. */
  exec(container: string, argv: string[], opts: ExecOptions = {}): Promise<CommandResult> {
    return this.raw(Docker.execArgs(container, argv, opts), {
      env: opts.env,
      input: opts.input,
      timeoutMs: opts.timeoutMs ?? 60_000,
      onOutput: opts.onOutput,
    });
  }
}

export function firstLine(s: string): string {
  return (
    s
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}
