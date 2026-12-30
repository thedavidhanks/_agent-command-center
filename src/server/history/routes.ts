// Routes for host conversations and the VS Code handoff (spec sections 6.15
// and 6.16, item 2).
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { SessionError } from '../sessions/manager.js';
import { RuntimeStorageError } from './runtime-storage.js';
import { HistoryError, type HistoryService } from './service.js';

export interface HistoryRoutesOptions {
  history: HistoryService;
}

const idParam = { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]+$' } }, required: ['id'] } as const;

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof HistoryError) return reply.code(err.statusCode).send({ error: err.message, ...err.body });
  if (err instanceof SessionError) return reply.code(err.statusCode).send({ error: err.message });
  if (err instanceof RuntimeStorageError) return reply.code(502).send({ error: err.message });
  throw err;
}

export const historyRoutes: FastifyPluginAsync<HistoryRoutesOptions> = async (app, { history }) => {
  app.get<{ Params: { id: string }; Querystring: { includeSdk?: string } }>(
    '/api/projects/:id/history',
    { schema: { params: idParam } },
    async (req, reply) => {
      try {
        return await history.list(Number(req.params.id), { includeSdk: req.query.includeSdk === '1' });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // Home's outside conversations (spec section 6.16, item 1.7).
  app.get<{ Querystring: { days?: string } }>(
    '/api/outside-conversations',
    { schema: { querystring: { type: 'object', properties: { days: { type: 'string', pattern: '^[0-9]{1,3}$' } } } } },
    async (req, reply) => {
      try {
        const days = req.query.days === undefined ? undefined : Math.min(365, Math.max(1, Number(req.query.days)));
        return await history.recent(days);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string; source: 'host' | 'container'; sessionId: string } }>(
    '/api/projects/:id/history/:source/:sessionId/messages',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'source', 'sessionId'],
          properties: {
            id: { type: 'string', pattern: '^[0-9]+$' },
            source: { type: 'string', enum: ['host', 'container'] },
            sessionId: { type: 'string', minLength: 8, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        return await history.transcript(Number(req.params.id), req.params.source, req.params.sessionId);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { source: 'host' | 'container'; sessionId: string; confirmLive?: boolean; message?: string } }>(
    '/api/projects/:id/history/continue',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['source', 'sessionId'],
          properties: {
            source: { type: 'string', enum: ['host', 'container'] },
            sessionId: { type: 'string', minLength: 8, maxLength: 128 },
            confirmLive: { type: 'boolean' },
            message: { type: 'string', maxLength: 200_000 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        const r = await history.continue(Number(req.params.id), req.body);
        return reply.code(r.alreadyContinued ? 200 : 201).send(r);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { whenBusy?: 'wait' | 'stop'; waitSeconds?: number } | undefined }>(
    '/api/conversations/:id/vscode',
    {
      schema: {
        params: idParam,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            whenBusy: { type: 'string', enum: ['wait', 'stop'] },
            waitSeconds: { type: 'integer', minimum: 0, maximum: 1800 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        return await history.handOff(Number(req.params.id), req.body ?? {});
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/conversations/:id/vscode', { schema: { params: idParam } }, async (req, reply) => {
    try {
      const info = history.handoffInfo(Number(req.params.id));
      if (!info) return reply.code(404).send({ error: 'The conversation is not in VS Code.' });
      return info;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { confirmLive?: boolean; message?: string } | undefined }>(
    '/api/conversations/:id/bring-back',
    {
      schema: {
        params: idParam,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            confirmLive: { type: 'boolean' },
            message: { type: 'string', maxLength: 200_000 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        return await history.bringBack(Number(req.params.id), req.body ?? {});
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
};
