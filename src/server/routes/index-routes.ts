// On-demand indexing (spec section 6.2, item 6).
import type { FastifyPluginAsync } from 'fastify';
import type { Indexer } from '../indexing/indexer.js';

export interface IndexRoutesOptions {
  indexer: Indexer;
}

export const indexRoutes: FastifyPluginAsync<IndexRoutesOptions> = async (app, { indexer }) => {
  app.get('/api/index', async () => indexer.status());

  // Starts a run and returns at once. Progress arrives over /ws.
  app.post<{ Querystring: { force?: string } }>('/api/index', async (req, reply) => {
    const alreadyRunning = indexer.status().running;
    indexer.run('request', { force: req.query.force === '1' || req.query.force === 'true' }).catch(() => {
      // The indexer records the error in its status and on the event bus.
    });
    return reply.code(202).send({ started: !alreadyRunning, status: indexer.status() });
  });
};
