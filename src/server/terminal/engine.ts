// A TTY exec over the Docker Engine API (milestone M21, spec section 11,
// item 6).
//
// The browser terminal needs a real TTY inside a container. Three choices
// were ruled out:
//   1. node-pty is a native module, and .npmrc sets ignore-scripts=true.
//   2. `docker exec -t` needs a TTY on the client side, which the server lacks.
//   3. `docker exec -i` without -t gives no TTY, so gcloud, gh, and sf would
//      not prompt.
// The Engine API gives a TTY without any of those. ACC creates an exec with
// Tty set, starts it on an upgraded HTTP connection, and then owns a raw
// two-way byte stream. POST /exec/{id}/resize sets the window size.
//
// ACC reaches the API over the Unix socket that DOCKER_HOST names, or over
// /var/run/docker.sock. That is the socat copy in ACC's container (DEVELOPING.md,
// "The Docker socket"). The stream never half-closes, so socat's half-second
// cut does not apply.
//
// Nothing here logs or stores the stream. It may carry tokens and codes.
import http from 'node:http';
import type { Duplex } from 'node:stream';

export interface TtyExecSpec {
  /** A container name or ID that the caller already checked. */
  container: string;
  argv: string[];
  user: string;
  workdir?: string;
  /** NAME=value entries. Never put a secret here, because docker inspect shows them. */
  env?: string[];
  cols: number;
  rows: number;
}

export interface TtyExec {
  /** The raw terminal bytes in both directions. */
  readonly stream: Duplex;
  resize(cols: number, rows: number): Promise<void>;
  /** The exit code once the process ended, or null while it runs or when Docker can't say. */
  exitCode(): Promise<number | null>;
  /** True while the process runs. */
  running(): Promise<boolean>;
}

export interface TtyBackend {
  open(spec: TtyExecSpec): Promise<TtyExec>;
}

/** The Unix socket of the Docker Engine API. */
export function dockerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.DOCKER_HOST?.trim() ?? '';
  if (!host) return '/var/run/docker.sock';
  if (host.startsWith('unix://')) return host.slice('unix://'.length);
  throw new Error(`ACC opens terminals only over a Unix socket, and DOCKER_HOST is ${host.split(':')[0]}.`);
}

interface ApiResult {
  status: number;
  body: Buffer;
}

/** Docker's error text from a JSON body, without anything else. */
function apiMessage(r: ApiResult): string {
  try {
    const j = JSON.parse(r.body.toString('utf8')) as { message?: unknown };
    if (typeof j.message === 'string') return j.message.slice(0, 300);
  } catch {
    // Not JSON.
  }
  return `HTTP ${r.status}`;
}

export class DockerEngineTty implements TtyBackend {
  private socket: string | null;

  /** Without a socket path, the first call reads DOCKER_HOST. */
  constructor(
    socketPath?: string,
    private readonly timeoutMs = 15_000,
  ) {
    this.socket = socketPath ?? null;
  }

  private get socketPath(): string {
    this.socket ??= dockerSocketPath();
    return this.socket;
  }

  private request(method: string, path: string, body?: unknown): Promise<ApiResult> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error('The Docker Engine API did not answer in time.')));
      req.on('error', reject);
      req.end(payload);
    });
  }

  async open(spec: TtyExecSpec): Promise<TtyExec> {
    const created = await this.request('POST', `/containers/${encodeURIComponent(spec.container)}/exec`, {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: spec.argv,
      User: spec.user,
      ...(spec.workdir ? { WorkingDir: spec.workdir } : {}),
      Env: spec.env ?? [],
    });
    if (created.status === 404) throw new Error(`Docker has no container named ${spec.container}.`);
    if (created.status === 409) throw new Error(`The container ${spec.container} is not running.`);
    if (created.status !== 201) throw new Error(`Docker could not create the terminal: ${apiMessage(created)}`);
    const id = (JSON.parse(created.body.toString('utf8')) as { Id: string }).Id;
    if (!/^[a-f0-9]{12,128}$/i.test(id)) throw new Error('Docker returned an exec ID that ACC does not accept.');

    const stream = await this.startHijacked(id);
    const exec: TtyExec = {
      stream,
      resize: async (cols, rows) => {
        const r = await this.request('POST', `/exec/${id}/resize?h=${rows}&w=${cols}`);
        // A finished exec answers 404 or 409, which is not worth reporting.
        if (r.status >= 500) throw new Error(`Docker could not resize the terminal: ${apiMessage(r)}`);
      },
      running: async () => {
        const r = await this.request('GET', `/exec/${id}/json`);
        if (r.status !== 200) return false;
        return (JSON.parse(r.body.toString('utf8')) as { Running?: boolean }).Running === true;
      },
      exitCode: async () => {
        // Docker may still report the exec as running for a moment after the stream ends.
        for (let i = 0; i < 20; i++) {
          const r = await this.request('GET', `/exec/${id}/json`);
          if (r.status !== 200) return null;
          const j = JSON.parse(r.body.toString('utf8')) as { Running?: boolean; ExitCode?: number | null };
          if (!j.Running) return typeof j.ExitCode === 'number' ? j.ExitCode : null;
          await new Promise((res) => setTimeout(res, 100));
        }
        return null;
      },
    };
    await exec.resize(spec.cols, spec.rows).catch(() => {});
    return exec;
  }

  /** Starts the exec on an upgraded connection and returns the raw socket. */
  private startHijacked(id: string): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({ Detach: false, Tty: true });
      const req = http.request({
        socketPath: this.socketPath,
        method: 'POST',
        path: `/exec/${id}/start`,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          connection: 'Upgrade',
          upgrade: 'tcp',
        },
        timeout: this.timeoutMs,
      });
      req.on('upgrade', (_res, socket, head) => {
        socket.setTimeout(0);
        if (head.length > 0) socket.unshift(head);
        resolve(socket);
      });
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          reject(new Error(`Docker did not start the terminal: ${apiMessage({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) })}`)),
        );
      });
      req.on('timeout', () => req.destroy(new Error('The Docker Engine API did not start the terminal in time.')));
      req.on('error', reject);
      req.end(payload);
    });
  }
}
