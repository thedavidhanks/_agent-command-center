// Routes of the outside-session hook (spec section 6.7, items 6 to 15).
//
// Hook routes live under /api/hook/v1/. Each one requires the shared secret
// in the x-acc-hook-secret header (spec section 10, item 6). The server's
// Host guard lets these routes, and only these, address host.docker.internal
// when the secret is valid (security.ts).
//
// The settings page uses the other routes. They follow the normal local-only
// rules. Dave answers outside prompts through POST /api/prompts/:id/answer,
// the same route as for ACC prompts.
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { HOOK_API_PREFIX } from '../security.js';
import { HOOK_CONFIG_FILE, HOOK_FILE, InstallError } from './install.js';
import { RELEASE_REASONS, SECRET_HEADER, type HookService, type OpenRequest, type PingRequest, type ReleaseReason } from './service.js';

export interface HookRoutesOptions {
  hook: HookService;
}

const idParam = { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]{1,12}$' } }, required: ['id'] } as const;
const location = { type: 'string', enum: ['container', 'host'] } as const;
const shortText = (max: number) => ({ type: ['string', 'null'], maxLength: max }) as const;

export const hookRoutes: FastifyPluginAsync<HookRoutesOptions> = async (app, { hook }) => {
  const requireSecret = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!hook.verify(req.headers[SECRET_HEADER])) {
      await reply.code(401).send({ error: 'The hook secret is missing or wrong' });
    }
  };
  const base = HOOK_API_PREFIX.replace(/\/$/, '');

  app.post<{ Body: OpenRequest }>(
    `${base}/prompts`,
    {
      onRequest: requireSecret,
      bodyLimit: 32 * 1024 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['location', 'sessionId', 'toolName', 'toolInput'],
          properties: {
            hookVersion: { type: 'integer' },
            location,
            hostname: shortText(255),
            sessionId: { type: 'string', minLength: 1, maxLength: 200 },
            cwd: shortText(4096),
            transcriptPath: shortText(4096),
            toolName: { type: 'string', minLength: 1, maxLength: 200 },
            toolInput: { type: 'object' },
            permissionSuggestions: { type: 'array' },
            permissionMode: shortText(100),
            agentId: shortText(200),
            agentType: shortText(200),
          },
        },
      },
    },
    async (req, reply) => {
      const opened = await hook.open(req.body);
      return reply.code(201).send(opened);
    },
  );

  app.post<{ Params: { id: string } }>(`${base}/prompts/:id/wait`, { onRequest: requireSecret, schema: { params: idParam } }, async (req, reply) => {
    const ac = new AbortController();
    // The hook went away, for example because Claude Code stopped it.
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) ac.abort();
    });
    const result = await hook.wait(Number(req.params.id), ac.signal);
    if (!result) return reply.code(404).send({ error: 'Prompt not found' });
    return result;
  });

  app.post<{ Params: { id: string }; Body: { reason: ReleaseReason } }>(
    `${base}/prompts/:id/release`,
    {
      onRequest: requireSecret,
      schema: {
        params: idParam,
        body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', enum: RELEASE_REASONS } } },
      },
    },
    async (req, reply) => {
      if (!hook.release(Number(req.params.id), req.body.reason)) return reply.code(404).send({ error: 'Prompt not found' });
      return { ok: true };
    },
  );

  app.post<{ Body: PingRequest }>(
    `${base}/ping`,
    {
      onRequest: requireSecret,
      schema: {
        body: {
          type: 'object',
          required: ['location'],
          properties: { hookVersion: { type: 'integer' }, location, hostname: shortText(255), platform: shortText(50), node: shortText(50) },
        },
      },
    },
    async (req) => hook.ping(req.body),
  );

  // -------------------------------------------------------------------------
  // Settings page

  const installError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof InstallError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const installBody = {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['install', 'uninstall'] },
      url: { type: 'string', maxLength: 300 },
      token: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    },
  } as const;

  app.get('/api/hook/status', async () => hook.status());

  app.post<{ Body: { action: 'install' | 'uninstall'; url?: string } }>(
    '/api/hook/install/container/preview',
    { schema: { body: installBody } },
    async (req, reply) => {
      try {
        return hook.previewContainer(req.body.action, req.body.url);
      } catch (err) {
        return installError(reply, err);
      }
    },
  );

  app.post<{ Body: { action: 'install' | 'uninstall'; url?: string; token?: string } }>(
    '/api/hook/install/container/apply',
    { schema: { body: { ...installBody, required: ['action', 'token'] } } },
    async (req, reply) => {
      try {
        return hook.applyContainer(req.body.action, req.body.token!, req.body.url);
      } catch (err) {
        return installError(reply, err);
      }
    },
  );

  app.get('/api/hook/install/host', async () => hook.hostInstructions());

  // Downloads for the host install. Dave saves both files into ~/.claude/acc-hook.
  app.get<{ Params: { name: string } }>('/api/hook/install/host/files/:name', async (req, reply) => {
    const steps = hook.hostInstructions();
    if (req.params.name === HOOK_FILE) {
      return reply.type('application/javascript').header('content-disposition', `attachment; filename="${HOOK_FILE}"`).send(steps.hookSource);
    }
    if (req.params.name === HOOK_CONFIG_FILE) {
      return reply.type('application/json').header('content-disposition', `attachment; filename="${HOOK_CONFIG_FILE}"`).send(steps.configText);
    }
    return reply.code(404).send({ error: 'Unknown file' });
  });

  app.post('/api/hook/install/host/check', async () => hook.hostCheck());
};
