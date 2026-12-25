// Routes of the setup screen (Phase 8 spec section 4). The provider is saved
// through PUT /api/settings/provider, and accounts through the account routes.
import type { FastifyError, FastifyPluginAsync } from 'fastify';
import { OPTIONAL_ITEMS, READINESS_CHECKS, type OptionalItem, type ReadinessCheckId } from '../../shared/setup.js';
import { NotReadyError, type SetupService } from './service.js';

export const setupRoutes: FastifyPluginAsync<{ setup: SetupService }> = async (app, { setup }) => {
  app.setErrorHandler((err: FastifyError | Error, _req, reply) => {
    if (err instanceof NotReadyError) return reply.code(409).send(err.body);
    return reply.code((err as FastifyError).validation ? 400 : 500).send({ error: err.message });
  });

  app.get('/api/setup/status', async () => setup.status());

  app.post<{ Body: { checks?: ReadinessCheckId[] } | undefined }>(
    '/api/setup/check',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: { checks: { type: 'array', maxItems: 20, items: { type: 'string', enum: [...READINESS_CHECKS] } } },
        },
      },
    },
    async (req) => setup.run(req.body?.checks),
  );

  app.post<{ Body: { item: OptionalItem; skipped: boolean } }>(
    '/api/setup/skip',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['item', 'skipped'],
          properties: { item: { type: 'string', enum: [...OPTIONAL_ITEMS] }, skipped: { type: 'boolean' } },
        },
      },
    },
    async (req) => setup.skip(req.body.item, req.body.skipped),
  );

  app.post('/api/setup/complete', async () => setup.finish());
};
