// Request checks that keep the app local (spec section 10).
//
// The server listens only on 127.0.0.1. A web page in Dave's browser could
// still send requests to that address, so the app also checks the Host and
// Origin headers. This blocks DNS rebinding and cross-site requests.
import type { FastifyReply, FastifyRequest } from 'fastify';

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function hostnameOf(hostHeader: string): string {
  // Strip the port. An IPv6 host keeps its brackets.
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0]!.toLowerCase();
}

export function isLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  return LOCAL_HOSTNAMES.has(hostnameOf(hostHeader));
}

export function isLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTNAMES.has(u.hostname === '::1' ? '[::1]' : u.hostname);
  } catch {
    return false;
  }
}

/** The routes that the outside-session hook calls (spec section 6.7, item 15). */
export const HOOK_API_PREFIX = '/api/hook/v1/';

/** The Host that a hook inside a dev container uses to reach the app (spike 2). */
const HOOK_HOSTNAMES = new Set(['host.docker.internal']);

export interface LocalOnlyOptions {
  /**
   * Checks the hook's shared secret. With it, a request to a hook route may
   * address host.docker.internal, but only when the secret is valid (spec
   * section 10, item 6). Without it, that Host is always rejected.
   */
  hookSecretValid?: (req: FastifyRequest) => boolean;
}

/** True when the request is a hook call that may address host.docker.internal. */
function allowedHookHost(req: FastifyRequest, opts: LocalOnlyOptions): boolean {
  if (!opts.hookSecretValid || !req.headers.host) return false;
  if (!HOOK_HOSTNAMES.has(hostnameOf(req.headers.host))) return false;
  if (!req.url.startsWith(HOOK_API_PREFIX)) return false;
  return opts.hookSecretValid(req);
}

export function createLocalOnlyHook(opts: LocalOnlyOptions = {}) {
  return async function localOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!isLocalHost(req.headers.host) && !allowedHookHost(req, opts)) {
      await reply.code(403).send({ error: 'Requests must address 127.0.0.1 or localhost' });
      return;
    }
    if (!isLocalOrigin(req.headers.origin)) {
      await reply.code(403).send({ error: 'Cross-origin requests are not allowed' });
    }
  };
}

export const localOnlyHook = createLocalOnlyHook();
