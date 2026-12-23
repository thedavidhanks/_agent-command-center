// The outside-session hook module's entry point (milestone M10, spec section 6.7, items 6 to 15).
//
// These environment variables tune it. docs/build/DEVELOPING.md lists them too.
//   1. ACC_HOOK_CONFIG_DIR names the claude-code-config volume as ACC's
//      container sees it. The default is CLAUDE_CONFIG_DIR, then ~/.claude.
//      Under Vitest there is no default, so no test can reach a real folder.
//   2. ACC_HOOK_CONTAINER_URL replaces http://host.docker.internal:<port> as
//      the URL that hooks in dev containers call.
//   3. ACC_HOST_CLAUDE_SETTINGS names the host's settings.json through a
//      read-only mount, when one exists. The host check then reads it.
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { PathTranslator } from '../paths.js';
import type { PromptBroker } from '../prompts/broker.js';
import { ProjectMapper, type InspectContainer, type ProjectLookup } from './project-map.js';
import { HookService, type HookServiceOptions } from './service.js';

export { HookService, SECRET_HEADER, toHookDecision, type HookDecision, type WaitResult } from './service.js';
export { ProjectMapper, deepestProject, type InspectContainer } from './project-map.js';
export { hookRoutes } from './routes.js';

export interface CreateHookOptions {
  config: Config;
  db: Db;
  broker: PromptBroker;
  projects: ProjectLookup;
  translator: PathTranslator;
  inspect: InspectContainer | null;
  env?: NodeJS.ProcessEnv;
  overrides?: Partial<Omit<HookServiceOptions, 'db' | 'broker' | 'mapper'>>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** The default claude-code-config folder. Tests get none unless they pass one. */
export function defaultHookConfigDir(env: NodeJS.ProcessEnv): string | null {
  if (env.VITEST) return null;
  if (env.ACC_HOOK_CONFIG_DIR?.trim()) return env.ACC_HOOK_CONFIG_DIR.trim();
  return env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
}

export function createHookService(o: CreateHookOptions): HookService {
  const env = o.env ?? process.env;
  return new HookService({
    db: o.db,
    broker: o.broker,
    mapper: new ProjectMapper(o.projects, o.translator, o.inspect),
    instance: o.config.instance,
    port: o.config.port,
    configDir: defaultHookConfigDir(env),
    hostUserProfile: o.config.hostUserProfile,
    hostSettingsPath: env.ACC_HOST_CLAUDE_SETTINGS?.trim() || null,
    ...(env.ACC_HOOK_CONTAINER_URL?.trim() ? { containerUrl: env.ACC_HOOK_CONTAINER_URL.trim() } : {}),
    log: o.log,
    ...o.overrides,
  });
}
