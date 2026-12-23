// The review service (spec sections 6.19 and 6.20, items 1 and 3). It wires
// the sign script, the Went wrong flags, the judge and its schedule, proposed
// changes, and the Review page's data together.
//
// 1. When a conversation goes idle, ACC checks its warning signs.
// 2. A conversation with a sign or a flag gets a judge run 30 minutes after it
//    went idle. The due time lives in review_conversations, so it survives a
//    restart. A tick every 30 seconds runs the due judges, up to the daily limit.
// 3. Findings never enter the "needs you" list. ACC publishes findings.count
//    for the header instead (spec section 6.19, item 25).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type {
  AppliedChange,
  ApplyPreview,
  ApplyResult,
  CheckResult,
  FindingGroup,
  FlaggedConversation,
  JudgeStatus,
  ProposedChange,
  ReviewSettingsValue,
  SignKind,
  WarningSign,
  Finding,
} from '../../shared/review.js';
import type { Clock } from '../alerts/clock.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { Settings } from '../settings.js';
import type { CatalogService } from '../catalog/service.js';
import type { CorrectionClassifier } from './classifier.js';
import type { ConversationJudge, JudgeInput } from './judge.js';
import { loadMessages } from './messages.js';
import { AGENT_NAME, deleteProjectAgent, listProjectAgents, upsertProjectAgent, type ProjectAgent, type ProjectAgentInput } from './project-agents.js';
import { ProposalApplier, type GlobalFiles, type TaskOfferPort } from './proposals.js';
import { estimateCost } from './pricing.js';
import { ReviewSettings } from './settings.js';
import { conversationFacts, detectSigns, isMeasured, type ConversationFacts } from './signs.js';
import { alwaysAllowCandidates, changeEffect, interactionsReport } from './stats.js';
import { OPEN_STATUSES, ReviewStore, type NewFinding } from './store.js';
import { buildTranscript } from './transcript.js';
import type { RuntimeGlobalFilesReader } from './runtime-globals.js';

/** The global files that the judge saw, and which copy they came from (spec section 6.19, item 9.2). */
export interface JudgeGlobalFiles {
  claudeMd: string | null;
  styleExamples: string | null;
  /** A full sentence that names the copy. */
  source: string;
}

export interface ReviewServiceOptions {
  db: Db;
  bus: EventBus;
  settings: Settings;
  clock: Clock;
  classifier: CorrectionClassifier;
  judge: ConversationJudge;
  catalog?: CatalogService | null;
  tasks?: TaskOfferPort | null;
  globalFiles: GlobalFiles;
  /** Reads the runtime's own copies of the global files when the conversation's runtime runs (milestone M18). */
  runtimeGlobalFiles?: RuntimeGlobalFilesReader;
  /** Returns the header counts, so ACC can publish alerts.counts after a change. */
  alertCounts?: () => unknown;
  /** How often the judge scheduler ticks. */
  tickMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const BUSY = new Set(['running', 'waiting']);

export class ReviewService {
  readonly store: ReviewStore;
  readonly reviewSettings: ReviewSettings;
  readonly applier: ProposalApplier;
  private readonly queues = new Map<number, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: ReviewServiceOptions) {
    this.store = new ReviewStore(o.db);
    this.reviewSettings = new ReviewSettings(o.db);
    this.applier = new ProposalApplier({ db: o.db, catalog: o.catalog ?? null, tasks: o.tasks ?? null, globalFiles: o.globalFiles });
    this.log = o.log ?? (() => {});
  }

  private now(): string {
    return this.o.clock.now().toISOString();
  }

  // -------------------------------------------------------------------------
  // Lifecycle

  /** Subscribes to the event bus. The context calls it once. */
  connect(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.o.bus.subscribe((e) => {
      if (e.type === 'conversation.state' && e.data.state === 'idle') this.enqueueCheck(e.data.conversationId);
      if (e.type === 'prompt.answered' && e.data.outcome === 'allowed') {
        const r = this.o.db.prepare('SELECT project_id FROM prompts WHERE id = ?').get(e.data.promptId) as { project_id: number | null } | undefined;
        if (r?.project_id) this.safely(() => this.refreshAlwaysAllow(r.project_id!));
      }
    });
  }

  /**
   * Starts the judge scheduler and catches up after a restart. A judge run
   * that a restart cut off becomes due again. Idle conversations with
   * messages newer than their last check are checked again.
   */
  start(): void {
    const now = this.now();
    this.o.db.prepare("UPDATE review_conversations SET judge_status = 'due', updated_at = ? WHERE judge_status = 'running'").run(now);
    this.o.db.prepare("UPDATE judge_runs SET status = 'failed', error = 'ACC restarted during the run.', finished_at = ? WHERE status = 'running'").run(now);
    const stale = this.o.db
      .prepare(
        `SELECT c.id FROM conversations c LEFT JOIN review_conversations rc ON rc.conversation_id = c.id
         WHERE c.origin != 'outside' AND c.state NOT IN ('running', 'waiting') AND c.last_activity_at IS NOT NULL
           AND (rc.signs_checked_at IS NULL OR rc.signs_checked_at < c.last_activity_at)
         ORDER BY c.last_activity_at DESC LIMIT 200`,
      )
      .all() as { id: number }[];
    for (const { id } of stale) this.enqueueCheck(id);
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? 30_000);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Waits until every queued check and the current tick have finished. Tests use it. */
  async settled(): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const pending = [...this.queues.values(), ...(this.ticking ? [this.ticking] : [])];
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  settings(): ReviewSettingsValue {
    return this.reviewSettings.get();
  }

  updateSettings(patch: Partial<ReviewSettingsValue>): ReviewSettingsValue {
    return this.reviewSettings.update(patch, this.now());
  }

  private safely(fn: () => unknown): void {
    try {
      fn();
    } catch (err) {
      this.log('review: a step failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // -------------------------------------------------------------------------
  // Warning signs (spec section 6.19, items 1 to 5)

  /** Queues a sign check. Checks of one conversation run one at a time. */
  enqueueCheck(conversationId: number, idleAt: string = this.now()): Promise<void> {
    const prev = this.queues.get(conversationId) ?? Promise.resolve();
    const next = prev
      .then(() => this.check(conversationId, idleAt))
      .then(
        () => undefined,
        (err: unknown) => this.log('review: the sign check failed', { conversationId, error: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => {
        if (this.queues.get(conversationId) === next) this.queues.delete(conversationId);
      });
    this.queues.set(conversationId, next);
    return next;
  }

  /** Checks one conversation's signs now and schedules the judge when needed. Returns its signs. */
  async check(conversationId: number, idleAt: string = this.now()): Promise<WarningSign[]> {
    const c = conversationFacts(this.o.db, conversationId);
    if (!c) throw new NotFoundError('Conversation not found.');
    if (!isMeasured(this.o.db, c)) return [];
    if (!this.settings().enabled) return this.store.signsFor(c.id);
    const drafts = await detectSigns(
      {
        db: this.o.db,
        classifier: this.o.classifier,
        recordClassifierUsage: (u) => this.recordUsage('classifier', { ...u, taskId: c.taskId }),
        log: this.log,
      },
      c,
    );
    const now = this.now();
    const signs = this.store.upsertSigns(c, drafts, now);
    this.store.ensureReviewRow(c.id, c.projectId, now);
    const latest = conversationFacts(this.o.db, c.id)!;
    this.store.updateReview(c.id, { signs_checked_at: now, ...(BUSY.has(latest.state) ? {} : { last_idle_at: idleAt }) }, now);
    this.scheduleJudge(c.id);
    this.o.bus.publish('review.signs', { conversationId: c.id, projectId: c.projectId, signs });
    this.refreshAlwaysAllow(c.projectId);
    return signs;
  }

  // -------------------------------------------------------------------------
  // Went wrong (spec section 6.19, items 6 and 7)

  /** Creates a finding with source Dave on one message and marks the conversation for judging. */
  flag(messageId: number, reason: string): Finding {
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (!text) throw new InvalidInputError('Say in a few words what went wrong.');
    if (text.length > 2000) throw new InvalidInputError('The reason is longer than 2,000 characters.');
    const m = this.o.db.prepare('SELECT id, conversation_id FROM messages WHERE id = ?').get(messageId) as { id: number; conversation_id: number } | undefined;
    if (!m) throw new NotFoundError('Message not found.');
    const c = conversationFacts(this.o.db, m.conversation_id)!;
    if (!isMeasured(this.o.db, c)) throw new ConflictError('ACC reviews only the conversations that it ran.');
    const now = this.now();
    const finding = this.store.createFinding(
      {
        projectId: c.projectId,
        conversationId: c.id,
        taskId: c.taskId,
        source: 'dave',
        messageId: m.id,
        reason: text,
        summary: `Dave flagged this message: ${text}`,
        evidence: [m.id],
        proposal: null,
      },
      now,
    );
    this.store.ensureReviewRow(c.id, c.projectId, now);
    this.scheduleJudge(c.id);
    const out = this.store.finding(finding.id)!;
    this.o.bus.publish('finding.created', { finding: out });
    this.publishCount();
    return out;
  }

  // -------------------------------------------------------------------------
  // The judge's schedule (spec section 6.19, item 8)

  /**
   * Sets the judge's due time when the conversation needs a run.
   *
   * 1. A conversation that the judge never saw needs a run when it has a
   *    sign or a flag.
   * 2. A judged conversation needs a run again only for a flag that Dave added
   *    after the last run.
   * 3. The run is due a set time after the conversation last went idle. A
   *    conversation that runs or waits gets its due time when it goes idle.
   */
  scheduleJudge(conversationId: number): void {
    const c = conversationFacts(this.o.db, conversationId);
    if (!c) return;
    const now = this.now();
    const row = this.store.ensureReviewRow(c.id, c.projectId, now);
    if (row.judge_status === 'running') return;
    const flags = this.store.flagsFor(c.id, row.judged_at);
    const needs = row.judged_at ? flags.length > 0 : flags.length > 0 || this.store.signCount(c.id) > 0;
    if (!needs) return;
    if (BUSY.has(c.state)) {
      this.store.updateReview(c.id, { judge_status: 'due', judge_due_at: null }, now);
      return;
    }
    const idle = row.last_idle_at ?? c.lastActivityAt ?? now;
    const due = new Date(Date.parse(idle) + this.settings().judgeDelayMinutes * 60_000).toISOString();
    this.store.updateReview(c.id, { judge_status: 'due', judge_due_at: due, judge_error: null }, now);
  }

  private dayStart(): string {
    const d = new Date(this.o.clock.now());
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }

  runsToday(): number {
    return (this.o.db.prepare('SELECT COUNT(*) AS n FROM judge_runs WHERE started_at >= ?').get(this.dayStart()) as { n: number }).n;
  }

  judgeCostToday(): number {
    return (
      this.o.db
        .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS n FROM usage_records WHERE kind = 'acc_call' AND agent_type = 'judge' AND created_at >= ?")
        .get(this.dayStart()) as { n: number }
    ).n;
  }

  /** Runs every due judge, until the daily limit. Returns the conversations judged. */
  tick(): Promise<number[]> {
    if (this.ticking) return this.ticking.then(() => []);
    let judged: number[] = [];
    const run = (async () => {
      judged = await this.runDue();
    })().finally(() => {
      this.ticking = null;
    });
    this.ticking = run;
    return run.then(() => judged);
  }

  private async runDue(): Promise<number[]> {
    const s = this.settings();
    if (!s.enabled) return [];
    const now = this.now();
    const due = this.o.db
      .prepare("SELECT conversation_id FROM review_conversations WHERE judge_status = 'due' AND judge_due_at IS NOT NULL AND judge_due_at <= ? ORDER BY judge_due_at, conversation_id")
      .all(now) as { conversation_id: number }[];
    const judged: number[] = [];
    for (const { conversation_id: id } of due) {
      if (this.runsToday() >= s.judgeDailyLimit) break;
      const c = conversationFacts(this.o.db, id);
      if (!c || BUSY.has(c.state)) continue;
      await this.runJudge(id);
      judged.push(id);
    }
    return judged;
  }

  /** Runs the judge on one conversation now. It still counts toward the daily limit. */
  /**
   * The global files for the judge (spec section 6.19, item 9.2). When the
   * conversation's runtime still runs, ACC reads that runtime's copies over
   * docker exec. Otherwise it reads the host copies that its own container
   * mounts, and the source sentence says so.
   */
  async globalFilesFor(conversationId: number, projectId: number): Promise<JudgeGlobalFiles> {
    const row = this.o.db.prepare('SELECT runtime_container FROM conversations WHERE id = ?').get(conversationId) as
      | { runtime_container: string | null }
      | undefined;
    const container = row?.runtime_container ?? null;
    const host = { claudeMd: readClip(this.o.globalFiles.claudeMd), styleExamples: readClip(this.o.globalFiles.styleExamples) };
    if (container && this.o.runtimeGlobalFiles) {
      try {
        const r = await withTimeout(this.o.runtimeGlobalFiles(projectId, container), 20_000);
        if (r) {
          return {
            claudeMd: r.claudeMd,
            styleExamples: r.styleExamples,
            source: `These are the copies in ${r.container}, the runtime where the conversation ran. ACC read them over docker exec.`,
          };
        }
      } catch (err) {
        this.log('review: the runtime global files could not be read', { conversationId, container, error: err instanceof Error ? err.message : String(err) });
      }
      return {
        ...host,
        source: `The conversation ran in ${container}, but ACC could not read that runtime's copies, because it is not running. These are the host copies that ACC's own container mounts.`,
      };
    }
    return { ...host, source: "These are the host copies that ACC's own container mounts. ACC knows no runtime for this conversation." };
  }

  async runJudge(
    conversationId: number,
  ): Promise<{ runId: number; status: 'done' | 'failed'; findings: Finding[]; error: string | null; globalFilesSource?: string }> {
    const c = conversationFacts(this.o.db, conversationId);
    if (!c) throw new NotFoundError('Conversation not found.');
    if (this.runsToday() >= this.settings().judgeDailyLimit) throw new ConflictError('The judge reached its daily limit.');
    const startedAt = this.now();
    this.store.ensureReviewRow(c.id, c.projectId, startedAt);
    this.store.updateReview(c.id, { judge_status: 'running' }, startedAt);
    const runId = Number(
      this.o.db
        .prepare("INSERT INTO judge_runs (conversation_id, project_id, status, started_at) VALUES (?, ?, 'running', ?)")
        .run(c.id, c.projectId, startedAt).lastInsertRowid,
    );
    const started = Date.now();
    let globalFilesSource: string | undefined;
    try {
      const globals = await this.globalFilesFor(c.id, c.projectId);
      globalFilesSource = globals.source;
      const input = this.judgeInput(c, globals);
      const out = await this.o.judge.judge(input);
      const finishedAt = this.now();
      const cost = estimateCost(out.model, out);
      this.recordUsage('judge', {
        conversationId: c.id,
        projectId: c.projectId,
        taskId: c.taskId,
        model: out.model,
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
        cacheReadTokens: out.cacheReadTokens,
        cacheCreationTokens: out.cacheCreationTokens,
        durationMs: Date.now() - started,
      });
      const signs = this.store.signsFor(c.id);
      const created: Finding[] = [];
      for (const f of out.findings) {
        const evidence = f.messageIds.length ? f.messageIds : input.flags.filter((x) => f.flagIds.includes(x.id)).map((x) => x.messageId!).filter(Boolean);
        const signKind: SignKind | null = f.signKind ?? signs.find((s) => s.messageId !== null && evidence.includes(s.messageId))?.kind ?? null;
        const finding = this.store.createFinding(
          {
            projectId: c.projectId,
            conversationId: c.id,
            taskId: c.taskId,
            source: 'judge',
            summary: f.whatWentWrong,
            evidence,
            cause: f.cause,
            signKind,
            proposal: f.proposal,
            judgeRunId: runId,
          },
          finishedAt,
        );
        for (const flagId of f.flagIds) {
          const flag = this.store.findingRow(flagId);
          if (flag && flag.status === 'open') this.store.setFindingStatus(flagId, 'answered', finishedAt, { answeredBy: finding.id });
        }
        created.push(this.store.finding(finding.id)!);
      }
      this.o.db
        .prepare("UPDATE judge_runs SET status = 'done', model = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, findings_count = ?, finished_at = ? WHERE id = ?")
        .run(out.model, out.inputTokens, out.outputTokens, cost, created.length, finishedAt, runId);
      // judged_at is the start time, so a flag added during the run counts as new.
      this.store.updateReview(c.id, { judge_status: 'done', judged_at: startedAt, judge_due_at: null, judge_error: null }, finishedAt);
      for (const f of created) this.o.bus.publish('finding.created', { finding: f });
      this.o.bus.publish('judge.finished', { conversationId: c.id, runId, status: 'done', findings: created.length });
      this.publishCount();
      // A flag added while the judge ran needs another run.
      this.scheduleJudge(c.id);
      return { runId, status: 'done', findings: created, error: null, globalFilesSource };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const finishedAt = this.now();
      this.o.db.prepare("UPDATE judge_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(message, finishedAt, runId);
      this.store.updateReview(c.id, { judge_status: 'failed', judge_error: message, judge_due_at: null }, finishedAt);
      this.o.bus.publish('judge.finished', { conversationId: c.id, runId, status: 'failed', findings: 0 });
      this.log('review: the judge failed', { conversationId: c.id, error: message });
      return { runId, status: 'failed', findings: [], error: message, globalFilesSource };
    }
  }

  /** Builds the judge's inputs (spec section 6.19, item 9). */
  judgeInput(c: ConversationFacts, globals?: JudgeGlobalFiles): JudgeInput {
    const db = this.o.db;
    const project = db.prepare('SELECT id, name, rel_path, container_path FROM projects WHERE id = ?').get(c.projectId) as {
      id: number;
      name: string;
      rel_path: string;
      container_path: string;
    };
    const task = c.taskId
      ? (db
          .prepare('SELECT title, description, done_criteria, issue_url, asana_url, source_url, worktree_path, worktree_removed_at FROM tasks WHERE id = ?')
          .get(c.taskId) as
          | {
              title: string;
              description: string | null;
              done_criteria: string | null;
              issue_url: string | null;
              asana_url: string | null;
              source_url: string | null;
              worktree_path: string | null;
              worktree_removed_at: string | null;
            }
          | undefined)
      : undefined;
    // The project's files as the conversation saw them: the task's worktree when it still exists.
    const folder = task?.worktree_path && !task.worktree_removed_at && existsSync(task.worktree_path) ? task.worktree_path : project.container_path;
    const signs = this.store.signsFor(c.id);
    const flags = this.store.flagsFor(c.id);
    const keep = new Set<number>([...signs.map((s) => s.messageId), ...flags.map((f) => f.message_id)].filter((x): x is number => x !== null));
    const transcript = buildTranscript(loadMessages(db, c.id), { keep });
    return {
      project: { id: project.id, name: project.name, relPath: project.rel_path },
      transcript: transcript.text,
      messageIds: transcript.messageIds,
      globalClaudeMd: globals ? globals.claudeMd : readClip(this.o.globalFiles.claudeMd),
      globalStyleExamples: globals ? globals.styleExamples : readClip(this.o.globalFiles.styleExamples),
      globalFilesSource: globals?.source ?? "These are the host copies that ACC's own container mounts.",
      projectClaudeMd: readClip(path.join(folder, 'CLAUDE.md')) ?? readClip(path.join(folder, '.claude', 'CLAUDE.md')),
      projectSettings: readClip(path.join(folder, '.claude', 'settings.json')),
      projectRules: (db.prepare('SELECT text FROM project_rules WHERE project_id = ? AND enabled = 1 ORDER BY id').all(c.projectId) as { text: string }[]).map((r) => r.text),
      projectPermissionRules: db.prepare('SELECT behavior, rule FROM project_permission_rules WHERE project_id = ? ORDER BY id').all(c.projectId) as {
        behavior: string;
        rule: string;
      }[],
      projectAgents: listProjectAgents(db, c.projectId)
        .filter((a) => a.enabled)
        .map((a) => ({ kind: a.kind, name: a.name, description: a.description })),
      task: task
        ? { name: task.title, description: task.description, doneCriteria: task.done_criteria, link: task.issue_url ?? task.asana_url ?? task.source_url }
        : null,
      signs: signs.map((s) => ({ kind: s.kind, messageId: s.messageId, detail: s.detail })),
      flags: flags.filter((f) => f.status === 'open' || f.status === 'answered').map((f) => ({ id: f.id, messageId: f.message_id, reason: f.reason })),
      dismissed: this.store.dismissedFor(c.projectId).map((d) => ({
        summary: d.summary,
        reason: d.dismiss_reason,
        proposal: d.proposal_json ? ((JSON.parse(d.proposal_json) as ProposedChange).summary ?? null) : null,
      })),
    };
  }

  judgeStatus(): JudgeStatus {
    const s = this.settings();
    const runsToday = this.runsToday();
    const due = (
      this.o.db
        .prepare("SELECT conversation_id, project_id, judge_due_at FROM review_conversations WHERE judge_status = 'due' AND judge_due_at IS NOT NULL ORDER BY judge_due_at LIMIT 100")
        .all() as { conversation_id: number; project_id: number; judge_due_at: string }[]
    ).map((r) => ({ conversationId: r.conversation_id, projectId: r.project_id, dueAt: r.judge_due_at }));
    const last = this.o.db.prepare('SELECT id, conversation_id, status, started_at, error FROM judge_runs ORDER BY id DESC LIMIT 1').get() as
      | { id: number; conversation_id: number | null; status: string; started_at: string; error: string | null }
      | undefined;
    return {
      dailyLimit: s.judgeDailyLimit,
      runsToday,
      costTodayUsd: this.judgeCostToday(),
      limitReached: runsToday >= s.judgeDailyLimit,
      due,
      lastRun: last ? { id: last.id, conversationId: last.conversation_id, status: last.status, startedAt: last.started_at, error: last.error } : null,
    };
  }

  private recordUsage(
    purpose: 'judge' | 'classifier',
    u: {
      conversationId: number;
      projectId: number;
      taskId: number | null;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      durationMs: number;
    },
  ): void {
    const cost = estimateCost(u.model, u);
    this.o.db
      .prepare(
        `INSERT INTO usage_records (kind, project_id, task_id, conversation_id, agent_type, model, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, created_at)
         VALUES ('acc_call', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.projectId,
        u.taskId,
        u.conversationId,
        purpose,
        u.model,
        u.inputTokens,
        u.outputTokens,
        u.cacheReadTokens ?? 0,
        u.cacheCreationTokens ?? 0,
        cost,
        u.durationMs,
        this.now(),
      );
  }

  // -------------------------------------------------------------------------
  // "Always allow" proposals (spec section 6.20, item 3)

  /** Creates one finding per new kind of permission that Dave approved five times in the project. */
  refreshAlwaysAllow(projectId: number): Finding[] {
    const created: Finding[] = [];
    const name = (this.o.db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) as { name: string } | undefined)?.name ?? 'the project';
    for (const cand of alwaysAllowCandidates(this.o.db, projectId)) {
      const key = `always_allow:${projectId}:${cand.rule}`;
      if (this.store.hasDedupe(key)) continue;
      const evidence = cand.promptIds
        .map((id) => {
          const p = this.o.db.prepare('SELECT conversation_id, tool_use_id FROM prompts WHERE id = ?').get(id) as { conversation_id: number | null; tool_use_id: string | null };
          if (!p?.conversation_id || !p.tool_use_id) return null;
          const m = this.o.db
            .prepare("SELECT id FROM messages WHERE conversation_id = ? AND type = 'assistant' AND content_json LIKE ? ORDER BY seq LIMIT 1")
            .get(p.conversation_id, `%${p.tool_use_id}%`) as { id: number } | undefined;
          return m?.id ?? null;
        })
        .filter((x): x is number => x !== null);
      const finding = this.store.createFinding(
        {
          projectId,
          conversationId: null,
          taskId: null,
          source: 'always_allow',
          summary: `Dave approved "${cand.rule}" ${cand.approvals} times in ${name}, one prompt at a time.`,
          evidence,
          cause: 'missing_tool_or_permission',
          proposal: {
            kind: 'project_permission_rule',
            summary: `Always allow "${cand.rule}" in every ACC session in ${name}.`,
            behavior: 'allow',
            rule: cand.rule,
          },
          dedupeKey: key,
        },
        this.now(),
      );
      created.push(finding);
      this.o.bus.publish('finding.created', { finding });
    }
    if (created.length) this.publishCount();
    return created;
  }

  /**
   * Creates a finding from another module and publishes it, such as the
   * finding that milestone M14 raises when an adopted agent's live pass
   * signals fall below its trial (spec section 6.20, item 32). A finding with
   * a dedupe key that already exists is not created again, and null comes back.
   */
  raiseFinding(input: NewFinding): Finding | null {
    if (input.dedupeKey && this.store.hasDedupe(input.dedupeKey)) return null;
    const finding = this.store.createFinding(input, this.now());
    this.o.bus.publish('finding.created', { finding });
    this.publishCount();
    return finding;
  }

  // -------------------------------------------------------------------------
  // Proposed changes (spec section 6.19, items 13 to 18)

  private openFinding(id: number): { id: number; projectId: number; summary: string; proposal: ProposedChange; status: string } {
    const f = this.store.finding(id);
    if (!f) throw new NotFoundError('Finding not found.');
    if (f.status !== 'open') throw new ConflictError(`The finding is ${f.status.replace('_', ' ')}.`);
    if (!f.proposal) throw new ConflictError('The finding proposes no change. Dismiss it instead.');
    return { id: f.id, projectId: f.projectId, summary: f.summary, proposal: f.proposal, status: f.status };
  }

  private withOverride(f: { proposal: ProposedChange }, override?: Partial<ProposedChange> | null): ProposedChange {
    if (!override) return f.proposal;
    const { kind: _kind, ...rest } = override;
    return { ...f.proposal, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) } as ProposedChange;
  }

  /** Shows what Apply will change. `override` lets Dave edit the proposal's fields first. */
  async previewApply(id: number, override?: Partial<ProposedChange> | null): Promise<ApplyPreview> {
    const f = this.openFinding(id);
    return this.applier.preview({ ...f, proposal: this.withOverride(f, override) });
  }

  /** Applies the change after Dave confirmed the preview with its plan key. */
  async apply(id: number, input: { planKey: string; override?: Partial<ProposedChange> | null; taskPlanKey?: string | null }): Promise<ApplyResult> {
    if (typeof input.planKey !== 'string' || !input.planKey) throw new InvalidInputError('Apply needs the plan key of the preview.');
    const f = this.openFinding(id);
    const proposal = this.withOverride(f, input.override);
    const now = this.now();
    const { outcome } = await this.applier.apply({ ...f, proposal }, input.planKey, now, { taskPlanKey: input.taskPlanKey ?? null });
    if (input.override) {
      this.o.db.prepare('UPDATE findings SET proposal_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(proposal), now, id);
    }
    if (outcome.manualChange) {
      this.store.setFindingStatus(id, 'awaiting_check', now);
      const finding = this.store.finding(id)!;
      this.o.bus.publish('finding.updated', { finding });
      this.publishCount();
      return { finding, status: 'awaiting_check', appliedChangeId: null, manualChange: outcome.manualChange, taskId: null };
    }
    const appliedChangeId = this.recordApplied(id, outcome, now);
    this.store.setFindingStatus(id, 'applied', now);
    const finding = this.store.finding(id)!;
    this.o.bus.publish('finding.updated', { finding });
    this.publishCount();
    return { finding, status: 'applied', appliedChangeId, manualChange: null, taskId: outcome.taskId };
  }

  /** Checks that Dave made a manual change in a global file (spec section 6.19, item 16). */
  checkManual(id: number): CheckResult {
    const f = this.store.finding(id);
    if (!f) throw new NotFoundError('Finding not found.');
    if (f.status !== 'awaiting_check' || !f.proposal) throw new ConflictError('The finding does not wait for a manual change.');
    const change = this.applier.manualChange(f.proposal);
    const result = this.applier.checkManualChange(change);
    if (!result.done) return { done: false, message: result.message, finding: f, appliedChangeId: null };
    const now = this.now();
    const appliedChangeId = this.recordApplied(
      id,
      {
        targetKind: f.proposal.kind,
        targetRef: change.file,
        description: `Dave changed his global ${change.file} by hand: ${f.proposal.summary}`,
        before: change.find,
        after: change.text,
      },
      now,
    );
    this.store.setFindingStatus(id, 'applied', now);
    const finding = this.store.finding(id)!;
    this.o.bus.publish('finding.updated', { finding });
    this.publishCount();
    return { done: true, message: result.message, finding, appliedChangeId };
  }

  private recordApplied(
    findingId: number,
    o: { targetKind: string; targetRef: string | null; description: string; before: string | null; after: string | null },
    now: string,
  ): number {
    const f = this.store.findingRow(findingId)!;
    return Number(
      this.o.db
        .prepare(
          `INSERT INTO applied_changes (finding_id, project_id, target_kind, target_ref, sign_kind, description, before_text, after_text, applied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(findingId, f.project_id, o.targetKind, o.targetRef, f.sign_kind, o.description, o.before, o.after, now).lastInsertRowid,
    );
  }

  /** Dismisses a finding with an optional reason (spec section 6.19, item 18). */
  dismiss(id: number, reason?: string | null): Finding {
    const f = this.store.finding(id);
    if (!f) throw new NotFoundError('Finding not found.');
    if (!OPEN_STATUSES.includes(f.status)) throw new ConflictError(`The finding is ${f.status.replace('_', ' ')}.`);
    const text = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 2000) : null;
    this.store.setFindingStatus(id, 'dismissed', this.now(), { dismissReason: text });
    const out = this.store.finding(id)!;
    this.o.bus.publish('finding.updated', { finding: out });
    this.publishCount();
    return out;
  }

  /** Later keeps the finding open and records the time (spec section 6.19, item 23). */
  later(id: number): Finding {
    const f = this.store.finding(id);
    if (!f) throw new NotFoundError('Finding not found.');
    if (!OPEN_STATUSES.includes(f.status)) throw new ConflictError(`The finding is ${f.status.replace('_', ' ')}.`);
    this.store.setLater(id, this.now());
    const out = this.store.finding(id)!;
    this.o.bus.publish('finding.updated', { finding: out });
    return out;
  }

  // -------------------------------------------------------------------------
  // Review page data (spec section 6.19, items 22 to 25)

  openCount(): number {
    return this.store.openCount();
  }

  private publishCount(): void {
    this.o.bus.publish('findings.count', { openFindings: this.store.openCount() });
    const counts = this.o.alertCounts?.();
    if (counts) this.o.bus.publish('alerts.counts', counts as never);
  }

  /** Open findings grouped by project. Newest first, with Later ones after the others. */
  openFindings(projectId?: number): FindingGroup[] {
    const list = this.store.listFindings({ statuses: OPEN_STATUSES, ...(projectId !== undefined ? { projectId } : {}) });
    list.sort((a, b) => Number(a.laterAt !== null) - Number(b.laterAt !== null) || b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
    const groups = new Map<number, FindingGroup>();
    for (const f of list) {
      const g = groups.get(f.projectId) ?? { projectId: f.projectId, projectName: f.projectName, findings: [] };
      g.findings.push(f);
      groups.set(f.projectId, g);
    }
    return [...groups.values()].sort((a, b) => b.findings[0]!.createdAt.localeCompare(a.findings[0]!.createdAt));
  }

  appliedChanges(projectId?: number): AppliedChange[] {
    const rows = this.o.db
      .prepare(
        `SELECT a.*, p.name AS project_name FROM applied_changes a LEFT JOIN projects p ON p.id = a.project_id
         ${projectId !== undefined ? 'WHERE a.project_id = ?' : ''} ORDER BY a.applied_at DESC, a.id DESC LIMIT 200`,
      )
      .all(...(projectId !== undefined ? [projectId] : [])) as {
      id: number;
      finding_id: number | null;
      project_id: number | null;
      project_name: string | null;
      target_kind: string;
      target_ref: string | null;
      sign_kind: SignKind | null;
      description: string;
      before_text: string | null;
      after_text: string | null;
      applied_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      findingId: r.finding_id,
      projectId: r.project_id,
      projectName: r.project_name,
      targetKind: r.target_kind,
      targetRef: r.target_ref,
      signKind: r.sign_kind,
      description: r.description,
      before: r.before_text,
      after: r.after_text,
      appliedAt: r.applied_at,
      effect: changeEffect(this.o.db, r.project_id, r.sign_kind, r.applied_at),
    }));
  }

  /** Conversations with signs or flags, newest first. */
  flaggedConversations(opts: { projectId?: number; limit?: number } = {}): FlaggedConversation[] {
    const rows = this.o.db
      .prepare(
        `SELECT c.id, c.project_id, c.task_id, c.title, c.state, p.name AS project_name, rc.judge_status, rc.judge_due_at, rc.judged_at
         FROM conversations c JOIN projects p ON p.id = c.project_id
         LEFT JOIN review_conversations rc ON rc.conversation_id = c.id
         WHERE (EXISTS (SELECT 1 FROM warning_signs w WHERE w.conversation_id = c.id)
            OR EXISTS (SELECT 1 FROM findings f WHERE f.conversation_id = c.id AND f.source = 'dave'))
           ${opts.projectId !== undefined ? 'AND c.project_id = ?' : ''}
         ORDER BY COALESCE(c.last_activity_at, c.updated_at) DESC, c.id DESC LIMIT ?`,
      )
      .all(...(opts.projectId !== undefined ? [opts.projectId] : []), Math.min(Math.max(opts.limit ?? 50, 1), 500)) as {
      id: number;
      project_id: number;
      task_id: number | null;
      title: string | null;
      state: string;
      project_name: string;
      judge_status: string | null;
      judge_due_at: string | null;
      judged_at: string | null;
    }[];
    return rows.map((r) => ({
      conversationId: r.id,
      projectId: r.project_id,
      projectName: r.project_name,
      taskId: r.task_id,
      title: r.title,
      state: r.state,
      signs: this.store.signsFor(r.id),
      flags: this.store.listFindings({ conversationId: r.id, source: 'dave' }),
      judgeStatus: r.judge_status ?? 'none',
      judgeDueAt: r.judge_due_at,
      judgedAt: r.judged_at,
    }));
  }

  conversationReview(conversationId: number): FlaggedConversation & { findings: Finding[] } {
    const c = conversationFacts(this.o.db, conversationId);
    if (!c) throw new NotFoundError('Conversation not found.');
    const row = this.store.reviewRow(c.id);
    const meta = this.o.db.prepare('SELECT c.title, p.name FROM conversations c JOIN projects p ON p.id = c.project_id WHERE c.id = ?').get(c.id) as {
      title: string | null;
      name: string;
    };
    return {
      conversationId: c.id,
      projectId: c.projectId,
      projectName: meta.name,
      taskId: c.taskId,
      title: meta.title,
      state: c.state,
      signs: this.store.signsFor(c.id),
      flags: this.store.listFindings({ conversationId: c.id, source: 'dave' }),
      findings: this.store.listFindings({ conversationId: c.id }),
      judgeStatus: row?.judge_status ?? 'none',
      judgeDueAt: row?.judge_due_at ?? null,
      judgedAt: row?.judged_at ?? null,
    };
  }

  interactions(opts: { projectId?: number; weeks?: number } = {}) {
    return interactionsReport(this.o.db, { ...opts, now: this.o.clock.now() });
  }

  // -------------------------------------------------------------------------
  // ACC project agents and skills (spec section 6.19, item 13.3)

  projectAgents(projectId: number): ProjectAgent[] {
    return listProjectAgents(this.o.db, projectId);
  }

  saveProjectAgent(projectId: number, input: Omit<ProjectAgentInput, 'source' | 'findingId'>): ProjectAgent {
    if (!this.o.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new NotFoundError('Project not found.');
    if (!AGENT_NAME.test(input.name)) throw new InvalidInputError('The name must use lowercase letters, digits, and hyphens.');
    return upsertProjectAgent(this.o.db, projectId, { ...input, source: 'dave' }, this.now());
  }

  deleteProjectAgent(projectId: number, id: number): void {
    if (!deleteProjectAgent(this.o.db, projectId, id)) throw new NotFoundError('Agent not found.');
  }

  /** Everything the Review page shows first, in one call. */
  overview() {
    return {
      openFindings: this.openCount(),
      groups: this.openFindings(),
      conversations: this.flaggedConversations({ limit: 20 }),
      applied: this.appliedChanges().slice(0, 20),
      judge: this.judgeStatus(),
      interactions: this.interactions({ weeks: 12 }),
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function readClip(file: string, max = 30_000): string | null {
  try {
    const text = readFileSync(file, 'utf8');
    return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters cut ...]` : text;
  } catch {
    return null;
  }
}
