// Apply and the adopted agents' live numbers (spec section 6.20, items 19,
// 31, and 32). Milestone M14.
//
// 1. Apply works only after a trial of the suggestion passed (item 18).
// 2. Apply has three destinations. Each shows a preview first, and Apply
//    needs the preview's plan key. A stale plan key gets a 409 with the new
//    preview.
//    a. "project_agent" adds the agent to one project's ACC project agents
//       (milestone M12). ACC changes only its own database.
//    b. "catalog" adds the agent to ACC's catalog as an approved item with
//       the key "acc/agent/<name>". Project creation writes it as
//       `.claude/agents/<name>.md` in a new project.
//    c. "plugin_task" creates a task in the repo of the plugin that should
//       own the agent, through M12's plugin-task offer. ACC never edits the
//       plugin's files itself.
// 3. After adoption, the Review page shows the live time, cost, and pass
//    signals next to the trial's numbers. A live call passes when the lead
//    used its result without a rerun or a correction (item 12.4). A failed
//    call counts as a miss.
// 4. When an adopted agent has enough live calls with a known outcome and its
//    live pass rate falls more than 10 points below its trial pass rate, ACC
//    raises one M12 finding (item 32). For a project agent on a cheaper
//    model, the finding proposes the next stronger model.
import type { EventBus } from '../../shared/events.js';
import type { AdoptedAgent, AdoptionDestination, AdoptionPreview } from '../../shared/trials.js';
import type { ProposedChange } from '../../shared/review.js';
import type { Clock } from '../alerts/clock.js';
import type { CatalogService } from '../catalog/service.js';
import { accAgentFile } from '../creation/selection.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import { listProjectAgents, upsertProjectAgent } from '../review/project-agents.js';
import type { TaskOfferPort } from '../review/proposals.js';
import type { ReviewService } from '../review/service.js';
import { median } from '../usage/service.js';
import { duration, money, TrialService } from './service.js';
import type { TrialRow } from './store.js';

export interface AdoptionOptions {
  db: Db;
  bus: EventBus;
  clock: Clock;
  trials: TrialService;
  review: ReviewService | null;
  catalog: CatalogService | null;
  tasks: TaskOfferPort | null;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface AdoptionInput {
  destination: AdoptionDestination;
  projectId?: number | null;
  /** For "plugin_task": the plugin's catalog key or name. */
  pluginRef?: string | null;
  /** Defaults to the trial's recommended model. */
  model?: string | null;
}

/** How far the live pass rate may fall below the trial's before ACC raises a finding. */
export const DRIFT_TOLERANCE = 0.1;

const DESTINATIONS = new Set<AdoptionDestination>(['project_agent', 'catalog', 'plugin_task']);

interface Plan {
  preview: AdoptionPreview;
  trial: TrialRow | null;
  run: (now: string) => Promise<{ targetRef: string; taskId: number | null; projectId: number | null }>;
}

interface AdoptedRow {
  id: number;
  suggestion_id: number | null;
  trial_id: number | null;
  destination: AdoptionDestination;
  project_id: number | null;
  project_name: string | null;
  agent_name: string;
  model: string | null;
  target_ref: string | null;
  task_id: number | null;
  trial_pass_rate: number | null;
  trial_median_cost_usd: number | null;
  trial_median_duration_ms: number | null;
  trial_median_tokens: number | null;
  finding_id: number | null;
  adopted_at: string;
}

interface LiveRow {
  project_id: number | null;
  status: string | null;
  outcome: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number | null;
}

function pct(n: number | null): string {
  return n === null ? 'an unknown share' : `${Math.round(n * 100)}%`;
}

function clip(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n - 1)}…`;
}

export class AdoptionService {
  private unsubscribe: (() => void) | null = null;
  private checking: Promise<void> | null = null;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: AdoptionOptions) {
    this.log = o.log ?? (() => {});
  }

  private now(): string {
    return this.o.clock.now().toISOString();
  }

  connect(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.o.bus.subscribe((e) => {
      if (e.type === 'usage.outcomes' && e.data.records.length) this.checkSoon();
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async settled(): Promise<void> {
    while (this.checking) await this.checking;
  }

  private checkSoon(): void {
    if (this.checking) return;
    this.checking = Promise.resolve()
      .then(() => {
        this.check();
      })
      .catch((err) => this.log('adoption check failed', { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        this.checking = null;
      });
  }

  // -------------------------------------------------------------------------
  // Apply (spec section 6.20, item 19)

  async preview(suggestionId: number, input: AdoptionInput): Promise<AdoptionPreview> {
    return (await this.plan(suggestionId, input)).preview;
  }

  async apply(suggestionId: number, input: AdoptionInput & { planKey: string }): Promise<{ adoption: AdoptedAgent; preview: AdoptionPreview }> {
    if (typeof input.planKey !== 'string' || !input.planKey) throw new InvalidInputError('Apply needs the plan key of the preview.');
    const plan = await this.plan(suggestionId, input);
    if (plan.preview.problems.length) throw new ConflictError(plan.preview.problems[0]!, { preview: plan.preview });
    if (plan.preview.planKey !== input.planKey) throw new ConflictError('The change is out of date. Review the new preview and apply again.', { preview: plan.preview });
    const now = this.now();
    const done = await plan.run(now);
    const trial = plan.trial!;
    const row = plan.preview.model ? this.o.trials.resultRow(trial.id, plan.preview.model) : null;
    const id = Number(
      this.o.db
        .prepare(
          `INSERT INTO adopted_agents (suggestion_id, trial_id, destination, project_id, agent_name, model, target_ref, task_id, trial_pass_rate,
             trial_median_cost_usd, trial_median_duration_ms, trial_median_tokens, adopted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          suggestionId,
          trial.id,
          input.destination,
          done.projectId,
          plan.preview.name,
          plan.preview.model,
          done.targetRef,
          done.taskId,
          row?.passRate ?? null,
          row?.medianCostUsd ?? null,
          row?.medianDurationMs ?? null,
          row?.medianTokens ?? null,
          now,
        ).lastInsertRowid,
    );
    this.o.db.prepare("UPDATE agent_suggestions SET status = 'applied', updated_at = ? WHERE id = ?").run(now, suggestionId);
    const suggestion = this.o.trials.store.suggestion(suggestionId);
    if (suggestion) this.o.bus.publish('suggestion.updated', { suggestion });
    this.o.bus.publish('adoption.updated', { adoptionId: id, findingId: null });
    return { adoption: this.adoption(id), preview: plan.preview };
  }

  private async plan(suggestionId: number, input: AdoptionInput): Promise<Plan> {
    const s = this.o.trials.store.suggestion(suggestionId);
    if (!s) throw new NotFoundError('Suggestion not found.');
    if (!input || !DESTINATIONS.has(input.destination)) throw new InvalidInputError('The destination must be project_agent, catalog, or plugin_task.');
    const problems: string[] = [];
    const warnings: string[] = [];
    const description: string[] = [];
    const trial = this.o.trials.store.passedTrialFor(suggestionId) ?? null;
    if (s.status === 'dismissed') problems.push('The suggestion is dismissed. Reopen it first.');
    if (!trial) problems.push('No trial of this suggestion has passed yet. Apply needs a passed trial (spec section 6.20, item 18).');
    if (s.status === 'applied') warnings.push('Dave already applied this suggestion once. Applying it again adds it to another place.');
    const rec = trial?.recommendation_json ? (JSON.parse(trial.recommendation_json) as { model: string | null }) : null;
    const model = input.model?.trim() || rec?.model || s.model;
    const name = trial?.name ?? s.name;
    if (trial && model) {
      const row = this.o.trials.resultRow(trial.id, model);
      if (!row) problems.push(`The trial did not try ${model}.`);
      else if (rec?.model && model !== rec.model) warnings.push(`The trial recommended ${this.o.trials.label(rec.model)}, but this applies ${this.o.trials.label(model)}.`);
      if (row) description.push(`In trial ${trial.id}, ${row.label} passed ${pct(row.passRate)} of the cases at a median cost of ${money(row.medianCostUsd)} and a median time of ${duration(row.medianDurationMs)}.`);
    }
    if (s.kind === 'model_change' && s.targetAgentType && s.targetAgentType !== name) {
      warnings.push(`Claude Code's own ${s.targetAgentType} agent stays as it is. ACC adds a separate agent named ${name}, and the lead must pick it by that name.`);
    }
    const def = {
      description: trial?.description ?? s.description,
      prompt: trial?.prompt ?? s.prompt,
      tools: trial?.tools_json ? (JSON.parse(trial.tools_json) as string[]) : s.tools,
      model: model ?? null,
      suggestionId,
      trialId: trial?.id ?? null,
    };
    const after = accAgentFile(name, def);
    let before: string | null = null;
    let projectId: number | null = null;
    let taskOffer: AdoptionPreview['taskOffer'] = null;
    let run: Plan['run'];

    if (input.destination === 'project_agent') {
      projectId = input.projectId ?? null;
      const project = projectId ? (this.o.db.prepare('SELECT id, name FROM projects WHERE id = ?').get(projectId) as { id: number; name: string } | undefined) : undefined;
      if (!project) problems.push('Pick the project that gets the agent.');
      const existing = project ? listProjectAgents(this.o.db, project.id).find((a) => a.kind === 'agent' && a.name === name) : undefined;
      if (existing) {
        before = accAgentFile(name, { description: existing.description, prompt: existing.prompt, tools: existing.tools, model: existing.model, suggestionId: null, trialId: null });
        warnings.push(`The project already has an ACC agent named ${name}. Apply replaces it.`);
      }
      const where = project?.name ?? 'the project';
      description.unshift(
        `ACC adds the agent ${name} to the ACC project agents of ${where}.`,
        `Every new ACC session in ${where} can use it${model ? ` on ${this.o.trials.label(model)}` : ''}.`,
        "ACC changes only its own database. The project's repo stays unchanged.",
      );
      run = async (now) => {
        const a = upsertProjectAgent(this.o.db, project!.id, { kind: 'agent', name, description: def.description, prompt: def.prompt, tools: def.tools, model: def.model, source: 'suggestion', findingId: null }, now);
        return { targetRef: `project_agents:${a.id}`, taskId: null, projectId: project!.id };
      };
    } else if (input.destination === 'catalog') {
      const key = `acc/agent/${name}`;
      if (!this.o.catalog) problems.push('The catalog is not available.');
      const existing = this.o.catalog?.store.getByKey(key) ?? null;
      if (existing?.details.accAgent) {
        before = accAgentFile(name, existing.details.accAgent);
        warnings.push(`The catalog already has an ACC agent named ${name}. Apply replaces it.`);
      }
      const clash = this.o.catalog?.store.list({ kind: 'agent', includeMissing: false }).find((i) => i.name === name && i.key !== key);
      if (clash) warnings.push(`The catalog also has the agent ${clash.key} with the same name. A new project should pick only one of them.`);
      description.unshift(
        `ACC adds the agent ${name} to its catalog as an approved item with the key ${key}.`,
        `A project that Dave creates with this agent selected gets the file .claude/agents/${name}.md.`,
        'No existing repo changes.',
      );
      run = async (now) => {
        this.o.catalog!.store.putAccItem({ kind: 'agent', key, name, description: def.description, details: { model: def.model, accAgent: def } }, now);
        return { targetRef: `catalog:${key}`, taskId: null, projectId: null };
      };
    } else {
      const ref = input.pluginRef?.trim() ?? '';
      const target = ref && this.o.review ? this.o.review.applier.pluginTarget(ref) : null;
      if (!ref) problems.push('Pick the plugin that should own the agent.');
      else if (!target) problems.push(`ACC found no plugin in its catalog for "${ref}".`);
      else if (!target.project) problems.push(`The source repo of plugin ${target.pluginKey} is not a project in the workspace. Add the agent to the plugin by hand.`);
      if (!this.o.tasks) problems.push('Tasks are not available.');
      let taskPlanKey: string | null = null;
      const task = {
        name: clip(`Add the ${name} agent to plugin ${target?.pluginKey ?? ref}`, 120),
        description: [
          `An ACC agent trial found that this agent works well${model ? ` on ${model}` : ''}.`,
          ...description,
          '',
          `Add it to the plugin as agents/${name}.md with this content:`,
          '',
          after,
        ].join('\n'),
      };
      if (target?.project && this.o.tasks) {
        try {
          const tp = await this.o.tasks.preview(target.project.id, task);
          taskPlanKey = tp.planKey;
          problems.push(...tp.problems.map((x) => `The task can't start: ${x}`));
          taskOffer = { projectId: target.project.id, projectName: target.project.name, pluginKey: target.pluginKey, task, taskPreview: tp };
        } catch (err) {
          problems.push(`ACC could not preview the task: ${err instanceof Error ? err.message : String(err)}`);
        }
        projectId = target.project.id;
      }
      description.unshift(
        `ACC creates a task in ${target?.project?.name ?? 'the plugin repo'}, the repo of plugin ${target?.pluginKey ?? ref}, to add the agent ${name}.`,
        "The task gets its own branch and worktree. ACC does not edit the plugin's files itself.",
      );
      run = async () => {
        const created = await this.o.tasks!.create(target!.project!.id, { ...task, planKey: taskPlanKey! });
        return { targetRef: `task:${created.id}`, taskId: created.id, projectId: target!.project!.id };
      };
    }

    const material = {
      suggestionId,
      destination: input.destination,
      projectId,
      name,
      model,
      before,
      after,
      trialId: trial?.id ?? null,
      taskPlanKey: (taskOffer?.taskPreview as { planKey?: string } | undefined)?.planKey ?? null,
      problems,
    };
    return {
      trial,
      run,
      preview: {
        suggestionId,
        destination: input.destination,
        projectId,
        name,
        model: model ?? null,
        description,
        before,
        after,
        taskOffer,
        warnings,
        problems,
        planKey: TrialService.hash(material),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Live numbers (spec section 6.20, items 31 and 32)

  private row(id: number): AdoptedRow | undefined {
    return this.o.db.prepare('SELECT a.*, p.name AS project_name FROM adopted_agents a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?').get(id) as AdoptedRow | undefined;
  }

  adoption(id: number): AdoptedAgent {
    const r = this.row(id);
    if (!r) throw new NotFoundError('Adopted agent not found.');
    return this.toAdopted(r);
  }

  list(): AdoptedAgent[] {
    const rows = this.o.db.prepare('SELECT a.*, p.name AS project_name FROM adopted_agents a LEFT JOIN projects p ON p.id = a.project_id ORDER BY a.adopted_at DESC, a.id DESC').all() as AdoptedRow[];
    return rows.map((r) => this.toAdopted(r));
  }

  /** Helper calls of the adopted agent since its adoption. A plugin agent may carry a "plugin:" prefix. */
  private liveRows(r: AdoptedRow): LiveRow[] {
    const params: unknown[] = [r.agent_name, `%:${r.agent_name}`, r.adopted_at];
    let where = "kind = 'helper' AND (agent_type = ? OR agent_type LIKE ?) AND created_at >= ?";
    if (r.destination === 'project_agent' && r.project_id !== null) {
      where += ' AND project_id = ?';
      params.push(r.project_id);
    }
    return this.o.db.prepare(`SELECT project_id, status, outcome, cost_usd, duration_ms, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens FROM usage_records WHERE ${where}`).all(...params) as LiveRow[];
  }

  private toAdopted(r: AdoptedRow): AdoptedAgent {
    const rows = this.liveRows(r);
    const known = rows.filter((x) => x.outcome !== null || x.status === 'failed');
    const passes = known.filter((x) => x.outcome === 'used' && x.status !== 'failed').length;
    const live = {
      calls: rows.length,
      withOutcome: known.length,
      passRate: known.length ? passes / known.length : null,
      medianCostUsd: median(rows.map((x) => x.cost_usd ?? NaN)),
      medianDurationMs: median(rows.map((x) => x.duration_ms ?? NaN)),
      medianTokens: median(rows.map((x) => x.total_tokens ?? x.input_tokens + x.output_tokens + x.cache_read_tokens + x.cache_creation_tokens)),
    };
    const trial = { passRate: r.trial_pass_rate, medianCostUsd: r.trial_median_cost_usd, medianDurationMs: r.trial_median_duration_ms, medianTokens: r.trial_median_tokens };
    const min = this.o.trials.settings().adoptionMinCalls;
    let comparison: string;
    if (!rows.length) comparison = `No live call of ${r.agent_name} has been recorded since Dave adopted it.`;
    else if (known.length < min) comparison = `${r.agent_name} has ${known.length} live calls with a known outcome, and ACC compares it with its trial after ${min}.`;
    else
      comparison =
        `Live, ${r.agent_name} passed ${pct(live.passRate)} of ${known.length} calls at a median cost of ${money(live.medianCostUsd)} and a median time of ${duration(live.medianDurationMs)}. ` +
        `In its trial it passed ${pct(trial.passRate)} at a median cost of ${money(trial.medianCostUsd)} and a median time of ${duration(trial.medianDurationMs)}.`;
    return {
      id: r.id,
      suggestionId: r.suggestion_id,
      trialId: r.trial_id,
      destination: r.destination,
      projectId: r.project_id,
      projectName: r.project_name,
      agentName: r.agent_name,
      model: r.model,
      targetRef: r.target_ref,
      adoptedAt: r.adopted_at,
      trial,
      live,
      comparison,
      findingId: r.finding_id,
    };
  }

  /** Raises one finding for each adopted agent whose live pass rate fell below its trial (item 32). Returns how many. */
  check(): number {
    if (!this.o.review) return 0;
    const min = this.o.trials.settings().adoptionMinCalls;
    const rows = this.o.db.prepare('SELECT a.*, p.name AS project_name FROM adopted_agents a LEFT JOIN projects p ON p.id = a.project_id WHERE a.finding_id IS NULL AND a.trial_pass_rate IS NOT NULL').all() as AdoptedRow[];
    let raised = 0;
    for (const r of rows) {
      const a = this.toAdopted(r);
      if (a.live.withOutcome < min || a.live.passRate === null || a.trial.passRate === null) continue;
      if (a.live.passRate >= a.trial.passRate - DRIFT_TOLERANCE) continue;
      const projectId = r.project_id ?? mostCommon(this.liveRows(r).map((x) => x.project_id));
      if (projectId === null) continue;
      const finding = this.o.review.raiseFinding({
        projectId,
        conversationId: null,
        taskId: null,
        source: 'adoption',
        summary: `The adopted agent ${r.agent_name} passed ${pct(a.live.passRate)} of ${a.live.withOutcome} live calls, below the ${pct(a.trial.passRate)} that it reached in its trial.`,
        reason: a.comparison,
        evidence: [],
        cause: null,
        proposal: this.strongerModel(r),
        dedupeKey: `adoption:${r.id}`,
      });
      if (!finding) continue;
      this.o.db.prepare('UPDATE adopted_agents SET finding_id = ? WHERE id = ?').run(finding.id, r.id);
      this.o.bus.publish('adoption.updated', { adoptionId: r.id, findingId: finding.id });
      raised++;
    }
    return raised;
  }

  /** For a project agent on Haiku or Sonnet, a proposal to move it one model up. */
  private strongerModel(r: AdoptedRow): ProposedChange | null {
    if (r.destination !== 'project_agent' || r.project_id === null || !r.model) return null;
    const m = this.o.trials.models();
    const next = r.model === m.haiku ? m.sonnet : r.model === m.sonnet ? m.opus : null;
    if (!next) return null;
    const agent = listProjectAgents(this.o.db, r.project_id).find((x) => x.kind === 'agent' && x.name === r.agent_name);
    if (!agent) return null;
    return {
      kind: 'project_agent',
      summary: `Run the agent ${r.agent_name} in ${r.project_name ?? 'the project'} on ${this.o.trials.label(next)} instead of ${this.o.trials.label(r.model)}.`,
      name: agent.name,
      description: agent.description,
      text: agent.prompt,
      tools: agent.tools,
      model: next,
    };
  }
}

function mostCommon(values: (number | null)[]): number | null {
  const counts = new Map<number, number>();
  for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | null = null;
  let n = 0;
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
  return best;
}
