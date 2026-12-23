// Routes for the Bitbucket settings (milestone M19, spec sections 6.10 and
// 6.16, item 7).
//
// The token travels only in the body of PUT /api/settings/bitbucket. No route
// returns it. Fastify's request log records the method and the URL, never the
// body, and the error handler never passes a raw error to Fastify, because a
// JSON parse error can quote part of the body.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { BitbucketSettingsInput } from '../../shared/bitbucket.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import type { BitbucketService } from './service.js';

export interface BitbucketRoutesOptions {
  bitbucket: BitbucketService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof ConflictError) return reply.code(err.status).send({ error: err.message });
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  const status = (err as FastifyError).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The Bitbucket route failed.');
  return reply.code(500).send({ error: 'The Bitbucket request failed inside ACC.' });
}

export const bitbucketRoutes: FastifyPluginAsync<BitbucketRoutesOptions> = async (app, { bitbucket }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  app.get('/api/settings/bitbucket', async () => ({ settings: bitbucket.status() }));

  app.put<{ Body: BitbucketSettingsInput }>(
    '/api/settings/bitbucket',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 1000 },
            email: { type: 'string', maxLength: 254 },
            workspace: { type: 'string', maxLength: 62 },
            projectKey: { type: ['string', 'null'], maxLength: 64 },
          },
        },
      },
    },
    async (req) => ({ settings: bitbucket.save(req.body ?? {}) }),
  );

  app.delete('/api/settings/bitbucket', async () => ({ removed: bitbucket.remove() }));

  app.post('/api/settings/bitbucket/test', async () => ({ result: await bitbucket.test() }));
};
