// Routes for the "needs you" list (spec section 6.9).
import type { FastifyPluginAsync } from 'fastify';
import type { AlertService } from './alert-service.js';

export interface AlertRoutesOptions {
  alerts: AlertService;
}

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'integer', minimum: 1 } },
} as const;

type IdRequest = { Params: { id: number }; Querystring: { force?: string } };

export const alertRoutes: FastifyPluginAsync<AlertRoutesOptions> = async (app, { alerts }) => {
  /** The "needs you" list, the Later group, and the counts. */
  app.get('/api/alerts', async () => alerts.list());

  /** "N need you, M later", and the open-findings count (0 until Phase 5). */
  app.get('/api/alerts/counts', async () => alerts.counts());

  /** The alert to open next (spec section 6.9, item 7). */
  app.get('/api/alerts/next', async () => ({ alert: alerts.next() }));

  app.get<IdRequest>('/api/alerts/:id', { schema: { params: idParams } }, async (req, reply) => {
    const alert = alerts.get(req.params.id);
    if (!alert) return reply.code(404).send({ error: 'Alert not found' });
    return { alert };
  });

  /** Dave opened the alert. A postponed alert leaves the Later group (spec section 6.9, item 11). */
  app.post<IdRequest>('/api/alerts/:id/open', { schema: { params: idParams } }, async (req, reply) => {
    const alert = alerts.open(req.params.id);
    if (!alert) return reply.code(404).send({ error: 'Alert not found' });
    return { alert, counts: alerts.counts() };
  });

  /** The Later button (spec section 6.9, items 8 to 12). */
  app.post<IdRequest>('/api/alerts/:id/later', { schema: { params: idParams } }, async (req, reply) => {
    const existing = alerts.get(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'Alert not found' });
    if (existing.status !== 'open') return reply.code(409).send({ error: 'The alert is already resolved' });
    const alert = alerts.postpone(req.params.id)!;
    return { alert, nextAlertId: alerts.next()?.id ?? null, counts: alerts.counts() };
  });

  /**
   * Resolves an alert and names the next one to open (spec section 6.9, item 7).
   * A prompt alert resolves when Dave answers the prompt. This route refuses
   * to dismiss one unless ?force=1 is given, because the agent would stay
   * blocked with no alert left to show it.
   */
  app.post<IdRequest>('/api/alerts/:id/resolve', { schema: { params: idParams } }, async (req, reply) => {
    const existing = alerts.get(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'Alert not found' });
    if (existing.status !== 'open') return reply.code(409).send({ error: 'The alert is already resolved' });
    if ((existing.kind === 'question' || existing.kind === 'permission') && !existing.meta.closingQuestion && req.query.force !== '1') {
      return reply.code(409).send({ error: 'Answer the prompt to resolve this alert, or add ?force=1 to dismiss it' });
    }
    const result = alerts.resolve(req.params.id)!;
    return { ...result, counts: alerts.counts() };
  });
};
