// The About section on the settings page (spec section 6.16, item 7). It
// reports the app version, the commit that the running build came from, how
// many projects Dave has added, and how many of their containers run now.
import type { FastifyPluginAsync } from 'fastify';
import type { ProjectsStore } from '../projects-store.js';
import type { RuntimeManager } from '../runtime/manager.js';
import type { BuildInfo } from '../build-info.js';
import type { AboutInfo } from '../../shared/types.js';

export interface AboutRoutesOptions {
  store: ProjectsStore;
  runtime: RuntimeManager;
  build: BuildInfo;
  instance: string;
}

export const aboutRoutes: FastifyPluginAsync<AboutRoutesOptions> = async (app, { store, runtime, build, instance }) => {
  app.get('/api/about', async (): Promise<AboutInfo> => {
    const projects = store.list();
    // status() refreshes each stored state from Docker, as the project page does.
    const states = await Promise.all(projects.map((p) => runtime.status(p.id).then((s) => s.state, () => 'unknown' as const)));
    return {
      instance,
      version: build.version,
      commit: build.commit,
      commitDate: build.commitDate,
      builtAt: build.builtAt,
      projects: { connected: projects.length, running: states.filter((s) => s === 'running').length },
    };
  });
};
