// The read-only route for a runtime's effective Claude setup (spec section
// 6.12, item 4, and milestone M17). It never starts a runtime.
import type { FastifyPluginAsync } from 'fastify';
import { NotFoundError } from '../git/errors.js';
import type { EffectiveSetupService } from './effective.js';

export interface EffectiveSetupRoutesOptions {
  effectiveSetup: EffectiveSetupService;
}

export const effectiveSetupRoutes: FastifyPluginAsync<EffectiveSetupRoutesOptions> = async (app, { effectiveSetup }) => {
  // Answers 200 with `running: false` and a message when no runtime runs.
  app.get<{ Params: { id: string } }>('/api/projects/:id/settings/effective', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return reply.code(404).send({ error: 'Not found.' });
    try {
      return { result: await effectiveSetup.read(id) };
    } catch (err) {
      if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message });
      return reply.code(500).send({ error: (err as Error).message });
    }
  });
};
