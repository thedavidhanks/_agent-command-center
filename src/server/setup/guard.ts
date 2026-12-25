// Blocks every route that adds a project while readiness fails (Phase 8 spec
// section 4.1, item 3).
//
// The rule is one hook on the whole app. It matches the pattern of the route
// that Fastify chose, not the raw URL, so an odd spelling of the URL can't
// slip past. It matches by prefix, so a new add route is blocked by default.
//
// Previews stay open. They only read, and Dave can plan a project while he
// fixes a check.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SetupService } from './service.js';

const ADDS_PROJECT = /^\/api\/(projects(\/(add|clone|create|import)(\/.*)?)?|creation(\/.*)?)\/?$/;

/** True for a route that adds, clones, creates, or imports a project. */
export function addsProject(method: string, route: string | undefined): boolean {
  return (method === 'POST' || method === 'PUT') && route !== undefined && ADDS_PROJECT.test(route) && !/\/preview\/?$/.test(route);
}

export function createReadinessHook(setup: SetupService) {
  return async function readiness(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!addsProject(req.method, req.routeOptions.url)) return;
    const body = await setup.blocked();
    if (body) await reply.code(409).send(body);
  };
}
