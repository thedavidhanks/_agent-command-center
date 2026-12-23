// Project list, search, and edits (spec sections 6.3 and 6.16).
import type { FastifyPluginAsync } from 'fastify';
import type { EventBus } from '../../shared/events.js';
import type { Account } from '../../shared/types.js';
import type { ProjectPatch, ProjectsStore } from '../projects-store.js';

export interface ProjectRoutesOptions {
  store: ProjectsStore;
  bus: EventBus;
}

const ACCOUNTS: Account[] = ['personal', 'work', 'none'];

export const projectRoutes: FastifyPluginAsync<ProjectRoutesOptions> = async (app, { store, bus }) => {
  app.get('/api/projects', async () => ({ projects: store.list() }));

  app.get<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const project = store.get(Number(req.params.id));
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    return { project };
  });

  app.get<{ Querystring: { q?: string; limit?: string } }>('/api/search', async (req) => {
    const q = (req.query.q ?? '').slice(0, 200);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    return { query: q, results: store.search(q, limit) };
  });

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/projects/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            description: { type: 'string', maxLength: 4000 },
            keywords: { type: 'array', maxItems: 60, items: { type: 'string', maxLength: 60 } },
            descriptionLocked: { type: 'boolean' },
            account: { type: 'string', enum: ACCOUNTS },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body ?? {};
      const patch: ProjectPatch = {};
      if (typeof body.description === 'string') patch.description = body.description.trim();
      if (Array.isArray(body.keywords)) {
        patch.keywords = [...new Set((body.keywords as string[]).map((k) => k.toLowerCase().trim()).filter(Boolean))];
      }
      if (typeof body.descriptionLocked === 'boolean') patch.descriptionLocked = body.descriptionLocked;
      if (typeof body.account === 'string') patch.account = body.account as Account;
      const project = store.patch(Number(req.params.id), patch);
      if (!project) return reply.code(404).send({ error: 'Project not found' });
      bus.publish('project.updated', { projectId: project.id });
      return { project };
    },
  );
};
