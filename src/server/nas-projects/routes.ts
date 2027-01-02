// Routes for putting a project on the NAS and for pushing to it (spec section
// 6.11, items 8 to 10). Each action has a preview and a confirm call with the
// preview's plan key.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { NasLinkInput, NasPushInput } from '../../shared/nas-projects.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { NasProjectsService } from './service.js';

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.code(500).send({ error: err.message });
}

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Project not found.');
  return id;
}

const planKey = { type: 'string', maxLength: 64 } as const;
const linkProps = { accountId: { type: 'string', maxLength: 40 }, repoName: { type: 'string', maxLength: 110 }, includeSecrets: { type: 'boolean' } } as const;
const pushProps = { branch: { type: 'string', minLength: 1, maxLength: 250 } } as const;
const body = (properties: Record<string, unknown>, required: string[]) => ({ schema: { body: { type: 'object', additionalProperties: false, required, properties } } });

type Params = { id: string };

export const nasProjectRoutes: FastifyPluginAsync<{ nasProjects: NasProjectsService }> = async (app, { nasProjects }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  app.get<{ Params: Params }>('/api/projects/:id/nas', async (req) => ({ status: await nasProjects.status(idOf(req.params.id)) }));

  app.post<{ Params: Params; Body: NasLinkInput }>('/api/projects/:id/nas/link/preview', body(linkProps, ['accountId', 'repoName']), async (req) => ({
    preview: await nasProjects.previewLink(idOf(req.params.id), req.body),
  }));
  app.post<{ Params: Params; Body: NasLinkInput & { planKey: string } }>(
    '/api/projects/:id/nas/link',
    body({ ...linkProps, planKey }, ['accountId', 'repoName', 'planKey']),
    async (req) => ({ result: await nasProjects.link(idOf(req.params.id), req.body) }),
  );

  app.post<{ Params: Params; Body: NasPushInput }>('/api/projects/:id/nas/push/preview', body(pushProps, ['branch']), async (req) => ({
    preview: await nasProjects.previewPush(idOf(req.params.id), req.body),
  }));
  app.post<{ Params: Params; Body: NasPushInput & { planKey: string } }>(
    '/api/projects/:id/nas/push',
    body({ ...pushProps, planKey }, ['branch', 'planKey']),
    async (req) => ({ result: await nasProjects.push(idOf(req.params.id), req.body) }),
  );
};
