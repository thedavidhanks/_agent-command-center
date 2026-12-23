// Routes for the model settings and the GitHub login volumes (milestone M18,
// spec sections 6.10 item 1a, 6.16 item 7, and 6.20 items 7 to 10).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ModelSettings } from '../../shared/accounts.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { Settings } from '../settings.js';
import type { GhVolumeService } from './gh-volumes.js';
import { MAX_GUIDANCE, modelSettingsView, updateModelSettings } from './model-settings.js';

export interface AccountRoutesOptions {
  settings: Settings;
  ghVolumes?: GhVolumeService;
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

export const accountRoutes: FastifyPluginAsync<AccountRoutesOptions> = async (app, { settings, ghVolumes }) => {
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

  if (!ghVolumes) return;

  // The split GitHub login volumes (spec section 6.10, item 1a).
  app.get<{ Querystring: { refresh?: string } }>('/api/settings/github/volumes', async (req) => ({
    report: await ghVolumes.report(req.query.refresh === '1'),
  }));
  app.post('/api/settings/github/volumes/check', async () => ({ report: await ghVolumes.report(true) }));
  app.post('/api/settings/github/volumes/image', async (_req, reply) => reply.code(202).send({ image: await ghVolumes.buildImage() }));
  app.post<{ Params: { account: string } }>('/api/settings/github/volumes/:account/preview', async (req) => ({
    preview: await ghVolumes.preview(req.params.account),
  }));
  app.post<{ Params: { account: string }; Body: { planKey: string } }>(
    '/api/settings/github/volumes/:account/fill',
    {
      schema: {
        body: { type: 'object', additionalProperties: false, required: ['planKey'], properties: { planKey: { type: 'string', minLength: 1, maxLength: 64 } } },
      },
    },
    async (req, reply) => {
      const { preview, result } = await ghVolumes.fill(req.params.account, req.body.planKey);
      if (!result.ok) return reply.code(502).send({ error: result.message, result, preview });
      return { result, preview };
    },
  );
};
