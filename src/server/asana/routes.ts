// Routes for Asana settings and Asana task lists (spec sections 6.10, items 8
// to 10, and 6.13, item 1.2).
//
// A token travels only in the body of PUT /api/settings/asana/:account.
// Fastify's request log records the method and the URL, never the body. No
// route echoes a body, and the error handler never passes a raw error to
// Fastify, because a JSON parse error can quote part of the body.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import { parseAsanaAccount, type AsanaService } from './service.js';

export interface AsanaRoutesOptions {
  asana: AsanaService;
}

const gidSchema = { type: 'string', pattern: '^[0-9]{1,30}$' } as const;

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
    // A JSON parse error quotes part of the body, which may hold the token.
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The Asana route failed.');
  return reply.code(500).send({ error: 'The Asana request failed inside ACC.' });
}

export const asanaRoutes: FastifyPluginAsync<AsanaRoutesOptions> = async (app, { asana }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // ---- Settings ----

  app.get('/api/settings/asana', async () => ({ accounts: asana.status() }));

  app.put<{ Params: { account: string }; Body: { token: string; workspaceGid?: string | null } }>(
    '/api/settings/asana/:account',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['token'],
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 500 },
            workspaceGid: { anyOf: [gidSchema, { type: 'null' }] },
          },
        },
      },
    },
    async (req) => asana.saveToken(parseAsanaAccount(req.params.account), req.body.token, req.body.workspaceGid ?? null),
  );

  app.put<{ Params: { account: string }; Body: { workspaceGid: string } }>(
    '/api/settings/asana/:account/workspace',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['workspaceGid'],
          properties: { workspaceGid: gidSchema },
        },
      },
    },
    async (req) => asana.setWorkspace(parseAsanaAccount(req.params.account), req.body.workspaceGid),
  );

  app.post<{ Params: { account: string } }>('/api/settings/asana/:account/test', async (req) =>
    asana.test(parseAsanaAccount(req.params.account)),
  );

  app.delete<{ Params: { account: string } }>('/api/settings/asana/:account', async (req) => {
    asana.removeToken(parseAsanaAccount(req.params.account));
    return { removed: true };
  });

  // ---- Task lists ----

  app.get<{ Querystring: { account?: string } }>('/api/asana/tasks', async (req) =>
    asana.listTasks(parseAsanaAccount(req.query.account)),
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/asana/tasks', async (req) =>
    asana.listTasksForProject(idOf(req.params.id)),
  );
};
