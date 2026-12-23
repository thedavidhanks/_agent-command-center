// The indexer's status (spec section 6.3). Since milestone M19 ACC never
// scans the workspace, so there is no route that starts a scan. The indexer
// reads only the projects that Dave added.
import type { FastifyPluginAsync } from 'fastify';
import type { Indexer } from '../indexing/indexer.js';

export interface IndexRoutesOptions {
  indexer: Indexer;
}

export const indexRoutes: FastifyPluginAsync<IndexRoutesOptions> = async (app, { indexer }) => {
  app.get('/api/index', async () => indexer.status());
};
