// The model choices for a task's model pin (spec section 6.20, items 10 and
// 11, and milestone M17). The IDs come from the settings table. A pin may
// hold an alias, which the session manager maps to these IDs when a
// conversation starts.
import type { FastifyPluginAsync } from 'fastify';
import type { Settings } from '../settings.js';

export interface ModelChoicesRoutesOptions {
  settings: Settings;
}

export const modelChoicesRoutes: FastifyPluginAsync<ModelChoicesRoutesOptions> = async (app, { settings }) => {
  app.get('/api/model-choices', async () => ({
    choices: [
      { alias: 'opus', label: 'Opus', model: settings.get('models.opus') },
      { alias: 'sonnet', label: 'Sonnet', model: settings.get('models.sonnet') },
      { alias: 'haiku', label: 'Haiku', model: settings.get('models.haiku') },
    ],
  }));
};
