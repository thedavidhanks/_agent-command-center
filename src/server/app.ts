// Builds the Fastify app. main.ts starts it, and tests drive it with inject().
//
// Each feature registers its routes as a plugin in src/server/routes, so later
// modules add routes without editing the others.
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../shared/events.js';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { Indexer } from './indexing/indexer.js';
import type { ProjectsStore } from './projects-store.js';
import { localOnlyHook } from './security.js';
import { projectRoutes } from './routes/projects.js';
import { indexRoutes } from './routes/index-routes.js';
import { wsRoutes } from './routes/ws.js';
import type { Settings } from './settings.js';
import type { PromptBroker } from './prompts/broker.js';
import { promptRoutes } from './prompts/routes.js';
import type { SessionManager } from './sessions/manager.js';
import { sessionRoutes } from './sessions/routes.js';

export interface AppDeps {
  config: Config;
  db: Db;
  bus: EventBus;
  store: ProjectsStore;
  settings: Settings;
  indexer: Indexer;
  broker: PromptBroker;
  sessions: SessionManager;
  logger?: boolean;
}

export const VERSION = '0.1.0';

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false });

  app.addHook('onRequest', localOnlyHook);

  await app.register(fastifyWebsocket);

  app.get('/api/health', async () => ({ ok: true, instance: deps.config.instance, version: VERSION }));

  await app.register(projectRoutes, { store: deps.store, bus: deps.bus });
  await app.register(indexRoutes, { indexer: deps.indexer });
  await app.register(sessionRoutes, { sessions: deps.sessions });
  await app.register(promptRoutes, { broker: deps.broker });
  await app.register(wsRoutes, { bus: deps.bus, instance: deps.config.instance, version: VERSION });

  const webDist = deps.config.webDistDir;
  if (existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && req.url !== '/ws') {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  return app;
}
