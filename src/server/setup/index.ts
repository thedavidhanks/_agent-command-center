// Builds the setup module (Phase 8 spec sections 3 and 4). context.ts calls it
// once.
import type { ReadinessCheckId } from '../../shared/setup.js';
import type { EventBus } from '../../shared/events.js';
import type { Config } from '../config.js';
import type { PathTranslator } from '../paths.js';
import { ExecFileRunner, disabledDockerRunner, type CommandRunner } from '../runtime/command.js';
import { firstLine, type Docker } from '../runtime/docker.js';
import type { Settings } from '../settings.js';
import { checkBinaries, checkDocker, checkWorkspace, vertexProbe, type ModelProbe } from './checks.js';
import { HostPathFinder } from './host-path.js';
import { SetupService, type CheckFn } from './service.js';
import { type RunnerImage, type SetupAccounts } from './types.js';

export interface SetupOptions {
  /** The accounts module. Without it, ACC sees no accounts. */
  accounts?: SetupAccounts;
  /** Runs gcloud in ACC's own container. Under Vitest the default refuses every command. */
  runner?: CommandRunner;
  /** Makes the small model call. Under Vitest the default refuses every call unless ACC_LIVE=1 is set. */
  probe?: ModelProbe;
  /**
   * Replaces whole checks, such as Docker and the host path in the browser
   * tests. Replace `runner` and `probe` instead of `provider`, because that
   * check also decides whether Dave saved real values.
   */
  checks?: Partial<Record<ReadinessCheckId, CheckFn>>;
  /** Replaces the lookup and the build of the acc-runner image. A build that stays pending shows the building state. */
  runnerImage?: RunnerImage;
  /** Replaces the clock, for tests. */
  now?: () => Date;
  /** Names or IDs that may be ACC's own container, for tests. */
  selfRefs?: () => string[];
  /** The wait before the host path proof tries again, for tests. */
  retryMs?: number;
}

export interface CreateSetupInput {
  config: Config;
  settings: Settings;
  bus: EventBus;
  translator: PathTranslator;
  docker: Docker;
  /** The acc-runner image, for the host path proof when ACC's own image can't be found. */
  runnerImage: () => string;
  buildRunner: () => Promise<void>;
  extraLabels?: Record<string, string>;
  onHostPath?: () => void;
  /** The accounts service. `SetupOptions.accounts` replaces it in tests. */
  accounts: SetupAccounts;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** @param options "ready" makes every check pass. It is the default under Vitest, so other tests can add projects. */
export function createSetup(i: CreateSetupInput, options: SetupOptions | 'ready' | undefined): SetupService {
  const underTest = Boolean(process.env.VITEST);
  const choice = options ?? (underTest ? 'ready' : {});
  const o: SetupOptions = choice === 'ready' ? {} : choice;
  const refusingProbe: ModelProbe = async () => {
    throw new Error('Tests must inject a model probe. ACC never calls Claude from a test without ACC_LIVE=1.');
  };
  const finder = new HostPathFinder({
    docker: i.docker,
    instance: i.config.instance,
    workspaceDir: i.config.workspaceDir,
    fallbackImage: i.runnerImage,
    extraLabels: i.extraLabels,
    selfRefs: o.selfRefs,
    retryMs: o.retryMs,
  });
  return new SetupService({
    settings: i.settings,
    bus: i.bus,
    translator: i.translator,
    hostWorkspaceEnv: i.config.hostWorkspaceDir,
    accounts: o.accounts ?? i.accounts,
    docker: () => checkDocker(i.docker),
    workspace: () => checkWorkspace(i.config.workspaceDir),
    binaries: () => checkBinaries({ instance: i.config.instance, extraDir: i.config.claudeBinDir }),
    runnerImage: o.runnerImage ?? {
      exists: async () => {
        const r = await i.docker.raw(['image', 'inspect', '--format', '{{.Id}}', i.runnerImage()], { timeoutMs: 20_000 });
        if (r.code !== 0 && !/no such image/i.test(r.stderr)) throw new Error(`Docker said: ${firstLine(r.stderr) || `exit ${r.code}`}`);
        return r.code === 0;
      },
      build: i.buildRunner,
    },
    findHostPath: (fromEnv, stored) => finder.find(fromEnv, stored),
    runner: o.runner ?? (underTest && process.env.ACC_LIVE !== '1' ? disabledDockerRunner : new ExecFileRunner()),
    probe: o.probe ?? (underTest && process.env.ACC_LIVE !== '1' ? refusingProbe : vertexProbe),
    overrides: o.checks,
    alwaysReady: choice === 'ready',
    onHostPath: i.onHostPath,
    now: o.now,
    log: i.log,
  });
}

export { SetupService } from './service.js';
export { createReadinessHook } from './guard.js';
export { setupRoutes } from './routes.js';
export type { CheckResult, SetupAccounts } from './types.js';
