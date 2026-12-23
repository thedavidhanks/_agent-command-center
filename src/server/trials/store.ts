// SQLite access for suggestions, trials, and adopted agents (spec section
// 6.20, items 14 to 32). Migration 010 creates the tables.
import type { Db } from '../db/index.js';
import type {
  AgentSuggestion,
  SuggestionEvidence,
  Trial,
  TrialCase,
  TrialEstimate,
  TrialRecommendation,
  TrialResultRow,
  TrialRun,
  TrialStatus,
} from '../../shared/trials.js';

function json<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export interface SuggestionRow {
  id: number;
  advisor_run_id: number | null;
  kind: 'new_agent' | 'model_change';
  status: 'open' | 'applied' | 'dismissed';
  name: string;
  description: string;
  tools_json: string | null;
  model: string | null;
  prompt: string;
  target_agent_type: string | null;
  current_model: string | null;
  source_agent_type: string | null;
  source_model: string | null;
  rationale: string | null;
  evidence_json: string;
  example_usage_ids_json: string;
  dedupe_key: string | null;
  dismiss_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface TrialRow {
  id: number;
  suggestion_id: number | null;
  name: string;
  description: string;
  tools_json: string | null;
  prompt: string;
  agent_type: string | null;
  models_json: string;
  compare_today: number;
  today_model: string | null;
  status: TrialStatus;
  estimate_json: string | null;
  confirmed_plan_key: string | null;
  confirmed_at: string | null;
  results_json: string | null;
  recommendation_json: string | null;
  passed: number | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  cleaned_at: string | null;
}

export interface CaseRow {
  id: number;
  trial_id: number;
  position: number;
  usage_record_id: number | null;
  project_id: number;
  project_name?: string | null;
  commit_sha: string;
  prompt: string;
  original_agent_type: string | null;
  original_model: string | null;
  original_output: string | null;
  lead_next: string | null;
  original_outcome: string | null;
  original_cost_usd: number | null;
  original_tokens: number | null;
  original_duration_ms: number | null;
}

export interface RunRow {
  id: number;
  trial_id: number;
  case_id: number;
  variant: 'agent' | 'today';
  model: string;
  status: TrialRun['status'];
  scratch_dir: string | null;
  container_name: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  num_turns: number | null;
  result_subtype: string | null;
  output_text: string | null;
  changed_files_json: string;
  denied_json: string;
  grade: TrialRun['grade'];
  grade_reason: string | null;
  grade_model: string | null;
  grade_cost_usd: number | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  cleaned_at: string | null;
}

const EMPTY_EVIDENCE: SuggestionEvidence = { agentType: null, model: null, count: 0, medianCostUsd: null, medianDurationMs: null, medianTokens: null, projects: 0, sentences: [] };

export class TrialStore {
  constructor(private readonly db: Db) {}

  suggestionRow(id: number): SuggestionRow | undefined {
    return this.db.prepare('SELECT * FROM agent_suggestions WHERE id = ?').get(id) as SuggestionRow | undefined;
  }

  suggestion(id: number): AgentSuggestion | null {
    const r = this.suggestionRow(id);
    return r ? this.toSuggestion(r) : null;
  }

  listSuggestions(statuses?: string[]): AgentSuggestion[] {
    const rows = (
      statuses?.length
        ? this.db.prepare(`SELECT * FROM agent_suggestions WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at DESC, id DESC`).all(...statuses)
        : this.db.prepare('SELECT * FROM agent_suggestions ORDER BY created_at DESC, id DESC').all()
    ) as SuggestionRow[];
    return rows.map((r) => this.toSuggestion(r));
  }

  latestTrialFor(suggestionId: number): TrialRow | undefined {
    return this.db.prepare('SELECT * FROM trials WHERE suggestion_id = ? ORDER BY id DESC LIMIT 1').get(suggestionId) as TrialRow | undefined;
  }

  /** The newest finished trial of the suggestion that passed, if any. */
  passedTrialFor(suggestionId: number): TrialRow | undefined {
    return this.db.prepare("SELECT * FROM trials WHERE suggestion_id = ? AND status = 'done' AND passed = 1 ORDER BY id DESC LIMIT 1").get(suggestionId) as TrialRow | undefined;
  }

  toSuggestion(r: SuggestionRow): AgentSuggestion {
    const latest = this.latestTrialFor(r.id);
    return {
      id: r.id,
      advisorRunId: r.advisor_run_id,
      kind: r.kind,
      status: r.status,
      name: r.name,
      description: r.description,
      tools: json<string[] | null>(r.tools_json, null),
      model: r.model,
      prompt: r.prompt,
      targetAgentType: r.target_agent_type,
      currentModel: r.current_model,
      sourceAgentType: r.source_agent_type,
      sourceModel: r.source_model,
      rationale: r.rationale,
      evidence: { ...EMPTY_EVIDENCE, ...json<Partial<SuggestionEvidence>>(r.evidence_json, {}) },
      exampleUsageIds: json<number[]>(r.example_usage_ids_json, []),
      dismissReason: r.dismiss_reason,
      latestTrial: latest ? { id: latest.id, status: latest.status, passed: latest.passed === null ? null : latest.passed === 1 } : null,
      trialPassed: Boolean(this.passedTrialFor(r.id)),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  trialRow(id: number): TrialRow | undefined {
    return this.db.prepare('SELECT * FROM trials WHERE id = ?').get(id) as TrialRow | undefined;
  }

  cases(trialId: number): CaseRow[] {
    return this.db
      .prepare('SELECT c.*, p.name AS project_name FROM trial_cases c LEFT JOIN projects p ON p.id = c.project_id WHERE c.trial_id = ? ORDER BY c.position, c.id')
      .all(trialId) as CaseRow[];
  }

  runs(trialId: number): RunRow[] {
    return this.db.prepare('SELECT * FROM trial_runs WHERE trial_id = ? ORDER BY id').all(trialId) as RunRow[];
  }

  runRow(id: number): RunRow | undefined {
    return this.db.prepare('SELECT * FROM trial_runs WHERE id = ?').get(id) as RunRow | undefined;
  }

  updateRun(id: number, patch: Partial<Omit<RunRow, 'id' | 'trial_id' | 'case_id'>>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.prepare(`UPDATE trial_runs SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
  }

  updateTrial(id: number, patch: Partial<Omit<TrialRow, 'id'>>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.prepare(`UPDATE trials SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
  }

  trial(id: number): Trial | null {
    const r = this.trialRow(id);
    if (!r) return null;
    return {
      id: r.id,
      suggestionId: r.suggestion_id,
      name: r.name,
      description: r.description,
      prompt: r.prompt,
      tools: json<string[] | null>(r.tools_json, null),
      agentType: r.agent_type,
      models: json<string[]>(r.models_json, []),
      compareToday: r.compare_today === 1,
      todayModel: r.today_model,
      status: r.status,
      estimate: json<TrialEstimate | null>(r.estimate_json, null),
      confirmedAt: r.confirmed_at,
      results: json<TrialResultRow[]>(r.results_json, []),
      recommendation: json<TrialRecommendation | null>(r.recommendation_json, null),
      passed: r.passed === null ? null : r.passed === 1,
      error: r.error,
      cases: this.cases(id).map(toCase),
      runs: this.runs(id).map(toRun),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      cleanedAt: r.cleaned_at,
    };
  }

  listTrials(filter: { suggestionId?: number; limit?: number } = {}): Trial[] {
    const rows = (
      filter.suggestionId !== undefined
        ? this.db.prepare('SELECT id FROM trials WHERE suggestion_id = ? ORDER BY id DESC LIMIT ?').all(filter.suggestionId, filter.limit ?? 100)
        : this.db.prepare('SELECT id FROM trials ORDER BY id DESC LIMIT ?').all(filter.limit ?? 100)
    ) as { id: number }[];
    return rows.map((r) => this.trial(r.id)!);
  }
}

export function toCase(c: CaseRow): TrialCase {
  return {
    id: c.id,
    position: c.position,
    usageRecordId: c.usage_record_id,
    projectId: c.project_id,
    projectName: c.project_name ?? null,
    commitSha: c.commit_sha,
    prompt: c.prompt,
    originalAgentType: c.original_agent_type,
    originalModel: c.original_model,
    originalOutput: c.original_output,
    leadNext: c.lead_next,
    originalOutcome: c.original_outcome,
    originalCostUsd: c.original_cost_usd,
    originalTokens: c.original_tokens,
    originalDurationMs: c.original_duration_ms,
  };
}

export function toRun(r: RunRow): TrialRun {
  return {
    id: r.id,
    caseId: r.case_id,
    variant: r.variant,
    model: r.model,
    status: r.status,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    totalTokens: r.total_tokens,
    costUsd: r.cost_usd,
    durationMs: r.duration_ms,
    numTurns: r.num_turns,
    resultSubtype: r.result_subtype,
    outputText: r.output_text,
    changedFiles: json<string[]>(r.changed_files_json, []),
    denied: json<TrialRun['denied']>(r.denied_json, []),
    grade: r.grade,
    gradeReason: r.grade_reason,
    gradeCostUsd: r.grade_cost_usd,
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}
