// The project indexer (spec section 6.3).
//
// Dave decided on 2026-12-23 that ACC never scans the workspace for projects
// (milestone M19). One run therefore reads only the folders of projects that
// Dave added or that ACC created. It refreshes each folder's facts, such as
// its git remote and its dev container, and marks a project missing when its
// folder is gone. Then it asks Claude to describe each new or changed
// project. A run covers every added project at startup and every 10 minutes,
// and it covers one project right after Dave adds it.
import type { EventBus } from '../../shared/events.js';
import type { IndexRunStats, IndexStatus } from '../../shared/types.js';
import { RecordFolderIndex } from '../claude-records.js';
import type { Db } from '../db/index.js';
import type { PathTranslator } from '../paths.js';
import { inspectProjectFolder, type ProjectFacts } from '../project-folder.js';
import { statSync } from 'node:fs';
import { volumeProjectFacts, volumeProjectText, type ProjectVolumes } from '../add-project/volumes.js';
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
  accRepoDir: string;
  /** Reads volume projects through a throwaway container (milestone M19). Without it, the indexer leaves volume projects as they are. */
  volumes?: ProjectVolumes | null;
  hostClaudeProjectsDir: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface RunOptions {
  /** Describe every unlocked project, even when nothing changed. */
  force?: boolean;
  /** Only these added projects. The default is every added project. */
  projectIds?: number[];
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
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

  /**
   * Starts a run. A full run during a run returns the run in progress. A run
   * for named projects waits for the run in progress and then starts, so a
   * project that Dave just added is never skipped.
   */
  run(reason: string, opts: RunOptions = {}): Promise<IndexRunStats> {
    if (this.current) {
      if (!opts.projectIds) return this.current;
      return this.current.catch(() => undefined).then(() => this.run(reason, opts));
    }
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

  /** Schedules a run over the added projects every indexer.intervalMinutes. It never lists the workspace. */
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
    const wanted = opts.projectIds ? new Set(opts.projectIds) : null;
    const projects = deps.store.list({ includeMissing: true }).filter((p) => !wanted || wanted.has(p.id));

    const stats: IndexRunStats = {
      checked: 0,
      restored: 0,
      missing: 0,
      described: 0,
      skippedUnchanged: 0,
      skippedLocked: 0,
      failed: 0,
      durationMs: 0,
    };

    // Read each added folder again. A folder that is gone marks its project missing.
    const maxChars = deps.settings.get('indexer.maxChars');
    const recentConversations = deps.settings.get('indexer.recentConversations');
    const present: { id: number; facts: ProjectFacts; volumeText: string | null }[] = [];
    const listed = new Set(deps.store.list().map((p) => p.id));
    const gone = (id: number, wasMissing: boolean) => {
      if (wasMissing) return;
      deps.store.markMissing(id);
      stats.missing++;
      deps.bus.publish('project.updated', { projectId: id });
    };
    for (const p of projects) {
      const wasMissing = !listed.has(p.id);
      stats.checked++;
      let facts: ProjectFacts;
      let volumeText: string | null = null;
      try {
        if (p.storage === 'volume') {
          // A volume project is read through a throwaway container (milestone M19).
          if (!deps.volumes || !p.volumeName) continue;
          const v = await deps.volumes.read(p.volumeName, p.id, maxChars);
          if (!v) {
            gone(p.id, wasMissing);
            continue;
          }
          facts = volumeProjectFacts(p, v);
          volumeText = volumeProjectText(p, v, maxChars);
        } else {
          if (!isDirectory(p.containerPath)) {
            gone(p.id, wasMissing);
            continue;
          }
          facts = inspectProjectFolder(p.containerPath, { translator: deps.translator, records, accRepoDir: deps.accRepoDir });
        }
      } catch (err) {
        deps.store.saveIndexError(p.id, err instanceof Error ? err.message : String(err));
        stats.failed++;
        continue;
      }
      deps.store.refreshFacts(p.id, facts);
      if (wasMissing) stats.restored++;
      present.push({ id: p.id, facts, volumeText });
    }

    const work: { id: number; d: ProjectFacts; text: string }[] = [];
    for (const { id, facts: d, volumeText } of present) {
      const project = deps.store.get(id)!;
      if (project.descriptionLocked) {
        stats.skippedLocked++;
        continue;
      }
      if (volumeText !== null) {
        // ACC can't see file times inside a volume, so it describes a volume project once, on demand, or after an error.
        if (!opts.force && project.indexedAt !== null && !project.indexError) {
          stats.skippedUnchanged++;
          continue;
        }
        work.push({ id, d, text: volumeText });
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
