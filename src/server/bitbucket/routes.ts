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
import type { BitbucketVolumeService } from './volume.js';

export interface BitbucketRoutesOptions {
  bitbucket: BitbucketService;
  /** The shared bitbucket-config volume (milestone M24). Optional, so older callers still build an app. */
  volume?: BitbucketVolumeService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof ConflictError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  const status = (err as FastifyError).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The Bitbucket route failed.');
  return reply.code(500).send({ error: 'The Bitbucket request failed inside ACC.' });
}

export const bitbucketRoutes: FastifyPluginAsync<BitbucketRoutesOptions> = async (app, { bitbucket, volume }) => {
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

  if (!volume) return;

  // The shared bitbucket-config volume that the "Bitbucket login" add-on mounts (milestone M24, spec section 6.10, item 6).
  app.get<{ Querystring: { refresh?: string } }>('/api/settings/bitbucket/volume', async (req) => ({
    report: await volume.report(req.query.refresh === '1'),
  }));
  app.post('/api/settings/bitbucket/volume/check', async () => ({ report: await volume.report(true) }));
  app.post('/api/settings/bitbucket/volume/image', async (_req, reply) => reply.code(202).send({ image: await volume.buildImage() }));
  app.post('/api/settings/bitbucket/volume/preview', async () => ({ preview: await volume.preview() }));
  app.post<{ Body: { planKey: string } }>(
    '/api/settings/bitbucket/volume/fill',
    {
      schema: {
        body: { type: 'object', additionalProperties: false, required: ['planKey'], properties: { planKey: { type: 'string', minLength: 1, maxLength: 64 } } },
      },
    },
    async (req, reply) => {
      const { preview, result } = await volume.fill(req.body.planKey);
      if (!result.ok) return reply.code(502).send({ error: result.message, result, preview });
      return { result, preview };
    },
  );
};
