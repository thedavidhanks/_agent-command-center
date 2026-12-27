// Routes for adding a project by its folder or by its git origin, and for
// removing one (milestone M19). Every change has a preview and a confirm
// call with the preview's plan key.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { AddCloneInput, AddFolderInput, RemoveProjectInput } from '../../shared/add-project.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import { RuntimeError } from '../runtime/index.js';
import type { AddProjectService } from './service.js';

export interface AddProjectRoutesOptions {
  add: AddProjectService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError || err instanceof UnavailableError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if (err instanceof RuntimeError) return reply.code(err.statusCode).send({ error: err.message });
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.code(500).send({ error: err.message });
}

// An account ID, or null for none (Phase 8 spec section 5.4).
const ACCOUNT = { type: ['string', 'null'], maxLength: 40 } as const;
// The same shape as the project settings page's provider PUT body (spec section 6.14, item 1).
const MODEL_PROVIDER = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['own', 'default', 'vertex'] },
    projectId: { type: ['string', 'null'], maxLength: 63 },
    region: { type: ['string', 'null'], maxLength: 40 },
    model: { type: ['string', 'null'], maxLength: 100 },
  },
} as const;
const folderProps = { path: { type: 'string', maxLength: 1000 }, vcAccountId: ACCOUNT, asanaAccountId: ACCOUNT, modelProvider: MODEL_PROVIDER } as const;
const cloneProps = { url: { type: 'string', maxLength: 500 }, vcAccountId: ACCOUNT, asanaAccountId: ACCOUNT, slug: { type: ['string', 'null'], maxLength: 63 }, modelProvider: MODEL_PROVIDER } as const;
const removeProps = { deleteVolume: { type: 'boolean' } } as const;

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Project not found.');
  return id;
}

export const addProjectRoutes: FastifyPluginAsync<AddProjectRoutesOptions> = async (app, { add }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  app.get('/api/projects/add/status', async () => ({ status: add.status() }));

  app.get<{ Querystring: { accountId: string } }>(
    '/api/projects/add/repos',
    { schema: { querystring: { type: 'object', required: ['accountId'], properties: { accountId: { type: 'string', minLength: 1, maxLength: 40 } } } } },
    async (req) => ({ list: await add.repos(req.query.accountId) }),
  );

  app.post<{ Body: AddFolderInput }>(
    '/api/projects/add/folder/preview',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'vcAccountId', 'asanaAccountId'], properties: folderProps } } },
    async (req) => ({ preview: add.previewFolder(req.body) }),
  );

  app.post<{ Body: AddFolderInput & { planKey: string } }>(
    '/api/projects/add/folder',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'vcAccountId', 'asanaAccountId', 'planKey'],
          properties: { ...folderProps, planKey: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (req, reply) => reply.code(201).send({ result: await add.addFolder(req.body) }),
  );

  app.post<{ Body: AddCloneInput }>(
    '/api/projects/add/clone/preview',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['url', 'vcAccountId', 'asanaAccountId'], properties: cloneProps } } },
    async (req) => ({ preview: await add.previewClone(req.body) }),
  );

  app.post<{ Body: AddCloneInput & { planKey: string } }>(
    '/api/projects/add/clone',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['url', 'vcAccountId', 'asanaAccountId', 'planKey'],
          properties: { ...cloneProps, planKey: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (req, reply) => {
      const result = await add.clone(req.body);
      return reply.code(result.ok ? 201 : 502).send({ result });
    },
  );

  app.post<{ Params: { id: string }; Body: RemoveProjectInput | undefined }>(
    '/api/projects/:id/remove/preview',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: removeProps } } },
    async (req) => ({ preview: add.previewRemove(idOf(req.params.id), req.body ?? {}) }),
  );

  app.post<{ Params: { id: string }; Body: RemoveProjectInput & { planKey: string; confirmVolume?: string | null } }>(
    '/api/projects/:id/remove',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['planKey'],
          properties: { ...removeProps, planKey: { type: 'string', maxLength: 64 }, confirmVolume: { type: ['string', 'null'], maxLength: 200 } },
        },
      },
    },
    async (req) => add.remove(idOf(req.params.id), req.body),
  );
};
