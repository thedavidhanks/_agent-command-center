// The project indexer (spec sections 6.2 and 6.3).
//
// One run discovers projects, writes them to SQLite, and asks Claude to
// describe each new or changed project. It runs at startup, on demand, and
// every 10 minutes by default.
import type { EventBus } from '../../shared/events.js';
import type { IndexRunStats, IndexStatus } from '../../shared/types.js';
import { RecordFolderIndex } from '../claude-records.js';
import type { Db } from '../db/index.js';
import { discoverProjects, type DiscoveredProject } from '../discovery.js';
import type { PathTranslator } from '../paths.js';
import type { ProjectsStore } from '../projects-store.js';
import type { Settings } from '../settings.js';
import { collectProjectText } from './collect.js';
import type { ProjectDescriber } from './describer.js';

export interface IndexerDeps {
  db: Db;
  store: ProjectsStore;
  settings: Settings;
  describer: ProjectDescriber;
  translator: PathTranslator;
  bus: EventBus;
  workspaceDir: string;
  accRepoDir: string;
  hostClaudeProjectsDir: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface RunOptions {
  /** Describe every unlocked project, even when nothing changed. */
  force?: boolean;
}

/** Runs fn over items with at most `limit` calls at once. */
export async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export class Indexer {
  private current: Promise<IndexRunStats> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastRunAt: string | null = null;
  private lastStats: IndexRunStats | null = null;
  private lastError: string | null = null;

  constructor(private readonly deps: IndexerDeps) {}

  status(): IndexStatus {
    return {
      running: this.current !== null,
      lastRunAt: this.lastRunAt,
      lastStats: this.lastStats,
      lastError: this.lastError,
    };
  }

  /** Starts a run. A call during a run returns the run in progress. */
  run(reason: string, opts: RunOptions = {}): Promise<IndexRunStats> {
    if (this.current) return this.current;
    this.current = this.runOnce(reason, opts)
      .then((stats) => {
        this.lastStats = stats;
        this.lastError = null;
        this.deps.bus.publish('index.finished', { stats });
        return stats;
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        this.deps.bus.publish('index.failed', { error: message });
        throw err;
      })
      .finally(() => {
        this.lastRunAt = new Date().toISOString();
        this.current = null;
      });
    return this.current;
  }

  /** Schedules a run every indexer.intervalMinutes. */
  start(): void {
    this.stop();
    const minutes = this.deps.settings.get('indexer.intervalMinutes');
    this.timer = setInterval(() => {
      this.run('schedule').catch(() => {});
    }, minutes * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async runOnce(reason: string, opts: RunOptions): Promise<IndexRunStats> {
    const started = Date.now();
    const { deps } = this;
    deps.bus.publish('index.started', { reason });

    const records = new RecordFolderIndex(deps.hostClaudeProjectsDir);
    const discovered = await discoverProjects({
      workspaceDir: deps.workspaceDir,
      accRepoDir: deps.accRepoDir,
      translator: deps.translator,
      records,
    });
    const sync = deps.store.syncDiscovered(discovered, deps.settings.get('accounts.ownerMap'));

    const stats: IndexRunStats = {
      discovered: discovered.length,
      added: sync.added,
      removed: sync.removed,
      described: 0,
      skippedUnchanged: 0,
      skippedLocked: 0,
      failed: 0,
      durationMs: 0,
    };

    const maxChars = deps.settings.get('indexer.maxChars');
    const recentConversations = deps.settings.get('indexer.recentConversations');
    const work: { id: number; d: DiscoveredProject; text: string }[] = [];
    for (const d of discovered) {
      const id = sync.idsByRelPath.get(d.relPath)!;
      const project = deps.store.get(id)!;
      if (project.descriptionLocked) {
        stats.skippedLocked++;
        continue;
      }
      const collected = collectProjectText(
        { name: d.name, relPath: d.relPath, containerPath: d.containerPath, recordFolders: d.recordFolders },
        { maxChars, recentConversations },
      );
      // A project is changed when any collected file is newer than the last
      // index time (spec section 6.3, item 4).
      const unchanged =
        !opts.force && project.indexedAt !== null && !project.indexError &&
        collected.newestMtimeMs <= Date.parse(project.indexedAt);
      if (unchanged) {
        stats.skippedUnchanged++;
        continue;
      }
      work.push({ id, d, text: collected.text });
    }

    let done = 0;
    const total = work.length;
    const insertUsage = deps.db.prepare(`INSERT INTO usage_records
      (kind, project_id, agent_type, model, input_tokens, output_tokens, duration_ms, created_at)
      VALUES ('acc_call', ?, 'indexer', ?, ?, ?, ?, ?)`);
    await mapLimit(work, deps.settings.get('indexer.concurrency'), async ({ id, d, text }) => {
      const indexedAt = new Date().toISOString();
      const callStarted = Date.now();
      try {
        const out = await deps.describer.describe({ name: d.name, relPath: d.relPath, kind: d.kind, text });
        deps.store.saveIndexResult(id, { description: out.description, keywords: out.keywords, indexedAt });
        if (out.usage) {
          insertUsage.run(id, out.usage.model, out.usage.inputTokens, out.usage.outputTokens, Date.now() - callStarted, indexedAt);
        }
        stats.described++;
        deps.bus.publish('project.updated', { projectId: id });
      } catch (err) {
        stats.failed++;
        const message = err instanceof Error ? err.message : String(err);
        deps.store.saveIndexError(id, message);
        deps.log?.('indexer: describe failed', { relPath: d.relPath, error: message });
      }
      done++;
      deps.bus.publish('index.progress', { done, total });
    });

    stats.durationMs = Date.now() - started;
    return stats;
  }
}
