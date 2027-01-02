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
import type { AlertService } from './alerts/alert-service.js';
import type { Clock } from './alerts/clock.js';
import { alertRoutes } from './alerts/routes.js';
import type { AuthModule } from './auth/index.js';
import { signinRoutes } from './auth/routes.js';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { Indexer } from './indexing/indexer.js';
import type { ProjectsStore } from './projects-store.js';
import { createLocalOnlyHook } from './security.js';
import { hookRoutes, type HookService } from './hook/index.js';
import { SECRET_HEADER } from './hook/service.js';
import { projectRoutes } from './routes/projects.js';
import { indexRoutes } from './routes/index-routes.js';
import { wsRoutes } from './routes/ws.js';
import { runtimeRoutes, type RuntimeManager } from './runtime/index.js';
import { taskRoutes } from './routes/tasks.js';
import type { TaskService } from './tasks/service.js';
import type { Settings } from './settings.js';
import { asanaRoutes } from './asana/routes.js';
import type { AsanaService } from './asana/service.js';
import { catalogRoutes } from './catalog/routes.js';
import type { CatalogService } from './catalog/service.js';
import { creationRoutes } from './creation/routes.js';
import type { CreationService } from './creation/service.js';
import { nasProjectRoutes } from './nas-projects/routes.js';
import type { NasProjectsService } from './nas-projects/service.js';
import { projectSettingsRoutes } from './project-settings/routes.js';
import type { ProjectSettingsService } from './project-settings/service.js';
import type { PromptBroker } from './prompts/broker.js';
import { promptRoutes } from './prompts/routes.js';
import type { SessionManager } from './sessions/manager.js';
import { sessionRoutes } from './sessions/routes.js';
import type { HistoryService } from './history/service.js';
import { historyRoutes } from './history/routes.js';
import { reviewRoutes } from './review/routes.js';
import type { ReviewService } from './review/service.js';
import { trialRoutes } from './trials/routes.js';
import type { TrialsModule } from './trials/index.js';
import { modelRoutes } from './accounts/model-routes.js';
import { accountRoutes } from './accounts/routes.js';
import type { AccountsService } from './accounts/service.js';
import { effectiveSetupRoutes } from './project-settings/effective-routes.js';
import type { EffectiveSetupService } from './project-settings/effective.js';
import { modelChoicesRoutes } from './routes/model-choices.js';
import { addProjectRoutes } from './add-project/routes.js';
import type { AddProjectService } from './add-project/service.js';
import { terminalRoutes, type TerminalService } from './terminal/index.js';
import { pushRoutes } from './push/routes.js';
import type { PushService } from './push/service.js';
import { createReadinessHook, setupRoutes, type SetupService } from './setup/index.js';
import { aboutRoutes } from './routes/about.js';
import { loadBuildInfo } from './build-info.js';

export interface AppDeps {
  config: Config;
  db: Db;
  bus: EventBus;
  store: ProjectsStore;
  settings: Settings;
  indexer: Indexer;
  broker: PromptBroker;
  sessions: SessionManager;
  runtime: RuntimeManager;
  tasks: TaskService;
  alerts: AlertService;
  auth: AuthModule;
  /** The outside-session hook (milestone M10). */
  hook?: HookService;
  /** Milestone M11. Optional, so tests that build the app by hand keep working. */
  history?: HistoryService;
  clock?: Clock;
  /** Milestone M9. Optional, so older callers still build an app. */
  catalog?: CatalogService;
  asana?: AsanaService;
  creation?: CreationService;
  nasProjects?: NasProjectsService;
  projectSettings?: ProjectSettingsService;
  /** Milestone M12. Optional, so older callers still build an app. */
  review?: ReviewService;
  /** Milestone M14. Optional, so older callers still build an app. */
  trials?: TrialsModule;
  /** The accounts (Phase 8 spec section 5). Optional, so older callers still build an app. */
  accounts?: AccountsService;
  /** Milestone M17. Optional, so older callers still build an app. */
  effectiveSetup?: EffectiveSetupService;
  /** Milestone M19. Optional, so older callers still build an app. */
  addProject?: AddProjectService;
  /** Milestone M21. Optional, so older callers still build an app. */
  terminals?: TerminalService;
  /** Milestone M25. Optional, so older callers still build an app. */
  push?: PushService;
  /** Phase 8. Required, so no app can start without the readiness guard. */
  setup: SetupService;
  logger?: boolean;
}

const BUILD = loadBuildInfo();
/** The version in package.json. */
export const VERSION = BUILD.version;

/** How long a closing server waits for open requests. Docker kills the container after 10 seconds. */
const CLOSE_GRACE_MS = 2000;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false });

  // A browser opens spare connections that never send a request. Node does not
  // count them as idle, so without this timer one of them blocks close() for good.
  app.addHook('preClose', async () => {
    const timer = setTimeout(() => app.server.closeAllConnections(), CLOSE_GRACE_MS);
    timer.unref();
    app.server.once('close', () => clearTimeout(timer));
  });

  // The WebSocket plugin registers first, so its onRequest hook marks an
  // upgrade before the local-only check runs. When that check refuses an
  // upgrade, the plugin then destroys the raw socket instead of leaving it
  // open (milestone M21).
  await app.register(fastifyWebsocket);

  // A hook in a dev container addresses host.docker.internal. Only hook
  // routes with a valid secret may do that (spec 6.7, item 15, and 10, item 6).
  const hook = deps.hook;
  app.addHook('onRequest', createLocalOnlyHook(hook ? { hookSecretValid: (req) => hook.verify(req.headers[SECRET_HEADER]) } : {}));

  // No route adds a project while a readiness check fails (Phase 8 spec section 4.1, item 3).
  app.addHook('onRequest', createReadinessHook(deps.setup));
  // Any change or check of an account can change the version-control result (Phase 8 spec section 3, item 1).
  app.addHook('onResponse', async (req) => {
    if (req.method !== 'GET' && req.routeOptions.url?.startsWith('/api/accounts')) deps.setup.accountsChanged();
  });

  app.get('/api/health', async () => ({ ok: true, instance: deps.config.instance, version: VERSION }));

  await app.register(projectRoutes, { store: deps.store, bus: deps.bus });
  await app.register(indexRoutes, { indexer: deps.indexer });
  await app.register(sessionRoutes, { sessions: deps.sessions });
  await app.register(promptRoutes, { broker: deps.broker });
  if (deps.history) await app.register(historyRoutes, { history: deps.history });
  await app.register(runtimeRoutes, { runtime: deps.runtime });
  await app.register(taskRoutes, { tasks: deps.tasks });
  await app.register(alertRoutes, { alerts: deps.alerts });
  await app.register(signinRoutes, { auth: deps.auth, clock: deps.clock });
  if (deps.catalog) await app.register(catalogRoutes, { catalog: deps.catalog });
  if (deps.asana) await app.register(asanaRoutes, { asana: deps.asana });
  if (deps.creation) await app.register(creationRoutes, { creation: deps.creation });
  if (deps.nasProjects) await app.register(nasProjectRoutes, { nasProjects: deps.nasProjects });
  if (deps.projectSettings) await app.register(projectSettingsRoutes, { projectSettings: deps.projectSettings });
  if (hook) await app.register(hookRoutes, { hook });
  if (deps.review) await app.register(reviewRoutes, { review: deps.review });
  if (deps.trials) await app.register(trialRoutes, { usage: deps.trials.usage, trials: deps.trials.trials, adoption: deps.trials.adoption });
  await app.register(modelRoutes, { settings: deps.settings });
  if (deps.accounts) await app.register(accountRoutes, { accounts: deps.accounts });
  if (deps.effectiveSetup) await app.register(effectiveSetupRoutes, { effectiveSetup: deps.effectiveSetup });
  await app.register(modelChoicesRoutes, { settings: deps.settings });
  if (deps.addProject) await app.register(addProjectRoutes, { add: deps.addProject });
  await app.register(setupRoutes, { setup: deps.setup });
  if (deps.push) await app.register(pushRoutes, { push: deps.push });
  if (deps.terminals) {
    const terminals = deps.terminals;
    await app.register(terminalRoutes, { terminals });
    app.addHook('onClose', async () => terminals.closeAll());
  }
  await app.register(wsRoutes, { bus: deps.bus, instance: deps.config.instance, version: VERSION });
  await app.register(aboutRoutes, { store: deps.store, runtime: deps.runtime, build: BUILD, instance: deps.config.instance });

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
