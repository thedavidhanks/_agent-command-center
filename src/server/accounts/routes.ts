// Routes for the model settings and the GitHub login volumes (milestone M18,
// spec sections 6.10 item 1a, 6.16 item 7, and 6.20 items 7 to 10).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ModelSettings } from '../../shared/accounts.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import type { Settings } from '../settings.js';
import type { GhVolumeService } from './gh-volumes.js';
import { identitySettingsView, placeholderWarnings, updateIdentity, updateOwnerMap, type IdentityPatch } from './identity-settings.js';
import { MAX_GUIDANCE, modelSettingsView, updateModelSettings } from './model-settings.js';
import { providerSettingsView, updateProviderSettings, type ProviderSettingsInput } from './provider-settings.js';

export interface AccountRoutesOptions {
  settings: Settings;
  store: ProjectsStore;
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

export const accountRoutes: FastifyPluginAsync<AccountRoutesOptions> = async (app, { settings, store, ghVolumes }) => {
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

  // Identities and the owner map (milestone M23, spec section 12, items 70 and 2).
  // A value Dave saves here always wins over the private defaults file and the placeholder.
  app.get('/api/settings/accounts', async () => identitySettingsView(settings));
  app.put<{ Params: { account: 'personal' | 'work' }; Body: IdentityPatch }>(
    '/api/settings/accounts/:account',
    {
      schema: {
        params: { type: 'object', properties: { account: { type: 'string', enum: ['personal', 'work'] } } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            login: { type: 'string', minLength: 1, maxLength: 60 },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            email: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (req) => updateIdentity(settings, req.params.account, req.body ?? {}),
  );
  app.put<{ Body: Record<string, 'personal' | 'work'> }>(
    '/api/settings/accounts/owner-map',
    {
      schema: {
        body: { type: 'object', additionalProperties: { type: 'string', enum: ['personal', 'work'] } },
      },
    },
    async (req) => updateOwnerMap(settings, req.body ?? {}),
  );

  // The upgrade-safety warning for Settings and Home (milestone M23, spec section 12, item 70).
  app.get('/api/settings/placeholders', async () => placeholderWarnings(settings, store));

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
