// Routes for catching problems and improving agents (spec sections 6.19 and
// 6.20, items 1 and 3). docs/build/DEVELOPING.md lists each one.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ProposedChange, ReviewSettingsValue } from '../../shared/review.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ReviewService } from './service.js';

export interface ReviewRoutesOptions {
  review: ReviewService;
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

function optionalId(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  return idOf(raw);
}

const overrideSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string', maxLength: 1000 },
    text: { type: ['string', 'null'], maxLength: 20000 },
    behavior: { type: ['string', 'null'], enum: ['allow', 'deny', null] },
    rule: { type: ['string', 'null'], maxLength: 1000 },
    name: { type: ['string', 'null'], maxLength: 200 },
    description: { type: ['string', 'null'], maxLength: 2000 },
    tools: { type: ['array', 'null'], maxItems: 50, items: { type: 'string', maxLength: 200 } },
    model: { type: ['string', 'null'], maxLength: 100 },
    replaceText: { type: ['string', 'null'], maxLength: 20000 },
  },
} as const;

export const reviewRoutes: FastifyPluginAsync<ReviewRoutesOptions> = async (app, { review }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));
  type P = { Params: { id: string } };

  // The Review page in one call, and its parts.
  app.get('/api/review', async () => review.overview());
  app.get('/api/review/count', async () => ({ openFindings: review.openCount() }));
  app.get<{ Querystring: { projectId?: string } }>('/api/review/findings', async (req) => ({ groups: review.openFindings(optionalId(req.query.projectId)) }));
  app.get<{ Querystring: { projectId?: string; status?: string; limit?: string } }>('/api/review/findings/all', async (req) => {
    const statuses = req.query.status ? (req.query.status.split(',') as never[]) : undefined;
    return {
      findings: review.store.listFindings({
        ...(statuses ? { statuses } : {}),
        ...(optionalId(req.query.projectId) !== undefined ? { projectId: optionalId(req.query.projectId)! } : {}),
        limit: Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000),
      }),
    };
  });
  app.get<P>('/api/review/findings/:id', async (req) => {
    const f = review.store.finding(idOf(req.params.id));
    if (!f) throw new NotFoundError('Finding not found.');
    return { finding: f };
  });
  app.get<{ Querystring: { projectId?: string; limit?: string } }>('/api/review/conversations', async (req) => ({
    conversations: review.flaggedConversations({ projectId: optionalId(req.query.projectId), limit: Number(req.query.limit) || 50 }),
  }));
  app.get<P>('/api/review/conversations/:id', async (req) => ({ review: review.conversationReview(idOf(req.params.id)) }));
  app.post<P>('/api/review/conversations/:id/check', async (req) => ({ signs: await review.check(idOf(req.params.id)) }));
  app.post<P>('/api/review/conversations/:id/judge', async (req) => ({ result: await review.runJudge(idOf(req.params.id)) }));
  app.get<{ Querystring: { projectId?: string } }>('/api/review/applied', async (req) => ({ changes: review.appliedChanges(optionalId(req.query.projectId)) }));
  app.get('/api/review/judge', async () => ({ judge: review.judgeStatus() }));
  app.get<{ Querystring: { projectId?: string; weeks?: string } }>('/api/review/interactions', async (req) => ({
    report: review.interactions({ projectId: optionalId(req.query.projectId), weeks: Number(req.query.weeks) || 12 }),
  }));

  // The Went wrong button (spec section 6.19, items 6 and 7).
  app.post<P & { Body: { reason: string } }>(
    '/api/messages/:id/went-wrong',
    { schema: { body: { type: 'object', required: ['reason'], additionalProperties: false, properties: { reason: { type: 'string', maxLength: 2000 } } } } },
    async (req, reply) => reply.code(201).send({ finding: review.flag(idOf(req.params.id), req.body.reason) }),
  );

  // Apply, Dismiss, and Later (spec section 6.19, items 14 to 18 and 23).
  app.post<P & { Body: { override?: Partial<ProposedChange> } }>(
    '/api/review/findings/:id/preview',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { override: overrideSchema } } } },
    async (req) => ({ preview: await review.previewApply(idOf(req.params.id), req.body?.override ?? null) }),
  );
  app.post<P & { Body: { planKey: string; override?: Partial<ProposedChange>; taskPlanKey?: string } }>(
    '/api/review/findings/:id/apply',
    {
      schema: {
        body: {
          type: 'object',
          required: ['planKey'],
          additionalProperties: false,
          properties: { planKey: { type: 'string', maxLength: 200 }, override: overrideSchema, taskPlanKey: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req) => review.apply(idOf(req.params.id), req.body),
  );
  app.post<P>('/api/review/findings/:id/check', async (req) => review.checkManual(idOf(req.params.id)));
  app.post<P & { Body: { reason?: string } }>(
    '/api/review/findings/:id/dismiss',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { reason: { type: 'string', maxLength: 2000 } } } } },
    async (req) => ({ finding: review.dismiss(idOf(req.params.id), req.body?.reason ?? null) }),
  );
  app.post<P>('/api/review/findings/:id/later', async (req) => ({ finding: review.later(idOf(req.params.id)) }));

  // Settings (spec section 6.19, item 12).
  app.get('/api/settings/review', async () => ({ settings: review.settings() }));
  app.put<{ Body: Partial<ReviewSettingsValue> }>(
    '/api/settings/review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { judgeDailyLimit: { type: 'integer' }, judgeDelayMinutes: { type: 'integer' }, enabled: { type: 'boolean' } },
        },
      },
    },
    async (req) => ({ settings: review.updateSettings(req.body ?? {}) }),
  );

  // ACC project agents and skills (spec section 6.19, item 13.3). These change only ACC's database.
  app.get<P>('/api/projects/:id/settings/agents', async (req) => ({ agents: review.projectAgents(idOf(req.params.id)) }));
  app.post<P & { Body: { kind: 'agent' | 'skill'; name: string; description: string; prompt: string; tools?: string[]; model?: string } }>(
    '/api/projects/:id/settings/agents',
    {
      schema: {
        body: {
          type: 'object',
          required: ['kind', 'name', 'description', 'prompt'],
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['agent', 'skill'] },
            name: { type: 'string', maxLength: 64 },
            description: { type: 'string', minLength: 1, maxLength: 2000 },
            prompt: { type: 'string', minLength: 1, maxLength: 50000 },
            tools: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 200 } },
            model: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      return reply.code(201).send({ agent: review.saveProjectAgent(idOf(req.params.id), req.body) });
    },
  );
  app.delete<{ Params: { id: string; agentId: string } }>('/api/projects/:id/settings/agents/:agentId', async (req) => {
    review.deleteProjectAgent(idOf(req.params.id), idOf(req.params.agentId));
    return { deleted: true };
  });
};
