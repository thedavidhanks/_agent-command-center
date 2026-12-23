// Agent suggestions and agent trials (spec section 6.20, items 14 to 30).
// Milestone M14. adoption.ts covers Apply and the live numbers (items 19,
// 31, and 32).
//
// 1. The advisor runs once a week and on demand. ACC stores its suggestions
//    with evidence that ACC computes itself from the cited usage records.
// 2. A trial starts as a draft from a suggestion or from a definition that
//    Dave wrote. Its cases come from past helper calls with a recorded commit
//    and a clean folder.
// 3. Dave sees a cost estimate and confirms it with its plan key. Only then
//    does ACC create scratch checkouts and containers.
// 4. ACC runs one case and one model at a time. Before each run it checks the
//    trials' daily spend limit. After each run it deletes the scratch
//    checkout, records the usage, and asks the grader for a grade.
// 5. When the trial ends, even after a failure or a stop, ACC deletes every
//    scratch folder and container of the trial. After a restart, start()
//    marks cut-off trials as failed and sweeps what is left.
import { createHash } from 'node:crypto';
import type { EventBus } from '../../shared/events.js';
import type {
  AdvisorStatus,
  AgentDefinitionInput,
  AgentSuggestion,
  CaseCandidate,
  SuggestionEvidence,
  Trial,
  TrialEstimate,
  TrialResultRow,
  TrialSettingsValue,
  TrialVariant,
} from '../../shared/trials.js';
import type { Clock } from '../alerts/clock.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import { estimateCost } from '../review/pricing.js';
import { AGENT_NAME } from '../review/project-agents.js';
import type { Settings } from '../settings.js';
import type { UsageService } from '../usage/service.js';
import { median } from '../usage/service.js';
import type { AgentAdvisor, AdvisorInput, AdvisorSample } from './advisor.js';
import { estimateTrial, type EstimateCase } from './estimate.js';
import type { RunGrader } from './grader.js';
import { modelLabel, recommend, resultsTable, trialPassed } from './results.js';
import { BUILT_IN_AGENTS, type TrialRunExecutor } from './runner.js';
import type { ScratchArea } from './scratch.js';
import { TrialSettings } from './settings.js';
import { toRun, TrialStore, type CaseRow, type RunRow, type TrialRow } from './store.js';

export interface TrialServiceOptions {
  db: Db;
  bus: EventBus;
  settings: Settings;
  clock: Clock;
  usage: UsageService;
  advisor: AgentAdvisor;
  grader: RunGrader;
  executor: TrialRunExecutor;
  scratch: ScratchArea;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface CaseInput {
  usageRecordId: number;
  /** Dave may edit the prompt (spec section 6.20, item 22). */
  prompt?: string | null;
}

export interface TrialInput {
  suggestionId?: number | null;
  definition?: AgentDefinitionInput | null;
  models?: string[] | null;
  compareToday?: boolean | null;
  cases?: CaseInput[] | null;
}

/** Used when the trial-safe bundle is missing from the database. It matches migrations 006 and 010. */
const FALLBACK_BUNDLE = {
  allow: ['Read(./**)', 'Edit(./**)', 'Write(./**)', 'Glob(./**)', 'Grep(./**)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git add:*)', 'Bash(git commit:*)'],
  deny: ['Bash(git push)', 'Bash(git push:*)', 'Bash(gh api:*)', 'Bash(curl:*)', 'Bash(wget:*)', 'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(rsync:*)'],
};

const ADVISOR_WINDOW_DAYS = 90;
const ADVISOR_MIN_RECORDS = 10;
const SAMPLES_PER_GROUP = 15;
const MAX_SAMPLES = 150;
const MODEL_ID = /^[a-z0-9][a-z0-9.@_-]{1,99}$/;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*(\(.{1,200}\))?$|^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_-]+)?$/;

export function money(n: number | null): string {
  if (n === null) return 'unknown';
  return `$${n.toFixed(n < 0.1 ? 4 : 2)}`;
}

export function duration(ms: number | null): string {
  if (ms === null) return 'unknown';
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  return `${(ms / 60_000).toFixed(1)} minutes`;
}

function mode<T>(values: (T | null)[]): T | null {
  const counts = new Map<T, number>();
  for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | null = null;
  let n = 0;
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
  return best;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 2000);
}

export class TrialService {
  readonly store: TrialStore;
  readonly trialSettings: TrialSettings;
  private readonly executions = new Map<number, Promise<void>>();
  private readonly stopRequested = new Set<number>();
  private advising: Promise<void> | null = null;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: TrialServiceOptions) {
    this.store = new TrialStore(o.db);
    this.trialSettings = new TrialSettings(o.db);
    this.log = o.log ?? (() => {});
  }

  now(): string {
    return this.o.clock.now().toISOString();
  }

  settings(): TrialSettingsValue {
    return this.trialSettings.get();
  }

  updateSettings(patch: Partial<TrialSettingsValue>): TrialSettingsValue {
    return this.trialSettings.update(patch, this.now());
  }

  models(): { opus: string; sonnet: string; haiku: string } {
    return { opus: this.o.settings.get('models.opus'), sonnet: this.o.settings.get('models.sonnet'), haiku: this.o.settings.get('models.haiku') };
  }

  /** Waits until the advisor and every running trial have finished. Tests use it. */
  async settled(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const pending = [...this.executions.values(), ...(this.advising ? [this.advising] : [])];
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  private dayStart(): string {
    const d = new Date(this.o.clock.now());
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }

  /** What trial runs and their grading cost today (spec section 6.20, item 29). */
  spentToday(): number {
    return (
      this.o.db
        .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS n FROM usage_records WHERE kind = 'acc_call' AND agent_type IN ('trial_run', 'trial_grader') AND created_at >= ?")
        .get(this.dayStart()) as { n: number }
    ).n;
  }

  /** Records one of ACC's own calls, such as a trial run or the advisor, in usage_records. */
  recordAccCall(
    purpose: 'advisor' | 'trial_run' | 'trial_grader',
    u: { projectId: number | null; model: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; costUsd?: number | null; durationMs: number | null },
  ): number | null {
    const cost = u.costUsd ?? estimateCost(u.model, u);
    this.o.db
      .prepare(
        `INSERT INTO usage_records (kind, project_id, agent_type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, created_at)
         VALUES ('acc_call', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.projectId, purpose, u.model, u.inputTokens, u.outputTokens, u.cacheReadTokens ?? 0, u.cacheCreationTokens ?? 0, cost, u.durationMs, this.now());
    return cost;
  }

  // -------------------------------------------------------------------------
  // Lifecycle

  /**
   * Recovers after a restart (spec section 6.20, item 30). A trial that a
   * restart cut off becomes failed. ACC then removes every trial container
   * and scratch folder that is left.
   */
  async start(): Promise<void> {
    const now = this.now();
    const cut = this.o.db.prepare("SELECT id FROM trials WHERE status = 'running'").all() as { id: number }[];
    for (const { id } of cut) {
      this.o.db.prepare("UPDATE trial_runs SET status = 'failed', error = 'ACC restarted during the run.', finished_at = ? WHERE trial_id = ? AND status = 'running'").run(now, id);
      this.o.db.prepare("UPDATE trial_runs SET status = 'skipped', finished_at = ? WHERE trial_id = ? AND status = 'pending'").run(now, id);
      this.finishResults(id);
      this.store.updateTrial(id, { status: 'failed', error: 'ACC restarted during the trial.', finished_at: now, updated_at: now });
    }
    this.o.db.prepare("UPDATE advisor_runs SET status = 'failed', error = 'ACC restarted during the run.', finished_at = ? WHERE status = 'running'").run(now);
    await this.sweep();
  }

  /** Removes every trial container and scratch folder of trials that are not running. */
  async sweep(): Promise<{ containers: string[]; folders: string[] }> {
    const keep = new Set(this.executions.keys());
    let containers: string[] = [];
    let folders: string[] = [];
    try {
      // A running trial's containers are its own, so a sweep runs only when no trial runs.
      if (!keep.size) containers = await this.o.executor.sweep();
    } catch (err) {
      this.log('trial container sweep failed', { error: errorText(err) });
    }
    try {
      folders = this.o.scratch.sweep(keep);
    } catch (err) {
      this.log('trial scratch sweep failed', { error: errorText(err) });
    }
    const now = this.now();
    this.o.db
      .prepare(`UPDATE trials SET cleaned_at = ? WHERE cleaned_at IS NULL AND status IN ('done', 'failed', 'stopped') ${keep.size ? `AND id NOT IN (${[...keep].join(',')})` : ''}`)
      .run(now);
    if (containers.length || folders.length) this.log('trial sweep removed leftovers', { containers: containers.length, folders: folders.length });
    return { containers, folders };
  }

  /** The weekly advisor (spec section 6.20, item 14). The context's timer calls it. */
  tick(): void {
    const s = this.settings();
    if (!s.advisorEnabled || this.advising) return;
    const status = this.advisorStatus();
    if (status.nextDueAt && status.nextDueAt > this.now()) return;
    const since = new Date(this.o.clock.now().getTime() - ADVISOR_WINDOW_DAYS * 86_400_000).toISOString();
    const n = (this.o.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'helper' AND created_at >= ?").get(since) as { n: number }).n;
    if (n < ADVISOR_MIN_RECORDS) return;
    try {
      this.startAdvisor('weekly');
    } catch (err) {
      this.log('weekly advisor did not start', { error: errorText(err) });
    }
  }

  // -------------------------------------------------------------------------
  // The advisor (spec section 6.20, items 14 to 17)

  advisorStatus(): AdvisorStatus {
    const s = this.settings();
    const last = this.o.db.prepare('SELECT * FROM advisor_runs ORDER BY id DESC LIMIT 1').get() as
      | { id: number; trigger: string; status: string; started_at: string; finished_at: string | null; error: string | null; suggestions_count: number; cost_usd: number | null }
      | undefined;
    const lastWeekly = this.o.db.prepare('SELECT started_at FROM advisor_runs ORDER BY started_at DESC LIMIT 1').get() as { started_at: string } | undefined;
    const nextDueAt = !s.advisorEnabled
      ? null
      : lastWeekly
        ? new Date(new Date(lastWeekly.started_at).getTime() + s.advisorIntervalDays * 86_400_000).toISOString()
        : this.now();
    return {
      enabled: s.advisorEnabled,
      intervalDays: s.advisorIntervalDays,
      lastRun: last
        ? { id: last.id, trigger: last.trigger, status: last.status, startedAt: last.started_at, finishedAt: last.finished_at, error: last.error, suggestions: last.suggestions_count, costUsd: last.cost_usd }
        : null,
      nextDueAt,
    };
  }

  /** What the advisor reads: helper groups, sample prompts, existing agents, and earlier suggestions. */
  advisorInput(): AdvisorInput {
    const since = new Date(this.o.clock.now().getTime() - ADVISOR_WINDOW_DAYS * 86_400_000).toISOString();
    const groups = this.o.usage.helperGroups({ since });
    const samples: AdvisorSample[] = [];
    for (const g of groups) {
      if (samples.length >= MAX_SAMPLES) break;
      const recs = this.o.usage.helperRecords({ agentType: g.agentType, since, limit: 200 }).filter((r) => r.model === g.model && r.prompt);
      for (const r of recs.slice(0, SAMPLES_PER_GROUP)) {
        samples.push({
          id: r.id,
          projectName: r.projectName,
          agentType: r.agentType ?? 'general-purpose',
          model: r.model,
          description: r.description,
          prompt: (r.prompt ?? '').slice(0, 1500),
          outcome: r.outcome,
          costUsd: r.costUsd,
          durationMs: r.durationMs,
        });
      }
    }
    const projectAgents = this.o.db
      .prepare("SELECT a.name, a.description, a.model, p.name AS project FROM project_agents a JOIN projects p ON p.id = a.project_id WHERE a.kind = 'agent' AND a.enabled = 1")
      .all() as { name: string; description: string; model: string | null; project: string }[];
    const catalogAgents = this.o.db.prepare("SELECT name, description, details_json FROM catalog_items WHERE kind = 'agent' AND present = 1").all() as {
      name: string;
      description: string | null;
      details_json: string;
    }[];
    const earlier = this.o.db.prepare("SELECT name, kind, status, dismiss_reason FROM agent_suggestions ORDER BY id DESC LIMIT 100").all() as {
      name: string;
      kind: string;
      status: string;
      dismiss_reason: string | null;
    }[];
    return {
      groups,
      samples,
      existingAgents: [
        ...projectAgents.map((a) => ({ name: a.name, description: a.description, model: a.model, where: `ACC project agent in ${a.project}` })),
        ...catalogAgents.map((a) => {
          let model: string | null = null;
          try {
            model = (JSON.parse(a.details_json) as { model?: string; accAgent?: { model?: string } }).accAgent?.model ?? null;
          } catch {
            // No model.
          }
          return { name: a.name, description: a.description ?? '', model, where: 'catalog agent' };
        }),
      ],
      earlierSuggestions: earlier.map((e) => ({ name: e.name, kind: e.kind, status: e.status, reason: e.dismiss_reason })),
      models: this.models(),
    };
  }

  /** Starts one advisor run in the background. Returns its ID at once. */
  startAdvisor(trigger: 'weekly' | 'manual'): { runId: number } {
    if (this.advising) throw new ConflictError('The advisor is already running.');
    const input = this.advisorInput();
    if (!input.samples.length) throw new ConflictError('ACC has no helper calls with a prompt yet, so the advisor has nothing to read.');
    const started = this.now();
    const runId = Number(
      this.o.db
        .prepare("INSERT INTO advisor_runs (trigger, status, model, records_read, started_at) VALUES (?, 'running', ?, ?, ?)")
        .run(trigger, this.models().opus, input.samples.length, started).lastInsertRowid,
    );
    const t0 = Date.now();
    this.advising = (async () => {
      try {
        const out = await this.o.advisor.advise(input);
        const cost = this.recordAccCall('advisor', { projectId: null, model: out.model, inputTokens: out.inputTokens, outputTokens: out.outputTokens, cacheReadTokens: out.cacheReadTokens, cacheCreationTokens: out.cacheCreationTokens, durationMs: Date.now() - t0 });
        if (out.dropped.length) this.log('advisor suggestions dropped', { runId, dropped: out.dropped });
        const created: AgentSuggestion[] = [];
        for (const d of out.suggestions) {
          const { evidence, agentType, model } = this.evidenceFor(d.exampleUsageIds);
          const key = `${d.kind}:${d.name.toLowerCase()}:${d.model}`;
          const now = this.now();
          const r = this.o.db
            .prepare(
              `INSERT OR IGNORE INTO agent_suggestions (advisor_run_id, kind, status, name, description, tools_json, model, prompt, target_agent_type, current_model,
                 source_agent_type, source_model, rationale, evidence_json, example_usage_ids_json, dedupe_key, created_at, updated_at)
               VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              runId,
              d.kind,
              d.name,
              d.description,
              d.tools ? JSON.stringify(d.tools) : null,
              d.model,
              d.prompt,
              d.targetAgentType,
              d.kind === 'model_change' ? model : null,
              agentType,
              model,
              d.rationale,
              JSON.stringify(evidence),
              JSON.stringify(d.exampleUsageIds),
              key,
              now,
              now,
            );
          if (r.changes) created.push(this.store.suggestion(Number(r.lastInsertRowid))!);
        }
        this.o.db
          .prepare("UPDATE advisor_runs SET status = 'done', input_tokens = ?, output_tokens = ?, cost_usd = ?, suggestions_count = ?, finished_at = ? WHERE id = ?")
          .run(out.inputTokens, out.outputTokens, cost, created.length, this.now(), runId);
        for (const s of created) this.o.bus.publish('suggestion.updated', { suggestion: s });
        this.o.bus.publish('advisor.finished', { runId, status: 'done', suggestions: created.length });
      } catch (err) {
        this.o.db.prepare("UPDATE advisor_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(errorText(err), this.now(), runId);
        this.log('advisor failed', { runId, error: errorText(err) });
        this.o.bus.publish('advisor.finished', { runId, status: 'failed', suggestions: 0 });
      } finally {
        this.advising = null;
      }
    })();
    return { runId };
  }

  /** ACC's own evidence for a suggestion, from the usage records it cites (spec section 6.20, item 16). */
  evidenceFor(ids: number[]): { evidence: SuggestionEvidence; agentType: string | null; model: string | null } {
    const recs = this.o.usage.helperRecords({ ids, limit: 5000 });
    const agentType = mode(recs.map((r) => r.agentType));
    const model = mode(recs.map((r) => r.model));
    const tokens = (r: (typeof recs)[number]) => r.totalTokens ?? r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens;
    const evidence: SuggestionEvidence = {
      agentType,
      model,
      count: recs.length,
      medianCostUsd: median(recs.map((r) => r.costUsd ?? NaN)),
      medianDurationMs: median(recs.map((r) => r.durationMs ?? NaN)),
      medianTokens: median(recs.map(tokens)),
      projects: new Set(recs.map((r) => r.projectId).filter((x) => x !== null)).size,
      sentences: [],
    };
    const projects = evidence.projects === 1 ? '1 project' : `${evidence.projects} projects`;
    evidence.sentences.push(`The advisor cited ${recs.length} helper calls from ${projects}.`);
    if (agentType) evidence.sentences.push(`Most of them ran as ${agentType} on ${model ?? 'an unknown model'}.`);
    if (agentType && model) {
      const since = new Date(this.o.clock.now().getTime() - ADVISOR_WINDOW_DAYS * 86_400_000).toISOString();
      const all = this.o.usage.helperGroups({ since }).find((g) => g.agentType === agentType && g.model === model);
      if (all) evidence.sentences.push(`ACC recorded ${all.count} calls of ${agentType} on ${model} in the last ${ADVISOR_WINDOW_DAYS} days.`);
    }
    evidence.sentences.push(`The cited calls had a median cost of ${money(evidence.medianCostUsd)} and a median time of ${duration(evidence.medianDurationMs)}.`);
    const used = recs.filter((r) => r.outcome === 'used').length;
    const rerun = recs.filter((r) => r.outcome === 'rerun').length;
    const corrected = recs.filter((r) => r.outcome === 'corrected').length;
    evidence.sentences.push(`The lead used ${used} of the results as returned, ran ${rerun} again, and drew a correction from Dave after ${corrected}.`);
    return { evidence, agentType, model };
  }

  // -------------------------------------------------------------------------
  // Suggestions

  suggestions(statuses?: string[]): AgentSuggestion[] {
    return this.store.listSuggestions(statuses);
  }

  suggestion(id: number): AgentSuggestion {
    const s = this.store.suggestion(id);
    if (!s) throw new NotFoundError('Suggestion not found.');
    return s;
  }

  dismissSuggestion(id: number, reason: string | null): AgentSuggestion {
    const s = this.suggestion(id);
    if (s.status === 'applied') throw new ConflictError('The suggestion is already applied.');
    this.o.db.prepare("UPDATE agent_suggestions SET status = 'dismissed', dismiss_reason = ?, updated_at = ? WHERE id = ?").run(reason?.trim().slice(0, 1000) || null, this.now(), id);
    const out = this.suggestion(id);
    this.o.bus.publish('suggestion.updated', { suggestion: out });
    return out;
  }

  reopenSuggestion(id: number): AgentSuggestion {
    const s = this.suggestion(id);
    if (s.status !== 'dismissed') throw new ConflictError('Only a dismissed suggestion can be reopened.');
    this.o.db.prepare("UPDATE agent_suggestions SET status = 'open', dismiss_reason = NULL, updated_at = ? WHERE id = ?").run(this.now(), id);
    const out = this.suggestion(id);
    this.o.bus.publish('suggestion.updated', { suggestion: out });
    return out;
  }

  /** A hand-written definition becomes a suggestion, so Apply works the same way for it. */
  private suggestionFromDefinition(def: AgentDefinitionInput, models: string[]): number {
    const now = this.now();
    return Number(
      this.o.db
        .prepare(
          `INSERT INTO agent_suggestions (kind, status, name, description, tools_json, model, prompt, rationale, created_at, updated_at)
           VALUES ('new_agent', 'open', ?, ?, ?, ?, ?, 'Dave wrote this definition for a trial.', ?, ?)`,
        )
        .run(def.name, def.description, def.tools?.length ? JSON.stringify(def.tools) : null, models[0] ?? null, def.prompt, now, now).lastInsertRowid,
    );
  }

  // -------------------------------------------------------------------------
  // Cases (spec section 6.20, items 22 and 23b)

  private projectRow(id: number): { id: number; name: string; container_path: string; has_git: number; provider_json: string | null; storage?: string } | undefined {
    return this.o.db.prepare('SELECT id, name, container_path, has_git, provider_json, storage FROM projects WHERE id = ?').get(id) as never;
  }

  /** Past helper calls that could become cases, with the reason when one can't. */
  caseCandidates(filter: { agentType?: string; model?: string; projectId?: number; suggestionId?: number; limit?: number } = {}): CaseCandidate[] {
    let agentType = filter.agentType;
    if (filter.suggestionId !== undefined) {
      const s = this.suggestion(filter.suggestionId);
      agentType ??= s.targetAgentType ?? s.sourceAgentType ?? undefined;
    }
    const recs = this.o.usage.helperRecords({ agentType, model: filter.model, projectId: filter.projectId, limit: filter.limit ?? 100, fullPrompt: true });
    return recs.map((r) => {
      const project = r.projectId !== null ? this.projectRow(r.projectId) : undefined;
      return {
        usageRecordId: r.id,
        projectId: r.projectId ?? 0,
        projectName: r.projectName,
        agentType: r.agentType,
        model: r.model,
        description: r.description,
        prompt: r.prompt ?? '',
        commitSha: r.commitSha,
        repoDirty: r.repoDirty,
        outcome: r.outcome,
        createdAt: r.createdAt,
        excluded: this.exclusion(project, r),
      };
    });
  }

  private exclusion(project: { has_git: number; storage?: string } | undefined, r: { prompt: string | null; commitSha: string | null; repoDirty: boolean | null }): string | null {
    if (!project) return 'The call belongs to no project that ACC knows.';
    if (project.storage === 'volume') return "The project lives in an ACC volume, which ACC's own git can't reach yet, so a trial can't check out its commit (milestone M19).";
    if (project.has_git !== 1) return 'The project is not a git repo, so ACC has no commit to check out (spec section 6.20, item 23b).';
    if (!r.prompt?.trim()) return 'ACC has no prompt for this call.';
    if (!r.commitSha) return 'ACC recorded no commit for this call. ACC records the commit only for calls from milestone M14 on.';
    if (r.repoDirty !== false) return 'The folder had uncommitted changes when the call ran, so ACC cannot recreate what the helper saw.';
    return null;
  }

  // -------------------------------------------------------------------------
  // Drafts

  private validDefinition(def: AgentDefinitionInput): AgentDefinitionInput {
    const name = String(def.name ?? '').trim().toLowerCase();
    if (!AGENT_NAME.test(name)) throw new InvalidInputError('An agent name uses lowercase letters, digits, and hyphens, and it has at most 64 characters.');
    const description = String(def.description ?? '').trim();
    const prompt = String(def.prompt ?? '').trim();
    if (!description || description.length > 2000) throw new InvalidInputError('The description needs between 1 and 2,000 characters.');
    if (!prompt || prompt.length > 20000) throw new InvalidInputError('The prompt needs between 1 and 20,000 characters.');
    let tools: string[] | null = null;
    if (def.tools?.length) {
      tools = [...new Set(def.tools.map((t) => String(t).trim()).filter(Boolean))];
      const bad = tools.find((t) => !TOOL_NAME.test(t));
      if (bad) throw new InvalidInputError(`"${bad}" does not look like a Claude Code tool.`);
      if (tools.length > 30) throw new InvalidInputError('A definition names at most 30 tools.');
    }
    return { name, description, prompt, tools };
  }

  private validModels(models: string[] | null | undefined): string[] {
    const m = this.models();
    const list = models?.length ? [...new Set(models.map((x) => String(x).trim()))] : [m.haiku, m.sonnet, m.opus];
    if (list.length > 4) throw new InvalidInputError('A trial tries at most four models.');
    const bad = list.find((x) => !MODEL_ID.test(x));
    if (bad) throw new InvalidInputError(`"${bad}" is not a model ID.`);
    return list;
  }

  private validCases(cases: CaseInput[] | null | undefined): { input: CaseInput; rec: ReturnType<UsageService['helperRecords']>[number] }[] {
    const max = this.settings().maxCases;
    if (!cases?.length) throw new InvalidInputError('A trial needs at least one case.');
    if (cases.length > max) throw new InvalidInputError(`A trial has at most ${max} cases.`);
    const ids = [...new Set(cases.map((c) => Number(c.usageRecordId)))];
    if (ids.length !== cases.length) throw new InvalidInputError('Each case must come from a different helper call.');
    const recs = new Map(this.o.usage.helperRecords({ ids, fullPrompt: true, limit: 5000 }).map((r) => [r.id, r]));
    return cases.map((c) => {
      const rec = recs.get(Number(c.usageRecordId));
      if (!rec) throw new InvalidInputError(`ACC has no helper call ${c.usageRecordId}.`);
      const why = this.exclusion(rec.projectId !== null ? this.projectRow(rec.projectId) : undefined, rec);
      if (why) throw new InvalidInputError(`Helper call ${rec.id} can't be a case. ${why}`);
      if (c.prompt !== undefined && c.prompt !== null && (!c.prompt.trim() || c.prompt.length > 20000)) throw new InvalidInputError('An edited case prompt needs between 1 and 20,000 characters.');
      return { input: c, rec };
    });
  }

  private writeCases(trialId: number, cases: ReturnType<TrialService['validCases']>): void {
    const now = this.now();
    this.o.db.prepare('DELETE FROM trial_cases WHERE trial_id = ?').run(trialId);
    const insert = this.o.db.prepare(
      `INSERT INTO trial_cases (trial_id, position, usage_record_id, project_id, commit_sha, prompt, original_agent_type, original_model, original_output,
         lead_next, original_outcome, original_cost_usd, original_tokens, original_duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    cases.forEach(({ input, rec }, i) => {
      insert.run(
        trialId,
        i + 1,
        rec.id,
        rec.projectId,
        rec.commitSha,
        input.prompt?.trim() || rec.prompt,
        rec.agentType,
        rec.model,
        this.o.usage.resultText(rec.id),
        this.o.usage.leadNext(rec.id),
        rec.outcome,
        rec.costUsd,
        rec.totalTokens ?? rec.inputTokens + rec.outputTokens + rec.cacheReadTokens + rec.cacheCreationTokens,
        rec.durationMs,
        now,
      );
    });
  }

  createTrial(input: TrialInput): Trial {
    let suggestionId = input.suggestionId ?? null;
    let def: AgentDefinitionInput;
    let agentType: string | null = null;
    let todayModel: string | null = null;
    const models = this.validModels(input.models);
    const cases = this.validCases(input.cases);
    if (suggestionId !== null) {
      const s = this.suggestion(suggestionId);
      if (s.status === 'dismissed') throw new ConflictError('The suggestion is dismissed. Reopen it first.');
      // A model change keeps an agent type such as "Explore". The trial runs it under a valid agent name.
      const name = AGENT_NAME.test(s.name) ? s.name : s.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 64) || 'trial-agent';
      def = this.validDefinition({ name, description: s.description, prompt: s.prompt, tools: s.tools });
      agentType = s.targetAgentType ?? s.sourceAgentType;
      todayModel = s.currentModel ?? s.sourceModel;
    } else {
      if (!input.definition) throw new InvalidInputError('A trial needs a suggestion or an agent definition.');
      def = this.validDefinition(input.definition);
    }
    agentType ??= mode(cases.map((c) => c.rec.agentType));
    todayModel ??= mode(cases.map((c) => c.rec.model)) ?? this.models().opus;
    const now = this.now();
    const id = this.o.db.transaction(() => {
      if (suggestionId === null) suggestionId = this.suggestionFromDefinition(def, models);
      const trialId = Number(
        this.o.db
          .prepare(
            `INSERT INTO trials (suggestion_id, name, description, tools_json, prompt, agent_type, models_json, compare_today, today_model, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
          )
          .run(suggestionId, def.name, def.description, def.tools?.length ? JSON.stringify(def.tools) : null, def.prompt, agentType, JSON.stringify(models), input.compareToday === false ? 0 : 1, todayModel, now, now).lastInsertRowid,
      );
      this.writeCases(trialId, cases);
      return trialId;
    })();
    this.o.bus.publish('trial.updated', { trialId: id, status: 'draft' });
    return this.trial(id);
  }

  updateTrial(id: number, input: Omit<TrialInput, 'suggestionId'>): Trial {
    const t = this.draft(id);
    const patch: Partial<TrialRow> = { updated_at: this.now(), estimate_json: null };
    if (input.definition) {
      const def = this.validDefinition(input.definition);
      Object.assign(patch, { name: def.name, description: def.description, prompt: def.prompt, tools_json: def.tools?.length ? JSON.stringify(def.tools) : null });
    }
    if (input.models) patch.models_json = JSON.stringify(this.validModels(input.models));
    if (input.compareToday !== undefined && input.compareToday !== null) patch.compare_today = input.compareToday ? 1 : 0;
    const cases = input.cases ? this.validCases(input.cases) : null;
    this.o.db.transaction(() => {
      this.store.updateTrial(t.id, patch);
      if (cases) this.writeCases(t.id, cases);
    })();
    this.o.bus.publish('trial.updated', { trialId: id, status: 'draft' });
    return this.trial(id);
  }

  deleteTrial(id: number): void {
    const t = this.store.trialRow(id);
    if (!t) throw new NotFoundError('Trial not found.');
    if (t.status === 'running') throw new ConflictError('The trial is running. Stop it first.');
    this.o.scratch.removeTrial(id);
    this.o.db.prepare('DELETE FROM trials WHERE id = ?').run(id);
  }

  private draft(id: number): TrialRow {
    const t = this.store.trialRow(id);
    if (!t) throw new NotFoundError('Trial not found.');
    if (t.status !== 'draft') throw new ConflictError(`The trial is ${t.status}. Only a draft can change.`);
    return t;
  }

  trial(id: number): Trial {
    const t = this.store.trial(id);
    if (!t) throw new NotFoundError('Trial not found.');
    return t;
  }

  trials(filter: { suggestionId?: number; limit?: number } = {}): Trial[] {
    return this.store.listTrials(filter);
  }

  // -------------------------------------------------------------------------
  // The estimate and the confirmation (spec section 6.20, item 29)

  private variants(t: TrialRow): { variant: TrialVariant; model: string }[] {
    const out: { variant: TrialVariant; model: string }[] = (JSON.parse(t.models_json) as string[]).map((model) => ({ variant: 'agent', model }));
    if (t.compare_today === 1) out.push({ variant: 'today', model: t.today_model ?? this.models().opus });
    return out;
  }

  private bundle(): { allow: string[]; deny: string[] } {
    const row = this.o.db.prepare("SELECT allow_json, deny_json FROM permission_bundles WHERE name = 'trial-safe'").get() as { allow_json: string; deny_json: string } | undefined;
    if (!row) return FALLBACK_BUNDLE;
    try {
      return { allow: JSON.parse(row.allow_json) as string[], deny: JSON.parse(row.deny_json) as string[] };
    } catch {
      return FALLBACK_BUNDLE;
    }
  }

  estimate(id: number): TrialEstimate {
    const t = this.draft(id);
    const est = this.computeEstimate(t);
    this.store.updateTrial(id, { estimate_json: JSON.stringify(est), updated_at: this.now() });
    return est;
  }

  private computeEstimate(t: TrialRow): TrialEstimate {
    const cases = this.store.cases(t.id);
    const variants = this.variants(t);
    const s = this.settings();
    const problems: string[] = [];
    const warnings: string[] = [];
    if (!cases.length) problems.push('The trial has no cases.');
    for (const c of cases) {
      const p = this.projectRow(c.project_id);
      if (!p) problems.push(`Case ${c.position} belongs to a project that ACC no longer knows.`);
      else if (p.has_git !== 1) problems.push(`Case ${c.position} belongs to ${p.name}, which is no longer a git repo.`);
    }
    if (this.executions.size) problems.push('Another trial is running. Wait for it to finish or stop it.');
    if (t.compare_today === 1 && !t.agent_type) warnings.push("ACC does not know which agent type the cases used, so today's way runs Claude Code's own prompt.");
    const runs = cases.length * variants.length;
    const projects = [...new Set(cases.map((c) => c.project_name ?? `project ${c.project_id}`))];
    const actions = [
      `ACC makes ${runs} runs: one for each of the ${cases.length} cases on each of the ${variants.length} variants.`,
      `For each run, ACC copies the case's commit from ${projects.join(' and ')} into a new scratch folder under ${this.o.scratch.root}. The project's own folder stays unchanged.`,
      "For each run, ACC starts a disposable container from the project's image.",
      "Each container mounts only three things: its scratch folder, an empty tmpfs for Claude Code's state, and the gcloud-config volume, which is read-only.",
      'No GitHub, Salesforce, SSH, or Bitbucket credential reaches a run.',
      'The trial-safe bundle and the baseline deny list apply, and every git push is denied.',
      'After each run, the judge model grades it as pass, partial, or fail.',
      'ACC deletes every scratch folder and container when the trial ends, even after a failure.',
    ];
    const ecases: EstimateCase[] = cases.map((c) => {
      const rec = c.usage_record_id
        ? (this.o.db.prepare('SELECT input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens FROM usage_records WHERE id = ?').get(c.usage_record_id) as
            | { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number }
            | undefined)
        : undefined;
      return {
        id: c.id,
        commitSha: c.commit_sha,
        prompt: c.prompt,
        inputTokens: rec?.input_tokens ?? 0,
        outputTokens: rec?.output_tokens ?? 0,
        cacheReadTokens: rec?.cache_read_tokens ?? 0,
        cacheCreationTokens: rec?.cache_creation_tokens ?? 0,
        originalOutputChars: c.original_output?.length ?? 0,
      };
    });
    return estimateTrial({
      trialId: t.id,
      definition: { name: t.name, description: t.description, prompt: t.prompt, tools: t.tools_json },
      cases: ecases,
      variants,
      graderModel: this.models().opus,
      spentTodayUsd: this.spentToday(),
      dailyLimitUsd: s.dailySpendLimitUsd,
      actions,
      warnings,
      problems,
    });
  }

  /** Starts the trial after Dave confirmed the estimate with its plan key. */
  confirm(id: number, planKey: string): Trial {
    if (typeof planKey !== 'string' || !planKey) throw new InvalidInputError('Confirm needs the plan key of the estimate.');
    const t = this.draft(id);
    const est = this.computeEstimate(t);
    if (est.planKey !== planKey) {
      this.store.updateTrial(id, { estimate_json: JSON.stringify(est), updated_at: this.now() });
      throw new ConflictError('The estimate changed since you saw it. Review the new estimate and confirm again.', { estimate: est });
    }
    if (est.problems.length) throw new ConflictError(est.problems[0]!, { estimate: est });
    const now = this.now();
    this.o.db.transaction(() => {
      const insert = this.o.db.prepare("INSERT INTO trial_runs (trial_id, case_id, variant, model, status) VALUES (?, ?, ?, ?, 'pending')");
      for (const c of this.store.cases(id)) for (const v of this.variants(t)) insert.run(id, c.id, v.variant, v.model);
      this.store.updateTrial(id, { status: 'running', estimate_json: JSON.stringify(est), confirmed_plan_key: planKey, confirmed_at: now, started_at: now, updated_at: now, error: null });
    })();
    this.o.bus.publish('trial.updated', { trialId: id, status: 'running' });
    const run = this.execute(id).finally(() => this.executions.delete(id));
    this.executions.set(id, run);
    return this.trial(id);
  }

  /** Stops a running trial. The current run's container goes away, so the run ends at once. */
  async stop(id: number): Promise<Trial> {
    const t = this.store.trialRow(id);
    if (!t) throw new NotFoundError('Trial not found.');
    if (t.status !== 'running') throw new ConflictError(`The trial is ${t.status}.`);
    this.stopRequested.add(id);
    try {
      await this.o.executor.removeForTrial(id);
    } catch (err) {
      this.log('trial stop could not remove containers', { trialId: id, error: errorText(err) });
    }
    await this.executions.get(id);
    return this.trial(id);
  }

  // -------------------------------------------------------------------------
  // Running (spec section 6.20, items 23 to 28 and 30)

  private async execute(id: number): Promise<void> {
    let endStatus: 'done' | 'failed' | 'stopped' = 'done';
    let error: string | null = null;
    try {
      const trial = this.store.trialRow(id)!;
      const s = this.settings();
      const bundle = this.bundle();
      const cases = new Map(this.store.cases(id).map((c) => [c.id, c]));
      for (const run of this.store.runs(id)) {
        if (run.status !== 'pending') continue;
        if (this.stopRequested.has(id)) {
          endStatus = 'stopped';
          break;
        }
        const spent = this.spentToday();
        if (spent >= s.dailySpendLimitUsd) {
          endStatus = 'failed';
          error = `Trials reached today's spend limit of ${money(s.dailySpendLimitUsd)}, so ACC stopped the trial.`;
          break;
        }
        await this.runOne(trial, cases.get(run.case_id)!, run, bundle, s, s.dailySpendLimitUsd - spent);
        this.finishResults(id);
        this.o.bus.publish('trial.updated', { trialId: id, status: 'running' });
      }
      if (this.stopRequested.has(id)) endStatus = 'stopped';
    } catch (err) {
      endStatus = 'failed';
      error = errorText(err);
      this.log('trial failed', { trialId: id, error });
    } finally {
      const now = this.now();
      this.o.db.prepare("UPDATE trial_runs SET status = 'skipped', finished_at = ? WHERE trial_id = ? AND status IN ('pending', 'running')").run(now, id);
      const graded = this.finishResults(id);
      if (endStatus === 'done' && !graded) {
        endStatus = 'failed';
        error = 'No run finished with a grade, so the trial has no results.';
      }
      this.store.updateTrial(id, { status: endStatus, error, finished_at: now, updated_at: now });
      this.stopRequested.delete(id);
      await this.cleanup(id);
      this.o.bus.publish('trial.updated', { trialId: id, status: endStatus });
      const sid = this.store.trialRow(id)?.suggestion_id;
      if (sid) {
        const sug = this.store.suggestion(sid);
        if (sug) this.o.bus.publish('suggestion.updated', { suggestion: sug });
      }
    }
  }

  private async runOne(trial: TrialRow, c: CaseRow, run: RunRow, bundle: { allow: string[]; deny: string[] }, s: TrialSettingsValue, budget: number): Promise<void> {
    const project = this.projectRow(c.project_id);
    const dir = this.o.scratch.dirFor(trial.id, run.id);
    const t0 = this.now();
    this.store.updateRun(run.id, { status: 'running', scratch_dir: dir, started_at: t0 });
    this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'running', grade: null });
    const fail = (message: string) => {
      this.store.updateRun(run.id, { status: 'failed', error: message, grade: 'fail', grade_reason: `The run did not finish: ${message}`, finished_at: this.now() });
    };
    if (!project) {
      fail('The project is gone.');
      this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'failed', grade: 'fail' });
      return;
    }
    let changes: { files: string[]; diff: string } = { files: [], diff: '' };
    let outcome: Awaited<ReturnType<TrialRunExecutor['run']>> | null = null;
    try {
      await this.o.scratch.create(project.container_path, c.commit_sha, dir);
      outcome = await this.o.executor.run({
        trialId: trial.id,
        runId: run.id,
        project: { id: project.id, providerJson: project.provider_json },
        variant: run.variant,
        model: run.model,
        agent: run.variant === 'agent' ? { name: trial.name, description: trial.description, prompt: trial.prompt, tools: trial.tools_json ? (JSON.parse(trial.tools_json) as string[]) : null } : null,
        todayAgentType: run.variant === 'today' && trial.agent_type && BUILT_IN_AGENTS.has(trial.agent_type) ? trial.agent_type : null,
        prompt: c.prompt,
        scratchDir: dir,
        bundle,
        maxTurns: s.maxTurns,
        timeoutMs: s.runTimeoutMinutes * 60_000,
        maxBudgetUsd: Math.max(0.01, budget),
      });
      try {
        changes = await this.o.scratch.changes(dir);
      } catch (err) {
        this.log('trial changes could not be read', { runId: run.id, error: errorText(err) });
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      try {
        this.o.scratch.remove(dir);
        this.store.updateRun(run.id, { cleaned_at: this.now() });
      } catch (err) {
        this.log('trial scratch could not be removed', { runId: run.id, error: errorText(err) });
      }
    }
    if (!outcome) {
      this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'failed', grade: 'fail' });
      return;
    }
    const cost = this.recordAccCall('trial_run', {
      projectId: project.id,
      model: run.model,
      inputTokens: outcome.inputTokens,
      outputTokens: outcome.outputTokens,
      cacheReadTokens: outcome.cacheReadTokens,
      cacheCreationTokens: outcome.cacheCreationTokens,
      costUsd: outcome.costUsd,
      durationMs: outcome.durationMs,
    });
    this.store.updateRun(run.id, {
      status: outcome.status,
      container_name: outcome.containerName,
      input_tokens: outcome.inputTokens,
      output_tokens: outcome.outputTokens,
      cache_read_tokens: outcome.cacheReadTokens,
      cache_creation_tokens: outcome.cacheCreationTokens,
      total_tokens: outcome.totalTokens,
      cost_usd: cost,
      duration_ms: outcome.durationMs,
      num_turns: outcome.numTurns,
      result_subtype: outcome.resultSubtype,
      output_text: outcome.outputText?.slice(0, 50_000) ?? null,
      changed_files_json: JSON.stringify(changes.files),
      denied_json: JSON.stringify(outcome.denied),
      error: outcome.error,
      finished_at: this.now(),
    });
    if (outcome.status === 'failed') {
      // A run that did not finish fails without a grading call.
      this.store.updateRun(run.id, { grade: 'fail', grade_reason: `The run did not finish: ${outcome.error ?? outcome.resultSubtype ?? 'unknown error'}` });
      this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'failed', grade: 'fail' });
      return;
    }
    const g0 = Date.now();
    try {
      const g = await this.o.grader.grade({
        agent: { name: trial.name, description: trial.description, prompt: trial.prompt },
        prompt: c.prompt,
        originalOutput: c.original_output,
        leadNext: c.lead_next,
        originalOutcome: c.original_outcome,
        run: {
          model: run.model,
          output: outcome.outputText,
          resultSubtype: outcome.resultSubtype,
          changedFiles: changes.files,
          diff: changes.diff || null,
          denied: outcome.denied,
          error: outcome.error,
        },
      });
      const gcost = this.recordAccCall('trial_grader', {
        projectId: project.id,
        model: g.model,
        inputTokens: g.inputTokens,
        outputTokens: g.outputTokens,
        cacheReadTokens: g.cacheReadTokens,
        cacheCreationTokens: g.cacheCreationTokens,
        durationMs: Date.now() - g0,
      });
      this.store.updateRun(run.id, { grade: g.grade, grade_reason: g.reason, grade_model: g.model, grade_cost_usd: gcost });
      this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'done', grade: g.grade });
    } catch (err) {
      this.store.updateRun(run.id, { error: `Grading failed: ${errorText(err)}` });
      this.o.bus.publish('trial.run', { trialId: trial.id, runId: run.id, status: 'done', grade: null });
    }
  }

  /** Recomputes the results table, the recommendation, and the pass decision. Returns how many runs have a grade. */
  private finishResults(id: number): number {
    const t = this.store.trialRow(id);
    if (!t) return 0;
    const runs = this.store.runs(id).map(toRun);
    const rows: TrialResultRow[] = resultsTable(runs, this.variants(t), this.models());
    const rec = recommend(rows);
    const verdict = trialPassed(rows, rec, this.settings().minPassRate);
    rec.reason.push(verdict.reason);
    const graded = runs.filter((r) => r.grade !== null).length;
    this.store.updateTrial(id, { results_json: JSON.stringify(rows), recommendation_json: JSON.stringify(rec), passed: graded ? (verdict.passed ? 1 : 0) : null, updated_at: this.now() });
    return graded;
  }

  private async cleanup(id: number): Promise<void> {
    let ok = true;
    try {
      this.o.scratch.removeTrial(id);
    } catch (err) {
      ok = false;
      this.log('trial scratch cleanup failed', { trialId: id, error: errorText(err) });
    }
    try {
      await this.o.executor.removeForTrial(id);
    } catch (err) {
      ok = false;
      this.log('trial container cleanup failed', { trialId: id, error: errorText(err) });
    }
    if (ok) this.store.updateTrial(id, { cleaned_at: this.now() });
  }

  /** The results row of a model in a finished trial, for Apply and the live comparison. */
  resultRow(trialId: number, model: string): TrialResultRow | null {
    const t = this.store.trial(trialId);
    return t?.results.find((r) => r.variant === 'agent' && r.model === model) ?? null;
  }

  label(model: string): string {
    return modelLabel(model, this.models());
  }

  /** A stable hash for plan keys. */
  static hash(material: unknown): string {
    return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
  }
}
