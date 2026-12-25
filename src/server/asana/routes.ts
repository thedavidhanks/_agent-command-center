// Routes for Asana task lists (spec sections 6.10, items 8 to 10, and 6.13,
// item 1.2). The accounts routes save and check the tokens (Phase 8 spec
// section 5.3, item 4).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { AsanaService } from './service.js';

export interface AsanaRoutesOptions {
  asana: AsanaService;
}

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Not found.');
  return id;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (
    err instanceof InvalidInputError ||
    err instanceof NotFoundError ||
    err instanceof ConflictError ||
    err instanceof UnavailableError
  ) {
    return reply.code(err.status).send({ error: err.message });
  }
  // Schema messages name the field and the rule, never the value.
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  const status = (err as FastifyError).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The Asana route failed.');
  return reply.code(500).send({ error: 'The Asana request failed inside ACC.' });
}

export const asanaRoutes: FastifyPluginAsync<AsanaRoutesOptions> = async (app, { asana }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // The account is an Asana account's ID.
  app.get<{ Querystring: { account?: string } }>('/api/asana/tasks', async (req) =>
    asana.listTasks(req.query.account),
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/asana/tasks', async (req) =>
    asana.listTasksForProject(idOf(req.params.id)),
  );
};
