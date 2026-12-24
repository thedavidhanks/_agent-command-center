// Routes for the project settings page (spec section 6.12, items 4 and 5).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ProductionTarget, SettingsFileChange } from '../../shared/creation.js';
import type { Account } from '../../shared/types.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectSettingsService } from './service.js';

export interface ProjectSettingsRoutesOptions {
  projectSettings: ProjectSettingsService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError || err instanceof UnavailableError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.code(500).send({ error: err.message });
}

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Not found.');
  return id;
}

const keyList = { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 500 } } as const;

const changeProps = {
  enablePlugins: keyList,
  disablePlugins: keyList,
  addBundles: { type: 'array', maxItems: 50, items: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'integer', minimum: 1 }] } },
  addAllow: keyList,
  addDeny: keyList,
  removeAllow: keyList,
  removeDeny: keyList,
  addMcpServers: keyList,
  removeMcpServers: keyList,
  claudeMd: { type: 'string', maxLength: 200000 },
} as const;

export const projectSettingsRoutes: FastifyPluginAsync<ProjectSettingsRoutesOptions> = async (app, { projectSettings: svc }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));
  const base = '/api/projects/:id/settings';
  type P = { Params: { id: string } };
  type PR = { Params: { id: string; ruleId: string } };

  app.get<P>(base, async (req) => ({ settings: svc.view(idOf(req.params.id)) }));

  // File changes: preview first, then apply with the plan key.
  app.post<P & { Body: SettingsFileChange }>(
    `${base}/preview`,
    { schema: { body: { type: 'object', additionalProperties: false, properties: changeProps } } },
    async (req) => ({ preview: svc.preview(idOf(req.params.id), req.body ?? {}) }),
  );

  app.post<P & { Body: SettingsFileChange & { planKey: string } }>(
    `${base}/apply`,
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['planKey'],
          properties: { ...changeProps, planKey: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (req) => {
      const { planKey, ...change } = req.body;
      return svc.apply(idOf(req.params.id), change, planKey);
    },
  );

  // Database-only settings. They change no project file.
  app.put<P & { Body: { account: Account } }>(
    `${base}/account`,
    { schema: { body: { type: 'object', additionalProperties: false, required: ['account'], properties: { account: { type: 'string', enum: ['personal', 'work', 'none'] } } } } },
    async (req) => svc.setAccount(idOf(req.params.id), req.body.account),
  );

  app.put<P & { Body: { provider: { kind: 'own' | 'default' | 'vertex'; projectId?: string | null; region?: string | null; model?: string | null } } }>(
    `${base}/provider`,
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['provider'],
          properties: {
            provider: {
              type: 'object',
              additionalProperties: false,
              required: ['kind'],
              properties: {
                kind: { type: 'string', enum: ['own', 'default', 'vertex'] },
                projectId: { type: ['string', 'null'], maxLength: 63 },
                region: { type: ['string', 'null'], maxLength: 40 },
                model: { type: ['string', 'null'], maxLength: 100 },
              },
            },
          },
        },
      },
    },
    async (req) => svc.setProvider(idOf(req.params.id), req.body.provider),
  );

  app.put<P & { Body: { enabled: boolean } }>(
    `${base}/phone-alerts`,
    { schema: { body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => svc.setPhoneAlerts(idOf(req.params.id), req.body.enabled),
  );

  app.put<P & { Body: { leadModel: string | null } }>(
    `${base}/lead-model`,
    {
      schema: {
        body: { type: 'object', additionalProperties: false, required: ['leadModel'], properties: { leadModel: { type: ['string', 'null'], maxLength: 100 } } },
      },
    },
    async (req) => svc.setLeadModel(idOf(req.params.id), req.body.leadModel),
  );

  app.put<P & { Body: { targets: ProductionTarget[] } }>(
    `${base}/production-targets`,
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['targets'],
          properties: {
            targets: {
              type: 'array',
              maxItems: 50,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['kind', 'value'],
                properties: {
                  kind: { type: 'string', enum: ['salesforce-org', 'other'] },
                  value: { type: 'string', maxLength: 100 },
                  note: { type: ['string', 'null'], maxLength: 500 },
                },
              },
            },
          },
        },
      },
    },
    async (req) => svc.setProductionTargets(idOf(req.params.id), req.body.targets),
  );

  app.get<P>(`${base}/rules`, async (req) => ({ rules: svc.rules(idOf(req.params.id)) }));
  app.post<P & { Body: { text: string } }>(
    `${base}/rules`,
    { schema: { body: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', maxLength: 4000 } } } } },
    async (req, reply) => reply.code(201).send(svc.addRule(idOf(req.params.id), req.body.text)),
  );
  app.patch<PR & { Body: { text?: string; enabled?: boolean } }>(
    `${base}/rules/:ruleId`,
    {
      schema: {
        body: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', maxLength: 4000 }, enabled: { type: 'boolean' } } },
      },
    },
    async (req) => svc.updateRule(idOf(req.params.id), idOf(req.params.ruleId), req.body ?? {}),
  );
  app.delete<PR>(`${base}/rules/:ruleId`, async (req) => svc.deleteRule(idOf(req.params.id), idOf(req.params.ruleId)));

  app.get<P>(`${base}/permission-rules`, async (req) => ({ permissionRules: svc.permissionRules(idOf(req.params.id)) }));
  app.post<P & { Body: { behavior: 'allow' | 'deny'; rule: string } }>(
    `${base}/permission-rules`,
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['behavior', 'rule'],
          properties: { behavior: { type: 'string', enum: ['allow', 'deny'] }, rule: { type: 'string', maxLength: 500 } },
        },
      },
    },
    async (req, reply) => reply.code(201).send(svc.addPermissionRule(idOf(req.params.id), req.body.behavior, req.body.rule)),
  );
  app.delete<PR>(`${base}/permission-rules/:ruleId`, async (req) => svc.deletePermissionRule(idOf(req.params.id), idOf(req.params.ruleId)));
};
