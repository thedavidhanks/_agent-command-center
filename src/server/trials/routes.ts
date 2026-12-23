// Routes for usage records, agent suggestions, agent trials, and adopted
// agents (milestone M14, spec section 6.20, items 12 to 32).
// docs/build/DEVELOPING.md lists each one.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { TrialSettingsValue } from '../../shared/trials.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { UsageService } from '../usage/service.js';
import type { AdoptionInput, AdoptionService } from './adoption.js';
import type { TrialInput, TrialService } from './service.js';

export interface TrialRoutesOptions {
  usage: UsageService;
  trials: TrialService;
  adoption: AdoptionService;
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

function optionalLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new InvalidInputError('The limit must be a positive whole number.');
  return n;
}

const definitionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'prompt'],
  properties: {
    name: { type: 'string', maxLength: 64 },
    description: { type: 'string', maxLength: 2000 },
    prompt: { type: 'string', maxLength: 20000 },
    tools: { type: ['array', 'null'], maxItems: 30, items: { type: 'string', maxLength: 300 } },
  },
} as const;

const trialBodyProps = {
  definition: { anyOf: [definitionSchema, { type: 'null' }] },
  models: { type: ['array', 'null'], maxItems: 4, items: { type: 'string', maxLength: 100 } },
  compareToday: { type: ['boolean', 'null'] },
  cases: {
    type: ['array', 'null'],
    maxItems: 20,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['usageRecordId'],
      properties: { usageRecordId: { type: 'integer', minimum: 1 }, prompt: { type: ['string', 'null'], maxLength: 20000 } },
    },
  },
} as const;

const adoptionProps = {
  destination: { type: 'string', enum: ['project_agent', 'catalog', 'plugin_task'] },
  projectId: { type: ['integer', 'null'], minimum: 1 },
  pluginRef: { type: ['string', 'null'], maxLength: 300 },
  model: { type: ['string', 'null'], maxLength: 100 },
} as const;

export const trialRoutes: FastifyPluginAsync<TrialRoutesOptions> = async (app, { usage, trials, adoption }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));
  type P = { Params: { id: string } };

  // Usage records (items 12 and 13).
  app.get<{ Querystring: { projectId?: string; agentType?: string; model?: string; since?: string; limit?: string } }>('/api/usage/helpers', async (req) => ({
    records: usage.helperRecords({
      projectId: optionalId(req.query.projectId),
      agentType: req.query.agentType || undefined,
      model: req.query.model || undefined,
      since: req.query.since || undefined,
      limit: optionalLimit(req.query.limit),
    }),
  }));
  app.get<P>('/api/usage/helpers/:id', async (req) => {
    const id = idOf(req.params.id);
    const [record] = usage.helperRecords({ ids: [id], fullPrompt: true });
    if (!record) throw new NotFoundError('Usage record not found.');
    return { record, resultText: usage.resultText(id), leadNext: usage.leadNext(id) };
  });
  app.get<{ Querystring: { projectId?: string; since?: string } }>('/api/usage/groups', async (req) => ({
    groups: usage.helperGroups({ projectId: optionalId(req.query.projectId), since: req.query.since || undefined }),
  }));
  app.get<{ Querystring: { projectId?: string; taskId?: string; limit?: string } }>('/api/usage/tasks', async (req) => ({
    records: usage.taskRecords({ projectId: optionalId(req.query.projectId), taskId: optionalId(req.query.taskId), limit: optionalLimit(req.query.limit) }),
  }));
  app.post('/api/usage/outcomes/refresh', async () => ({ decided: usage.refreshAllOutcomes() }));

  // The advisor (items 14 to 17).
  app.get('/api/advisor', async () => trials.advisorStatus());
  app.post('/api/advisor/run', async (_req, reply) => reply.code(202).send(trials.startAdvisor('manual')));

  // Suggestions.
  app.get<{ Querystring: { status?: string } }>('/api/suggestions', async (req) => ({
    suggestions: trials.suggestions(req.query.status ? req.query.status.split(',').filter(Boolean) : undefined),
  }));
  app.get<P>('/api/suggestions/:id', async (req) => {
    const id = idOf(req.params.id);
    return { suggestion: trials.suggestion(id), trials: trials.trials({ suggestionId: id }) };
  });
  app.post<P & { Body: { reason?: string | null } }>(
    '/api/suggestions/:id/dismiss',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { reason: { type: ['string', 'null'], maxLength: 1000 } } } } },
    async (req) => ({ suggestion: trials.dismissSuggestion(idOf(req.params.id), req.body?.reason ?? null) }),
  );
  app.post<P>('/api/suggestions/:id/reopen', async (req) => ({ suggestion: trials.reopenSuggestion(idOf(req.params.id)) }));
  app.get<P & { Querystring: { limit?: string } }>('/api/suggestions/:id/cases', async (req) => ({
    candidates: trials.caseCandidates({ suggestionId: idOf(req.params.id), limit: optionalLimit(req.query.limit) }),
  }));
  app.post<P & { Body: AdoptionInput }>(
    '/api/suggestions/:id/apply/preview',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['destination'], properties: adoptionProps } } },
    async (req) => adoption.preview(idOf(req.params.id), req.body),
  );
  app.post<P & { Body: AdoptionInput & { planKey: string } }>(
    '/api/suggestions/:id/apply',
    {
      schema: {
        body: { type: 'object', additionalProperties: false, required: ['destination', 'planKey'], properties: { ...adoptionProps, planKey: { type: 'string', maxLength: 200 } } },
      },
    },
    async (req) => adoption.apply(idOf(req.params.id), req.body),
  );

  // Trials (items 20 to 30).
  app.get<{ Querystring: { suggestionId?: string; limit?: string } }>('/api/trials', async (req) => ({
    trials: trials.trials({ suggestionId: optionalId(req.query.suggestionId), limit: optionalLimit(req.query.limit) }),
  }));
  app.get<{ Querystring: { agentType?: string; model?: string; projectId?: string; limit?: string } }>('/api/trials/candidates', async (req) => ({
    candidates: trials.caseCandidates({
      agentType: req.query.agentType || undefined,
      model: req.query.model || undefined,
      projectId: optionalId(req.query.projectId),
      limit: optionalLimit(req.query.limit),
    }),
  }));
  app.post<{ Body: TrialInput }>(
    '/api/trials',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { suggestionId: { type: ['integer', 'null'], minimum: 1 }, ...trialBodyProps } } } },
    async (req, reply) => reply.code(201).send({ trial: trials.createTrial(req.body) }),
  );
  app.get<P>('/api/trials/:id', async (req) => ({ trial: trials.trial(idOf(req.params.id)) }));
  app.patch<P & { Body: Omit<TrialInput, 'suggestionId'> }>(
    '/api/trials/:id',
    { schema: { body: { type: 'object', additionalProperties: false, properties: trialBodyProps } } },
    async (req) => ({ trial: trials.updateTrial(idOf(req.params.id), req.body) }),
  );
  app.delete<P>('/api/trials/:id', async (req, reply) => {
    trials.deleteTrial(idOf(req.params.id));
    return reply.code(204).send();
  });
  app.post<P>('/api/trials/:id/estimate', async (req) => ({ estimate: trials.estimate(idOf(req.params.id)) }));
  app.post<P & { Body: { planKey: string } }>(
    '/api/trials/:id/confirm',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['planKey'], properties: { planKey: { type: 'string', maxLength: 200 } } } } },
    async (req, reply) => reply.code(202).send({ trial: trials.confirm(idOf(req.params.id), req.body.planKey) }),
  );
  app.post<P>('/api/trials/:id/stop', async (req) => ({ trial: await trials.stop(idOf(req.params.id)) }));

  // Adopted agents (items 31 and 32).
  app.get('/api/adoptions', async () => ({ adoptions: adoption.list() }));
  app.get<P>('/api/adoptions/:id', async (req) => ({ adoption: adoption.adoption(idOf(req.params.id)) }));

  // Settings.
  app.get('/api/settings/trials', async () => ({ settings: trials.settings() }));
  app.put<{ Body: Partial<TrialSettingsValue> }>(
    '/api/settings/trials',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dailySpendLimitUsd: { type: 'number' },
            maxCases: { type: 'integer' },
            minPassRate: { type: 'number' },
            maxTurns: { type: 'integer' },
            runTimeoutMinutes: { type: 'integer' },
            advisorEnabled: { type: 'boolean' },
            advisorIntervalDays: { type: 'integer' },
            adoptionMinCalls: { type: 'integer' },
          },
        },
      },
    },
    async (req) => ({ settings: trials.updateSettings(req.body ?? {}) }),
  );
};
