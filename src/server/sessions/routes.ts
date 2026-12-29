// Conversation routes (spec sections 6.6 and 6.16). Events for new messages,
// state changes, and usage reach the browser through /ws.
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { PERMISSION_MODES, type ConversationState, type PermissionMode } from '../../shared/sessions.js';
import { SessionError, type SessionManager } from './manager.js';

export interface SessionRoutesOptions {
  sessions: SessionManager;
}

const STATES: ConversationState[] = ['running', 'waiting', 'idle', 'needs_signin', 'error', 'interrupted', 'in_vscode'];

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof SessionError) return reply.code(err.statusCode).send({ error: err.message });
  throw err;
}

const idParam = { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]+$' } }, required: ['id'] } as const;

export const sessionRoutes: FastifyPluginAsync<SessionRoutesOptions> = async (app, { sessions }) => {
  app.get<{ Querystring: { projectId?: string; taskId?: string; state?: string; limit?: string } }>('/api/conversations', async (req, reply) => {
    const q = req.query;
    if (q.state && !STATES.includes(q.state as ConversationState)) return reply.code(400).send({ error: 'Unknown state' });
    return {
      conversations: sessions.list({
        ...(q.projectId ? { projectId: Number(q.projectId) } : {}),
        // taskId=none lists the conversations without a task (spec section 6.16, item 2).
        ...(q.taskId === 'none' ? { noTask: true } : q.taskId ? { taskId: Number(q.taskId) } : {}),
        ...(q.state ? { state: q.state as ConversationState } : {}),
        limit: Math.min(Math.max(Number(q.limit) || 200, 1), 1000),
      }),
    };
  });

  app.post<{ Params: { id: string }; Body: { taskId?: number; title?: string; model?: string; permissionMode?: PermissionMode; message?: string } }>(
    '/api/projects/:id/conversations',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            taskId: { type: 'integer' },
            title: { type: 'string', maxLength: 200 },
            model: { type: 'string', maxLength: 100 },
            permissionMode: { type: 'string', enum: PERMISSION_MODES },
            message: { type: 'string', maxLength: 200_000 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        const body = req.body ?? {};
        const conversation = sessions.create({
          projectId: Number(req.params.id),
          taskId: body.taskId ?? null,
          title: body.title ?? null,
          model: body.model ?? null,
          permissionMode: body.permissionMode,
        });
        const message = body.message?.trim() ? sessions.send(conversation.id, body.message) : null;
        return reply.code(201).send({ conversation: sessions.get(conversation.id), message });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // The permission modes that a new conversation can start in (spec section 6.7, item 16).
  app.get<{ Params: { id: string }; Querystring: { taskId?: string } }>(
    '/api/projects/:id/permission-modes',
    { schema: { params: idParam, querystring: { type: 'object', properties: { taskId: { type: 'string', pattern: '^[0-9]+$' } } } } },
    async (req, reply) => {
      try {
        return { permissionModes: sessions.modesFor(Number(req.params.id), req.query.taskId ? Number(req.query.taskId) : null) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // The modes, models, and slash commands of a project's conversations (spec sections 6.6, item 10, and 6.20, item 11a).
  app.get<{ Params: { id: string }; Querystring: { taskId?: string } }>(
    '/api/projects/:id/session-options',
    { schema: { params: idParam, querystring: { type: 'object', properties: { taskId: { type: 'string', pattern: '^[0-9]+$' } } } } },
    async (req, reply) => {
      try {
        return sessions.optionsFor(Number(req.params.id), req.query.taskId ? Number(req.query.taskId) : null);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // The conversation list on Home (spec section 6.16, item 1). `finishedIn` lists one project's finished conversations instead, and `id` lists one conversation.
  app.get<{ Querystring: { finishedIn?: string; id?: string } }>(
    '/api/conversation-summaries',
    { schema: { querystring: { type: 'object', properties: { finishedIn: { type: 'string', pattern: '^[0-9]+$' }, id: { type: 'string', pattern: '^[0-9]+$' } } } } },
    async (req) =>
      sessions.summaries({
        ...(req.query.finishedIn ? { finishedIn: Number(req.query.finishedIn) } : {}),
        ...(req.query.id ? { id: Number(req.query.id) } : {}),
      }),
  );

  app.get<{ Params: { id: string } }>('/api/conversations/:id', { schema: { params: idParam } }, async (req, reply) => {
    const conversation = sessions.get(Number(req.params.id));
    if (!conversation) return reply.code(404).send({ error: 'Conversation not found' });
    return { conversation, helpers: sessions.store.listHelperUsage(conversation.id) };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>(
    '/api/conversations/:id/messages',
    { schema: { params: idParam } },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!sessions.get(id)) return reply.code(404).send({ error: 'Conversation not found' });
      const after = Math.max(Number(req.query.after) || 0, 0);
      const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
      return { messages: sessions.messages(id, after, limit) };
    },
  );

  app.post<{ Params: { id: string }; Body: { text: string } }>(
    '/api/conversations/:id/messages',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: { text: { type: 'string', minLength: 1, maxLength: 200_000 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const message = sessions.send(Number(req.params.id), req.body.text);
        return reply.code(202).send({ message });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // Changes the permission mode, also while the agent works (spec section 6.7, item 16).
  app.put<{ Params: { id: string }; Body: { permissionMode: PermissionMode } }>(
    '/api/conversations/:id/permission-mode',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['permissionMode'],
          properties: { permissionMode: { type: 'string', enum: PERMISSION_MODES } },
        },
      },
    },
    async (req, reply) => {
      try {
        const id = Number(req.params.id);
        const notice = await sessions.setPermissionMode(id, req.body.permissionMode);
        return { conversation: sessions.get(id), notice };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // Changes the model, also while the agent works (spec section 6.20, item 11a).
  app.put<{ Params: { id: string }; Body: { model: string } }>(
    '/api/conversations/:id/model',
    {
      schema: {
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['model'],
          properties: { model: { type: 'string', minLength: 1, maxLength: 110 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const id = Number(req.params.id);
        const notice = await sessions.setModel(id, req.body.model);
        return { conversation: sessions.get(id), notice };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/conversations/:id/stop', { schema: { params: idParam } }, async (req, reply) => {
    try {
      await sessions.stop(Number(req.params.id));
      return { conversation: sessions.get(Number(req.params.id)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { text?: string } | undefined }>(
    '/api/conversations/:id/resume',
    {
      schema: {
        params: idParam,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: { text: { type: 'string', maxLength: 200_000 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const message = sessions.resume(Number(req.params.id), req.body?.text ?? null);
        return reply.code(202).send({ message });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/conversations/:id/close', { schema: { params: idParam } }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!sessions.get(id)) return reply.code(404).send({ error: 'Conversation not found' });
    await sessions.close(id);
    return { conversation: sessions.get(id) };
  });
};
