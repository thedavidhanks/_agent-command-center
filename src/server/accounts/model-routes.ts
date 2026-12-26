// Routes for the model settings and the default provider (milestone M18, spec
// sections 6.14, 6.16 item 7, and 6.20 items 7 to 10). The accounts have their
// own routes in account-routes.ts.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ModelSettings } from '../../shared/accounts.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { Settings } from '../settings.js';
import { MAX_GUIDANCE, modelSettingsView, updateModelSettings } from './model-settings.js';
import { providerSettingsView, updateProviderSettings, type ProviderSettingsInput } from './provider-settings.js';

export interface ModelRoutesOptions {
  settings: Settings;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError || err instanceof UnavailableError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.code(500).send({ error: err.message });
}

const modelId = { type: 'string', minLength: 1, maxLength: 100 };

export const modelRoutes: FastifyPluginAsync<ModelRoutesOptions> = async (app, { settings }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // Model IDs, the helper model, and the model guidance (spec section 6.20, items 7, 8, and 10).
  // These change only ACC's database and apply to new sessions.
  app.get('/api/settings/models', async () => modelSettingsView(settings));
  app.put<{ Body: Partial<ModelSettings> }>(
    '/api/settings/models',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            opus: modelId,
            sonnet: modelId,
            haiku: modelId,
            subagentModel: modelId,
            modelGuidance: { type: 'string', maxLength: MAX_GUIDANCE + 200 },
          },
        },
      },
    },
    async (req) => updateModelSettings(settings, req.body ?? {}),
  );

  // The default model provider (spec sections 6.14 and 6.16). A value Dave
  // saves here always wins over the private defaults file and ACC's own
  // environment. Only Vertex is built; Dave chose Vertex only for now on
  // 2026-12-24, 03:51 UTC (spec section 6.14, item 4).
  app.get('/api/settings/provider', async () => providerSettingsView(settings));
  app.put<{ Body: ProviderSettingsInput }>(
    '/api/settings/provider',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'projectId', 'region'],
          properties: {
            kind: { type: 'string', enum: ['vertex'] },
            projectId: { type: 'string', maxLength: 63 },
            region: { type: 'string', maxLength: 40 },
          },
        },
      },
    },
    async (req) => updateProviderSettings(settings, req.body),
  );
};
