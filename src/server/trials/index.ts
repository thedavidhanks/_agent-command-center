// Builds the usage, suggestion, trial, and adoption services (milestone M14,
// spec section 6.20, items 12 to 32). context.ts calls createTrials once.
//
// Under Vitest, the advisor, the grader, and the trial executor refuse every
// call unless a test injects them. The Docker executor exists only when
// Docker is enabled for the context.
import path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type { EventBus } from '../../shared/events.js';
import type { Clock } from '../alerts/clock.js';
import type { CatalogService } from '../catalog/service.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { GitRunner } from '../git/exec.js';
import { GitService } from '../git/service.js';
import type { PathTranslator } from '../paths.js';
import type { TaskOfferPort } from '../review/proposals.js';
import type { ReviewService } from '../review/service.js';
import { StructuredCaller } from '../review/vertex-call.js';
import { vertexTarget } from '../vertex-target.js';
import type { RuntimeManager } from '../runtime/index.js';
import type { Settings } from '../settings.js';
import { BinaryDelivery } from '../sessions/binary.js';
import type { DockerClient } from '../sessions/docker.js';
import type { BinaryProvider, QueryFn } from '../sessions/manager.js';
import type { RuntimeProvider } from '../sessions/runtime-port.js';
import { UsageService } from '../usage/service.js';
import { AdoptionService } from './adoption.js';
import { UnavailableAdvisor, VertexAgentAdvisor, type AgentAdvisor } from './advisor.js';
import { UnavailableGrader, VertexRunGrader, type RunGrader } from './grader.js';
import { ContainerTrialExecutor, UnavailableTrialExecutor, type ProjectImage, type TrialRunExecutor } from './runner.js';
import { ScratchArea } from './scratch.js';
import { TrialService } from './service.js';

export { AdoptionService } from './adoption.js';
export { TrialService } from './service.js';

export interface TrialsOptions {
  /** Replaces the Opus advisor, for tests. */
  advisor?: AgentAdvisor;
  /** Replaces the Opus grader, for tests. */
  grader?: RunGrader;
  /** Replaces the Docker trial executor, for tests. */
  executor?: TrialRunExecutor;
  /** Where scratch checkouts go. It must be inside the workspace, so Docker can mount it through its host path. */
  scratchRoot?: string;
  /** Replaces the SDK query for the Docker executor, for tests. */
  query?: QueryFn;
  /** Replaces the Claude binary delivery for the Docker executor, for tests. */
  binaries?: BinaryProvider;
  /** Replaces how ACC finds a project's image, for tests. */
  imageFor?: (projectId: number) => Promise<ProjectImage>;
  /** Labels that every trial container gets, such as a test's owner label. Sweeps remove only containers with them. */
  extraLabels?: Record<string, string>;
  /** How often the advisor and adoption checks tick. */
  tickMs?: number;
}

export interface TrialsDeps {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  clock: Clock;
  git: GitRunner;
  review: ReviewService;
  catalog: CatalogService | null;
  tasks: TaskOfferPort | null;
  runtime: RuntimeManager;
  sessionRuntime: RuntimeProvider;
  sessionDocker: DockerClient;
  translator: PathTranslator;
  dockerEnabled: boolean;
  classifierOn: () => boolean;
  network?: string | null;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface TrialsModule {
  usage: UsageService;
  trials: TrialService;
  adoption: AdoptionService;
  /** Catches up after a restart and starts the timer. main.ts calls it. */
  start(): Promise<void>;
  stop(): void;
  settled(): Promise<void>;
}

/**
 * The scratch root (spec section 6.20, item 23). The default is
 * <ACC repo>/.claude/worktrees/acc-trials/<instance>. ACC's .gitignore
 * excludes .claude/worktrees, and the indexer skips it. ACC_TRIALS_DIR
 * overrides the path. Under Vitest the default lies in the test's data folder.
 */
export function scratchRootFor(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  if (env.VITEST && !env.ACC_TRIALS_DIR) return path.posix.join(config.dataDir.replace(/\\/g, '/'), 'trials');
  return path.posix.resolve(env.ACC_TRIALS_DIR?.trim() || path.posix.join(config.accRepoDir, '.claude', 'worktrees', 'acc-trials', config.instance));
}

/** The advisor and the grader. They follow the saved provider at each call, and fail while none is set. */
export function trialModels(
  settings: Settings,
  opts: Pick<TrialsOptions, 'advisor' | 'grader'> = {},
): { advisor: AgentAdvisor; grader: RunGrader; caller: StructuredCaller } {
  const underTest = Boolean(process.env.VITEST);
  const caller = new StructuredCaller(() => vertexTarget(settings));
  const why = 'Tests must inject an advisor and a grader. ACC never calls Vertex from a test.';
  const opus = () => settings.get('models.opus');
  return {
    advisor: opts.advisor ?? (underTest ? new UnavailableAdvisor(why) : new VertexAgentAdvisor({ caller, model: opus })),
    grader: opts.grader ?? (underTest ? new UnavailableGrader(why) : new VertexRunGrader({ caller, model: opus })),
    caller,
  };
}

export function createTrials(deps: TrialsDeps, opts: TrialsOptions = {}): TrialsModule {
  const underTest = Boolean(process.env.VITEST);
  const { advisor, grader } = trialModels(deps.settings, opts);
  // Live tests opt in with ACC_LIVE=1 and inject what they need.
  const executor =
    opts.executor ??
    (deps.dockerEnabled && (!underTest || process.env.ACC_LIVE === '1')
      ? new ContainerTrialExecutor({
          instance: deps.config.instance,
          volumes: { gcloud: deps.runtime.volumes.gcloud },
          docker: deps.runtime.docker,
          exec: deps.sessionDocker,
          binaries: opts.binaries ?? new BinaryDelivery({ docker: deps.sessionDocker, extraDir: deps.config.claudeBinDir ?? null, log: deps.log }),
          query: opts.query ?? (sdkQuery as unknown as QueryFn),
          settings: deps.settings,
          imageFor:
            opts.imageFor ??
            (async (projectId) => {
              const handle = await deps.sessionRuntime.ensureRunning(projectId);
              const info = await deps.runtime.docker.inspect(handle.container);
              if (!info) throw new Error("ACC could not inspect the project's container to find its image.");
              return { image: info.image, user: handle.remoteUser, arch: handle.arch, libc: handle.libc };
            }),
          hostPath: (p) => deps.translator.containerToHost(p),
          extraLabels: opts.extraLabels,
          network: deps.network ?? null,
          log: deps.log,
        })
      : new UnavailableTrialExecutor(underTest ? 'Tests must inject a trial executor. ACC never starts a trial container from a test.' : 'Docker is not available, so ACC cannot run trials.'));
  const gitService = new GitService(deps.git);
  const scratch = new ScratchArea(opts.scratchRoot ?? scratchRootFor(deps.config), gitService, deps.git);

  const usage = new UsageService({ db: deps.db, bus: deps.bus, settings: deps.settings, clock: deps.clock, git: deps.git, classifierOn: deps.classifierOn, log: deps.log });
  usage.connect();
  const trials = new TrialService({ db: deps.db, bus: deps.bus, settings: deps.settings, clock: deps.clock, usage, advisor, grader, executor, scratch, log: deps.log });
  const adoption = new AdoptionService({ db: deps.db, bus: deps.bus, clock: deps.clock, trials, review: deps.review, catalog: deps.catalog, tasks: deps.tasks, log: deps.log });
  adoption.connect();

  let timer: NodeJS.Timeout | null = null;
  return {
    usage,
    trials,
    adoption,
    async start() {
      await trials.start();
      usage.refreshAllOutcomes();
      adoption.check();
      if (!timer) {
        timer = setInterval(() => {
          trials.tick();
          try {
            adoption.check();
          } catch (err) {
            deps.log?.('adoption check failed', { error: err instanceof Error ? err.message : String(err) });
          }
        }, opts.tickMs ?? 60 * 60_000);
        timer.unref?.();
      }
      trials.tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      usage.stop();
      adoption.stop();
    },
    async settled() {
      await usage.settled();
      await trials.settled();
      await adoption.settled();
    },
  };
}
