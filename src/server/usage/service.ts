// Usage records (spec section 6.20, items 12 and 13). Milestone M14.
//
// M3's session manager already writes one helper row per Agent or Task tool
// call into usage_records, with its agent type, model, tokens, and duration.
// M12 writes ACC's own calls there with kind 'acc_call'. This service fills in
// what those rows still lack and adds task records:
//   1. When a helper starts, ACC records the commit at HEAD of the
//      conversation's folder and whether the folder had uncommitted changes.
//      Older rows have no commit, because M3 never recorded one. Only rows
//      with a commit and a clean folder can become trial cases (items 22 and
//      23b).
//   2. When a helper ends, ACC copies its prompt and its final output from
//      the stored messages, and it estimates the cost from list prices. The
//      SDK reports tokens for a helper but no cost.
//   3. After each sign check, and whenever a conversation goes idle, ACC
//      decides what happened next (outcomes.ts).
//   4. When Dave marks a task done, ACC writes one task record with the
//      summed tokens and cost of the task's conversations, the time from the
//      task's start, and Dave's interactions. Each conversation keeps its own
//      totals, so summing across conversations is correct. ACC never sums the
//      running totals inside one streaming session.
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type { HelperGroup, HelperOutcome, HelperRecord, TaskRecord } from '../../shared/trials.js';
import type { Db } from '../db/index.js';
import type { GitRunner } from '../git/exec.js';
import type { Settings } from '../settings.js';
import type { Clock } from '../alerts/clock.js';
import { loadMessages } from '../review/messages.js';
import { estimateCost } from '../review/pricing.js';
import { taskInteractions } from '../review/stats.js';
import { resolveModelAlias } from '../sessions/environment.js';
import { clip, deriveOutcomes, helperCalls, leadNextText } from './outcomes.js';

export interface UsageServiceOptions {
  db: Db;
  bus: EventBus;
  settings: Settings;
  clock: Clock;
  git: GitRunner;
  /** True when the review module classifies Dave's messages. */
  classifierOn: () => boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface HelperRow {
  id: number;
  project_id: number | null;
  project_name: string | null;
  conversation_id: number | null;
  task_id: number | null;
  tool_use_id: string | null;
  agent_type: string | null;
  model: string | null;
  description: string | null;
  prompt: string | null;
  status: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  outcome: HelperOutcome | null;
  outcome_reason: string | null;
  commit_sha: string | null;
  repo_dirty: number | null;
  result_text: string | null;
  created_at: string;
}

const FINAL_STATUSES = new Set(['completed', 'finished', 'failed', 'stopped', 'killed']);
const PROMPT_MAX = 20_000;
const RESULT_MAX = 20_000;

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export function helperTokens(r: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; total_tokens: number | null }): number {
  return r.total_tokens ?? r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_creation_tokens;
}

export class UsageService {
  private unsubscribe: (() => void) | null = null;
  private readonly capturing = new Set<number>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: UsageServiceOptions) {
    this.log = o.log ?? (() => {});
  }

  private now(): string {
    return this.o.clock.now().toISOString();
  }

  connect(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.o.bus.subscribe((e) => {
      try {
        if (e.type === 'usage.helper') this.onHelper(e.data.usage.id, e.data.usage.status);
        if (e.type === 'review.signs') this.refreshOutcomes(e.data.conversationId);
        if (e.type === 'conversation.state' && e.data.state === 'idle' && !this.o.classifierOn()) this.refreshOutcomes(e.data.conversationId);
        if (e.type === 'task.updated' && e.data.status === 'done') this.recordTask(e.data.taskId);
      } catch (err) {
        this.log('usage: a step failed', { error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Waits for commit captures that are still running. Tests use it. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  // -------------------------------------------------------------------------
  // Helper calls

  private row(id: number): HelperRow | undefined {
    return this.o.db
      .prepare('SELECT u.*, p.name AS project_name FROM usage_records u LEFT JOIN projects p ON p.id = u.project_id WHERE u.id = ?')
      .get(id) as HelperRow | undefined;
  }

  private onHelper(id: number, status: string | null): void {
    const r = this.row(id);
    if (!r || r.conversation_id === null) return;
    if (r.commit_sha === null && r.repo_dirty === null && !this.capturing.has(id)) this.captureCommit(r);
    if (!r.prompt && r.tool_use_id) this.copyCall(r);
    if (status && FINAL_STATUSES.has(status)) this.finishHelper(id);
  }

  /** Copies the prompt and the final output from the stored messages. */
  private copyCall(r: HelperRow): void {
    const messages = loadMessages(this.o.db, r.conversation_id!);
    const call = helperCalls(messages).find((c) => c.toolUseId === r.tool_use_id);
    if (!call) return;
    this.o.db
      .prepare('UPDATE usage_records SET prompt = COALESCE(prompt, ?), result_text = COALESCE(?, result_text) WHERE id = ?')
      .run(call.prompt ? clip(call.prompt, PROMPT_MAX) : null, call.resultText ? clip(call.resultText, RESULT_MAX) : null, r.id);
  }

  private finishHelper(id: number): void {
    const r = this.row(id);
    if (!r) return;
    if (r.tool_use_id) {
      const messages = loadMessages(this.o.db, r.conversation_id!);
      const call = helperCalls(messages).find((c) => c.toolUseId === r.tool_use_id);
      if (call?.resultText) this.o.db.prepare('UPDATE usage_records SET result_text = ? WHERE id = ?').run(clip(call.resultText, RESULT_MAX), id);
    }
    if (r.cost_usd === null && r.model) {
      const cost = estimateCost(this.resolveModel(r.model), {
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheCreationTokens: r.cache_creation_tokens,
      });
      if (cost !== null && r.input_tokens + r.output_tokens > 0) this.o.db.prepare('UPDATE usage_records SET cost_usd = ? WHERE id = ?').run(cost, id);
    }
  }

  resolveModel(model: string): string {
    return resolveModelAlias(model, { opus: this.o.settings.get('models.opus'), sonnet: this.o.settings.get('models.sonnet'), haiku: this.o.settings.get('models.haiku') });
  }

  /** The folder that a conversation works in, as ACC's own container sees it. Null for a folder without git. */
  conversationFolder(conversationId: number): string | null {
    const c = this.o.db
      .prepare(
        `SELECT p.container_path, p.has_git, p.storage, t.work_mode, t.worktree_rel_path, t.worktree_removed_at
         FROM conversations c JOIN projects p ON p.id = c.project_id LEFT JOIN tasks t ON t.id = c.task_id WHERE c.id = ?`,
      )
      .get(conversationId) as
      | { container_path: string; has_git: number; storage: string; work_mode: string | null; worktree_rel_path: string | null; worktree_removed_at: string | null }
      | undefined;
    // ACC's own container can't reach a volume project's files (milestone M19).
    if (!c || c.has_git !== 1 || c.storage === 'volume') return null;
    if (c.work_mode === 'worktree' && c.worktree_rel_path && !c.worktree_removed_at) {
      const rel = c.worktree_rel_path.replace(/^\/+/, '');
      if (!rel.split('/').includes('..')) return path.posix.join(c.container_path, rel);
    }
    return c.container_path;
  }

  /**
   * Records HEAD and whether the folder has uncommitted changes (spec section
   * 6.20, items 22 and 23b). ACC runs git in its own container on the mounted
   * folder, which holds the same files as the runtime. Untracked files that
   * git does not ignore count as uncommitted changes.
   */
  private captureCommit(r: HelperRow): void {
    const folder = this.conversationFolder(r.conversation_id!);
    if (!folder) return;
    this.capturing.add(r.id);
    const job = (async () => {
      try {
        const head = await this.o.git.run(['rev-parse', '--verify', 'HEAD'], { cwd: folder, timeoutMs: 15_000 });
        const sha = head.stdout.toString().trim();
        if (!/^[0-9a-f]{40,64}$/.test(sha)) return;
        const status = await this.o.git.run(['status', '--porcelain', '--untracked-files=normal'], { cwd: folder, timeoutMs: 30_000 });
        const dirty = status.stdout.toString().trim().length > 0;
        this.o.db.prepare('UPDATE usage_records SET commit_sha = ?, repo_dirty = ? WHERE id = ? AND commit_sha IS NULL').run(sha, dirty ? 1 : 0, r.id);
      } catch (err) {
        this.log('usage: could not read the commit for a helper call', { id: r.id, error: err instanceof Error ? err.message : String(err) });
      } finally {
        this.capturing.delete(r.id);
      }
    })();
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
  }

  /** Decides outcomes for one conversation's helper calls whose window closed. Returns the decisions. */
  refreshOutcomes(conversationId: number): { id: number; outcome: HelperOutcome; reason: string }[] {
    const c = this.o.db.prepare('SELECT state FROM conversations WHERE id = ?').get(conversationId) as { state: string } | undefined;
    if (!c) return [];
    const decisions = deriveOutcomes(this.o.db, conversationId, { busy: c.state === 'running' || c.state === 'waiting', classifierOn: this.o.classifierOn() });
    if (!decisions.length) return [];
    const now = this.now();
    const stmt = this.o.db.prepare('UPDATE usage_records SET outcome = ?, outcome_reason = ?, outcome_at = ? WHERE id = ?');
    this.o.db.transaction(() => {
      for (const d of decisions) stmt.run(d.outcome, d.reason, now, d.id);
    })();
    const decided = decisions.filter((d): d is { id: number; outcome: HelperOutcome; reason: string } => d.outcome !== null);
    if (decided.length) this.o.bus.publish('usage.outcomes', { conversationId, records: decided });
    return decided;
  }

  /** Decides outcomes in every conversation that has helper calls without one. */
  refreshAllOutcomes(): number {
    const ids = this.o.db
      .prepare("SELECT DISTINCT conversation_id AS id FROM usage_records WHERE kind = 'helper' AND outcome_at IS NULL AND conversation_id IS NOT NULL")
      .all() as { id: number }[];
    let n = 0;
    for (const { id } of ids) n += this.refreshOutcomes(id).length;
    return n;
  }

  // -------------------------------------------------------------------------
  // Task records (spec section 6.20, item 13)

  /** Writes or replaces the task's record. ACC calls it when Dave marks the task done. */
  recordTask(taskId: number): TaskRecord | null {
    const t = this.o.db.prepare('SELECT id, project_id, title, created_at, done_at FROM tasks WHERE id = ?').get(taskId) as
      | { id: number; project_id: number; title: string; created_at: string; done_at: string | null }
      | undefined;
    if (!t) return null;
    const sums = this.o.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o, COALESCE(SUM(cache_read_tokens), 0) AS cr,
           COALESCE(SUM(cache_creation_tokens), 0) AS cc, COALESCE(SUM(cost_usd), 0) AS cost
         FROM conversations WHERE task_id = ?`,
      )
      .get(taskId) as { i: number; o: number; cr: number; cc: number; cost: number };
    const helpers = (this.o.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'helper' AND task_id = ?").get(taskId) as { n: number }).n;
    const done = t.done_at ?? this.now();
    const duration = Math.max(0, Date.parse(done) - Date.parse(t.created_at));
    const interactions = taskInteractions(this.o.db, taskId);
    const total = sums.i + sums.o + sums.cr + sums.cc;
    this.o.db
      .prepare(
        `INSERT INTO usage_records (kind, project_id, task_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens,
           cost_usd, duration_ms, interactions, tool_uses, created_at)
         VALUES ('task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id) WHERE kind = 'task' AND task_id IS NOT NULL DO UPDATE SET
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
           cache_creation_tokens = excluded.cache_creation_tokens, total_tokens = excluded.total_tokens, cost_usd = excluded.cost_usd,
           duration_ms = excluded.duration_ms, interactions = excluded.interactions, tool_uses = excluded.tool_uses, created_at = excluded.created_at`,
      )
      .run(t.project_id, t.id, sums.i, sums.o, sums.cr, sums.cc, total, sums.cost, Number.isFinite(duration) ? duration : null, interactions, helpers, done);
    const record = this.taskRecords({ taskId })[0] ?? null;
    if (record) this.o.bus.publish('usage.task', { record });
    return record;
  }

  taskRecords(filter: { projectId?: number; taskId?: number; limit?: number } = {}): TaskRecord[] {
    const where = ["u.kind = 'task'"];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) {
      where.push('u.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.taskId !== undefined) {
      where.push('u.task_id = ?');
      params.push(filter.taskId);
    }
    const rows = this.o.db
      .prepare(
        `SELECT u.*, p.name AS project_name, t.title FROM usage_records u LEFT JOIN projects p ON p.id = u.project_id LEFT JOIN tasks t ON t.id = u.task_id
         WHERE ${where.join(' AND ')} ORDER BY u.created_at DESC, u.id DESC LIMIT ?`,
      )
      .all(...params, Math.min(Math.max(filter.limit ?? 200, 1), 2000)) as (HelperRow & { title: string | null; interactions: number | null; tool_uses: number | null })[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id!,
      projectId: r.project_id,
      projectName: r.project_name,
      title: r.title,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      totalTokens: r.total_tokens ?? r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_creation_tokens,
      costUsd: r.cost_usd ?? 0,
      durationMs: r.duration_ms,
      interactions: r.interactions ?? 0,
      helperCalls: r.tool_uses ?? 0,
      createdAt: r.created_at,
    }));
  }

  // -------------------------------------------------------------------------
  // Reading helper records

  helperRecords(filter: { projectId?: number; agentType?: string; model?: string; ids?: number[]; since?: string; limit?: number; fullPrompt?: boolean } = {}): HelperRecord[] {
    const where = ["u.kind = 'helper'"];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) {
      where.push('u.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.agentType !== undefined) {
      where.push("COALESCE(u.agent_type, 'general-purpose') = ?");
      params.push(filter.agentType);
    }
    if (filter.model !== undefined) {
      where.push('u.model = ?');
      params.push(filter.model);
    }
    if (filter.since !== undefined) {
      where.push('u.created_at >= ?');
      params.push(filter.since);
    }
    if (filter.ids) {
      if (!filter.ids.length) return [];
      where.push(`u.id IN (${filter.ids.map(() => '?').join(',')})`);
      params.push(...filter.ids);
    }
    const rows = this.o.db
      .prepare(
        `SELECT u.*, p.name AS project_name FROM usage_records u LEFT JOIN projects p ON p.id = u.project_id
         WHERE ${where.join(' AND ')} ORDER BY u.created_at DESC, u.id DESC LIMIT ?`,
      )
      .all(...params, Math.min(Math.max(filter.limit ?? 200, 1), 5000)) as HelperRow[];
    return rows.map((r) => this.toHelper(r, filter.fullPrompt === true));
  }

  toHelper(r: HelperRow, fullPrompt = false): HelperRecord {
    return {
      id: r.id,
      projectId: r.project_id,
      projectName: r.project_name ?? null,
      conversationId: r.conversation_id,
      taskId: r.task_id,
      toolUseId: r.tool_use_id,
      agentType: r.agent_type ?? 'general-purpose',
      model: r.model,
      description: r.description,
      prompt: r.prompt ? (fullPrompt ? r.prompt : clip(r.prompt, 2000)) : null,
      status: r.status,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      totalTokens: r.total_tokens,
      costUsd: r.cost_usd,
      durationMs: r.duration_ms,
      outcome: r.outcome,
      outcomeReason: r.outcome_reason,
      commitSha: r.commit_sha,
      repoDirty: r.repo_dirty === null ? null : r.repo_dirty === 1,
      createdAt: r.created_at,
    };
  }

  /** The stored result text of one helper record, for trial cases. */
  resultText(id: number): string | null {
    return (this.o.db.prepare('SELECT result_text FROM usage_records WHERE id = ?').get(id) as { result_text: string | null } | undefined)?.result_text ?? null;
  }

  /** What the lead did after one helper call, from the stored messages (spec section 6.20, item 26). */
  leadNext(id: number): string | null {
    const r = this.o.db.prepare('SELECT conversation_id, tool_use_id FROM usage_records WHERE id = ?').get(id) as { conversation_id: number | null; tool_use_id: string | null } | undefined;
    if (!r?.conversation_id || !r.tool_use_id) return null;
    const messages = loadMessages(this.o.db, r.conversation_id);
    const call = helperCalls(messages).find((c) => c.toolUseId === r.tool_use_id);
    return call ? leadNextText(messages, call) : null;
  }

  /** Helper calls grouped by agent type and model, for the advisor and the Review page. */
  helperGroups(filter: { since?: string; projectId?: number } = {}): HelperGroup[] {
    const where = ["kind = 'helper'"];
    const params: unknown[] = [];
    if (filter.since) {
      where.push('created_at >= ?');
      params.push(filter.since);
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    const rows = this.o.db
      .prepare(`SELECT * FROM usage_records WHERE ${where.join(' AND ')}`)
      .all(...params) as HelperRow[];
    return groupHelpers(rows);
  }
}

/** Groups helper rows by agent type and model. */
export function groupHelpers(rows: Pick<HelperRow, 'agent_type' | 'model' | 'cost_usd' | 'duration_ms' | 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_creation_tokens' | 'total_tokens' | 'outcome' | 'commit_sha' | 'repo_dirty'>[]): HelperGroup[] {
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = JSON.stringify([r.agent_type ?? 'general-purpose', r.model ?? null]);
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const out: HelperGroup[] = [];
  for (const [key, list] of groups) {
    const [agentType, model] = JSON.parse(key) as [string, string | null];
    out.push({
      agentType,
      model,
      count: list.length,
      medianCostUsd: median(list.map((r) => r.cost_usd ?? NaN)),
      medianDurationMs: median(list.map((r) => r.duration_ms ?? NaN)),
      medianTokens: median(list.map((r) => helperTokens(r))),
      outcomes: {
        used: list.filter((r) => r.outcome === 'used').length,
        rerun: list.filter((r) => r.outcome === 'rerun').length,
        corrected: list.filter((r) => r.outcome === 'corrected').length,
        unknown: list.filter((r) => r.outcome === null).length,
      },
      reproducible: list.filter((r) => r.commit_sha && r.repo_dirty === 0).length,
    });
  }
  return out.sort((a, b) => b.count - a.count || a.agentType.localeCompare(b.agentType));
}
