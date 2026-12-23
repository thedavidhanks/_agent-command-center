// Routes for the phone push settings (Phase 7, milestone M25, GitHub issue
// #1, item 2).
//
// The topic and the token travel only in the body of PUT /api/settings/push.
// No route returns either one. GET and the save response report only whether
// a topic and a token are configured, and at most the topic's last 3
// characters (see src/shared/push.ts). Fastify's request log records the
// method and the URL, never the body, and the error handler never passes a
// raw error to Fastify, because a JSON parse error can quote part of the body.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { PushSettingsInput } from '../../shared/push.js';
import { InvalidInputError } from '../git/errors.js';
import type { PushService } from './service.js';

export interface PushRoutesOptions {
  push: PushService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError) return reply.code(err.status).send({ error: err.message });
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  const status = (err as FastifyError).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The push settings route failed.');
  return reply.code(500).send({ error: 'The push request failed inside ACC.' });
}

export const pushRoutes: FastifyPluginAsync<PushRoutesOptions> = async (app, { push }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  app.get('/api/settings/push', async () => ({ settings: push.status() }));

  app.put<{ Body: PushSettingsInput }>(
    '/api/settings/push',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            serverUrl: { type: 'string', minLength: 1, maxLength: 300 },
            topic: { type: 'string', minLength: 1, maxLength: 128 },
            token: { type: ['string', 'null'], maxLength: 500 },
            enabled: { type: 'boolean' },
            // The range is checked in PushStore.save, so the message can explain it in a sentence.
            delayMinutes: { type: 'number' },
            noProjectNames: { type: 'boolean' },
          },
        },
      },
    },
    async (req) => ({ settings: push.save(req.body ?? {}) }),
  );

  app.delete('/api/settings/push', async () => ({ removed: push.remove() }));

  app.post('/api/settings/push/test', async () => ({ result: await push.test() }));
};
