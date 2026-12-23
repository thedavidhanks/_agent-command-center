// The address that the server binds to. Spec section 10, item 1, and section 6.17.
//
// The app listens only on 127.0.0.1. The daily instance runs in a container,
// and Docker can forward a published port only to the container's own network
// interface. Inside that container the server must therefore bind to 0.0.0.0.
// The compose file publishes the port only on the host's 127.0.0.1, so the app
// stays unreachable from other machines.
//
// The rule has three locks:
//   1. ACC_LISTEN_HOST must be 127.0.0.1 (the default) or 0.0.0.0.
//   2. 0.0.0.0 also needs ACC_PUBLISHED_ON_HOST_LOOPBACK=1 and a container.
//   3. Before it listens, the server asks Docker how its own port is
//      published. It refuses to start when any binding is not loopback.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';

export type ListenAddress = '127.0.0.1' | '0.0.0.0';

export interface ListenDecision {
  host: ListenAddress;
  /** True when the server must check its published port before it listens. */
  verifyPublishedPort: boolean;
  /** A message for the log, or null. */
  warning: string | null;
}

export const LOOPBACK_FLAG = 'ACC_PUBLISHED_ON_HOST_LOOPBACK';

/** True when the process runs in a Docker or Podman container. */
export function detectContainer(exists: (p: string) => boolean = existsSync): boolean {
  return exists('/.dockerenv') || exists('/run/.containerenv');
}

/**
 * Decides the listen address from the environment. It throws when the
 * environment asks for anything that the rule does not allow.
 */
export function resolveListenHost(env: NodeJS.ProcessEnv, inContainer: () => boolean): ListenDecision {
  const raw = env.ACC_LISTEN_HOST?.trim() || '127.0.0.1';
  if (raw === '127.0.0.1') {
    return { host: '127.0.0.1', verifyPublishedPort: false, warning: null };
  }
  if (raw !== '0.0.0.0') {
    throw new Error(`ACC_LISTEN_HOST must be "127.0.0.1" or "0.0.0.0", not "${raw}"`);
  }
  if (env[LOOPBACK_FLAG] !== '1') {
    throw new Error(
      `ACC_LISTEN_HOST=0.0.0.0 needs ${LOOPBACK_FLAG}=1. ` +
        'Set it only in a container whose port Docker publishes on the host\'s 127.0.0.1 alone.',
    );
  }
  if (!inContainer()) {
    throw new Error('ACC_LISTEN_HOST=0.0.0.0 is allowed only inside a container. Use 127.0.0.1.');
  }
  return {
    host: '0.0.0.0',
    verifyPublishedPort: true,
    warning:
      'ACC listens on 0.0.0.0 inside its container. ' +
      'Docker must publish the port only on the host\'s 127.0.0.1. The server checks this before it starts.',
  };
}

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1']);

interface PortBinding {
  HostIp?: string;
  HostPort?: string;
}

/**
 * Checks one container's `docker inspect` object. It returns null when every
 * binding of the port is on loopback, and a reason otherwise.
 */
export function checkPortBindings(inspect: unknown, containerPort: number): string | null {
  const c = (Array.isArray(inspect) ? inspect[0] : inspect) as
    | {
        HostConfig?: {
          NetworkMode?: string;
          PublishAllPorts?: boolean;
          PortBindings?: Record<string, PortBinding[] | null> | null;
        };
        NetworkSettings?: { Ports?: Record<string, PortBinding[] | null> | null };
      }
    | undefined;
  if (!c || typeof c !== 'object' || !c.HostConfig) {
    return 'docker inspect returned no container';
  }
  if (c.HostConfig.NetworkMode === 'host') {
    return 'the container uses the host network, so 0.0.0.0 would be the host\'s every interface';
  }
  if (c.HostConfig.PublishAllPorts) {
    return 'the container publishes all ports, which binds them on every host interface';
  }
  const key = `${containerPort}/tcp`;
  const bindings = [
    ...(c.HostConfig.PortBindings?.[key] ?? []),
    ...(c.NetworkSettings?.Ports?.[key] ?? []),
  ];
  for (const b of bindings) {
    const ip = b.HostIp ?? '';
    if (!LOOPBACK_IPS.has(ip)) {
      return `port ${key} is published on host address "${ip || 'every interface'}", not on 127.0.0.1`;
    }
  }
  return null;
}

export type DockerInspect = (ref: string) => Promise<string>;

const defaultInspect: DockerInspect = (ref) =>
  new Promise((resolve, reject) => {
    execFile('docker', ['inspect', '--type', 'container', ref], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`docker inspect ${ref} failed: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
  });

/**
 * Asks Docker how this container publishes the port. It throws unless every
 * binding is on loopback. A failed inspect also throws, so the check fails
 * closed.
 */
export async function assertPublishedOnLoopback(opts: {
  port: number;
  /** The container's name or ID. Docker sets the hostname to the short ID. */
  containerRef?: string;
  inspect?: DockerInspect;
}): Promise<void> {
  const ref = opts.containerRef?.trim() || os.hostname();
  const inspect = opts.inspect ?? defaultInspect;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await inspect(ref));
  } catch (err) {
    throw new Error(
      `Refusing to listen on 0.0.0.0: ACC could not check how container "${ref}" publishes its port. ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  const problem = checkPortBindings(parsed, opts.port);
  if (problem) {
    throw new Error(`Refusing to listen on 0.0.0.0: ${problem}.`);
  }
}
