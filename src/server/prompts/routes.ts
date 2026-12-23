// Prompt routes (spec section 6.7). New prompts reach the browser as
// `prompt.created` events through /ws.
import type { FastifyPluginAsync } from 'fastify';
import type { PromptAnswer, PromptStatus } from '../../shared/sessions.js';
import { BrokerError, type PromptBroker } from './broker.js';

export interface PromptRoutesOptions {
  broker: PromptBroker;
}

const STATUSES: Array<PromptStatus | 'all'> = ['all', 'open', 'allowed', 'denied', 'answered', 'answer_in_vscode', 'closed_elsewhere', 'cancelled'];
const idParam = { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]+$' } }, required: ['id'] } as const;

export const promptRoutes: FastifyPluginAsync<PromptRoutesOptions> = async (app, { broker }) => {
  app.get<{ Querystring: { status?: string; conversationId?: string; projectId?: string } }>('/api/prompts', async (req, reply) => {
    const status = (req.query.status ?? 'open') as PromptStatus | 'all';
    if (!STATUSES.includes(status)) return reply.code(400).send({ error: 'Unknown status' });
    return {
      prompts: broker.list({
        status,
        ...(req.query.conversationId ? { conversationId: Number(req.query.conversationId) } : {}),
        ...(req.query.projectId ? { projectId: Number(req.query.projectId) } : {}),
      }),
    };
  });

  app.get<{ Params: { id: string } }>('/api/prompts/:id', { schema: { params: idParam } }, async (req, reply) => {
    const prompt = broker.get(Number(req.params.id));
    if (!prompt) return reply.code(404).send({ error: 'Prompt not found' });
    return { prompt };
  });

  app.post<{ Params: { id: string }; Body: PromptAnswer }>(
    '/api/prompts/:id/answer',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['decision'],
          properties: {
            decision: { type: 'string', enum: ['allow_once', 'allow_always', 'deny', 'answer'] },
            rule: { type: 'string', maxLength: 2000 },
            message: { type: 'string', maxLength: 20_000 },
            answers: {
              type: 'object',
              additionalProperties: {
                anyOf: [{ type: 'string', maxLength: 20_000 }, { type: 'array', items: { type: 'string', maxLength: 2000 } }],
              },
            },
            notes: { type: 'object', additionalProperties: { type: 'string', maxLength: 20_000 } },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        return { prompt: broker.answer(Number(req.params.id), req.body) };
      } catch (err) {
        if (err instanceof BrokerError) return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/permission-rules', { schema: { params: idParam } }, async (req) => {
    return broker.permissionRules(Number(req.params.id));
  });
};
