// Routes for project creation and the NAS settings (spec sections 6.11 and
// 6.16).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ACC_ADDONS, ACC_TEMPLATES } from '../../shared/runtime.js';
import type { NasSettings } from '../../shared/creation.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { CreateInput, CreationService } from './service.js';
import type { NasService } from './nas.js';

export interface CreationRoutesOptions {
  creation: CreationService;
  nas: NasService;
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
  account: { type: 'string', enum: ['personal', 'work'] },
  remote: { type: 'string', enum: ['nas', 'github-personal', 'github-work', 'bitbucket'] },
  template: { anyOf: [{ type: 'string', enum: [...ACC_TEMPLATES, 'none'] }, { type: 'null' }] },
  addons: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...ACC_ADDONS] } },
  catalogItems: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 300 } },
  bundles: { type: 'array', maxItems: 50, items: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'integer', minimum: 1 }] } },
} as const;

const formRequired = ['name', 'description', 'kind', 'account', 'remote'];

export const creationRoutes: FastifyPluginAsync<CreationRoutesOptions> = async (app, { creation, nas }) => {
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

  // NAS settings, key, and connection test (spec section 6.11, item 5).
  app.get('/api/settings/nas', async () => ({ settings: nas.settings(), key: nas.keyStatus() }));

  app.put<{ Body: Partial<NasSettings> }>(
    '/api/settings/nas',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            host: { type: 'string', maxLength: 253 },
            user: { type: 'string', maxLength: 32 },
            port: { type: 'integer', minimum: 1, maximum: 65535 },
            basePath: { type: 'string', maxLength: 250 },
          },
        },
      },
    },
    async (req) => ({ settings: nas.saveSettings(req.body ?? {}), key: nas.keyStatus() }),
  );

  app.post<{ Body: { replace?: boolean } | undefined }>(
    '/api/settings/nas/key',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { replace: { type: 'boolean' } } } } },
    async (req, reply) => reply.code(201).send({ key: nas.generateKey({ replace: req.body?.replace === true }) }),
  );

  app.post('/api/settings/nas/test', async () => ({ result: await nas.test() }));

  // NAS host key pinning (milestone M23, spec section 12, item 73).
  app.get('/api/settings/nas/host-key', async () => ({ pinned: nas.pinnedHostKey() }));
  app.post('/api/settings/nas/host-key/check', async () => ({ result: await nas.checkHostKey() }));
  app.post('/api/settings/nas/host-key/trust', async () => ({ result: await nas.trustHostKey() }));
  app.delete('/api/settings/nas/host-key', async () => {
    nas.removeHostKey();
    return { pinned: null };
  });
};
