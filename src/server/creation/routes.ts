// Routes for project creation (spec section 6.11).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ACC_ADDONS, ACC_TEMPLATES } from '../../shared/runtime.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { CreateInput, CreationService } from './service.js';

export interface CreationRoutesOptions {
  creation: CreationService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError || err instanceof UnavailableError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.code(500).send({ error: err.message });
}

const nullableText = (max: number) => ({ type: ['string', 'null'], maxLength: max });

const formProps = {
  name: { type: 'string', maxLength: 200 },
  slug: nullableText(100),
  description: { type: 'string', maxLength: 4000 },
  instructions: nullableText(20000),
  kind: { type: 'string', enum: ['code', 'topic'] },
  vcAccountId: nullableText(40),
  asanaAccountId: nullableText(40),
  remote: { type: 'string', enum: ['nas', 'github', 'bitbucket'] },
  template: { anyOf: [{ type: 'string', enum: [...ACC_TEMPLATES, 'none'] }, { type: 'null' }] },
  addons: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...ACC_ADDONS] } },
  catalogItems: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 300 } },
  bundles: { type: 'array', maxItems: 50, items: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'integer', minimum: 1 }] } },
} as const;

const formRequired = ['name', 'description', 'kind', 'vcAccountId', 'asanaAccountId', 'remote'];

export const creationRoutes: FastifyPluginAsync<CreationRoutesOptions> = async (app, { creation }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // The preview lists every file, command, remote, and definition (spec 6.11).
  app.post<{ Body: CreateInput }>(
    '/api/creation/preview',
    { schema: { body: { type: 'object', additionalProperties: false, required: formRequired, properties: formProps } } },
    async (req) => ({ preview: creation.preview(req.body) }),
  );

  app.post<{ Body: CreateInput }>(
    '/api/creation',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...formRequired, 'planKey'],
          properties: { ...formProps, planKey: { type: 'string', maxLength: 64 }, confirmGitHubRepo: nullableText(200), confirmBitbucketRepo: nullableText(200) },
        },
      },
    },
    async (req, reply) => {
      const { preview, result } = await creation.create(req.body);
      return reply.code(result.status === 'failed' ? 500 : 201).send({ result, preview });
    },
  );

  app.get('/api/creation', async () => ({ creations: creation.list() }));
};
