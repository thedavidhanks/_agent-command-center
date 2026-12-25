// Builds the review module (milestone M12, spec sections 6.19 and 6.20,
// items 1 and 3). context.ts calls createReview once.
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type { Clock } from '../alerts/clock.js';
import type { CatalogService } from '../catalog/service.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { Settings } from '../settings.js';
import { UnavailableClassifier, VertexCorrectionClassifier, type CorrectionClassifier } from './classifier.js';
import { UnavailableJudge, VertexConversationJudge, type ConversationJudge } from './judge.js';
import type { GlobalFiles, TaskOfferPort } from './proposals.js';
import { ReviewService } from './service.js';
import { StructuredCaller } from './vertex-call.js';
import { vertexTarget } from '../vertex-target.js';
import type { RuntimeGlobalFilesReader } from './runtime-globals.js';

export { ReviewService } from './service.js';
export { projectAgentsForSession, projectSkillsForSession } from './project-agents.js';

export interface ReviewOptions {
  /** Replaces the Haiku correction classifier, for tests. */
  classifier?: CorrectionClassifier;
  /** Replaces the Opus judge, for tests. */
  judge?: ConversationJudge;
  /** Where ACC reads Dave's global files. Tests point these at fixture files. */
  globalFiles?: Partial<GlobalFiles>;
  /** Reads a running runtime's own global files (milestone M18). The context passes one that uses docker exec. */
  runtimeGlobalFiles?: RuntimeGlobalFilesReader;
  tickMs?: number;
}

export interface ReviewDeps {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  clock: Clock;
  catalog: CatalogService | null;
  tasks: TaskOfferPort | null;
  alertCounts?: () => unknown;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * The global files that ACC reads, read-only (spec section 6.19, items 9.2
 * and 16). ACC's container mounts the host's ~/.claude/CLAUDE.md and
 * style-examples.md under /home/vscode/.claude. ACC_GLOBAL_CLAUDE_MD and
 * ACC_GLOBAL_STYLE_EXAMPLES override the paths. Under Vitest the defaults
 * point into the test's data folder, so no test reads Dave's real files.
 */
export function globalFilesFromEnv(config: Config, env: NodeJS.ProcessEnv = process.env): GlobalFiles {
  const underTest = Boolean(env.VITEST);
  const base = underTest ? path.join(config.dataDir, 'no-global-claude') : '/home/vscode/.claude';
  return {
    claudeMd: (!underTest && env.ACC_GLOBAL_CLAUDE_MD?.trim()) || path.join(base, 'CLAUDE.md'),
    styleExamples: (!underTest && env.ACC_GLOBAL_STYLE_EXAMPLES?.trim()) || path.join(base, 'style-examples.md'),
    hostHome: config.hostUserProfile,
  };
}

/** The classifier and the judge. They follow the saved provider at each call, and fail while none is set. */
export function reviewModels(settings: Settings, opts: Pick<ReviewOptions, 'classifier' | 'judge'> = {}): { classifier: CorrectionClassifier; judge: ConversationJudge } {
  const underTest = Boolean(process.env.VITEST);
  const caller = new StructuredCaller(() => vertexTarget(settings));
  const why = 'Tests must inject a classifier and a judge. ACC never calls Vertex from a test.';
  return {
    classifier: opts.classifier ?? (underTest ? new UnavailableClassifier(why) : new VertexCorrectionClassifier({ caller, model: () => settings.get('models.haiku') })),
    judge: opts.judge ?? (underTest ? new UnavailableJudge(why) : new VertexConversationJudge({ caller, model: () => settings.get('models.opus') })),
  };
}

export function createReview(deps: ReviewDeps, opts: ReviewOptions = {}): ReviewService {
  const { classifier, judge } = reviewModels(deps.settings, opts);
  const review = new ReviewService({
    db: deps.db,
    bus: deps.bus,
    settings: deps.settings,
    clock: deps.clock,
    classifier,
    judge,
    catalog: deps.catalog,
    tasks: deps.tasks,
    globalFiles: { ...globalFilesFromEnv(deps.config), ...opts.globalFiles },
    runtimeGlobalFiles: opts.runtimeGlobalFiles,
    alertCounts: deps.alertCounts,
    tickMs: opts.tickMs,
    log: deps.log,
  });
  review.connect();
  return review;
}
