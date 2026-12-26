// The prompt broker for ACC sessions (spec section 6.7, items 1 to 5).
//
// The SDK calls `canUseTool` when an agent needs permission or asks a question
// through AskUserQuestion. The broker stores the prompt, tells the session
// manager to mark the conversation as waiting, publishes `prompt.created`, and
// waits without a time limit until Dave answers through the API.
import type { PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { Db } from '../db/index.js';
import type { EventBus, PromptOutcome } from '../../shared/events.js';
import type { Prompt, PromptAnswer, PromptExplanation, PromptKind, PromptStatus } from '../../shared/sessions.js';
import { agentDescription, explains, type PromptExplainer } from './explainer.js';
import { promptContext, type TranscriptRoots } from './why.js';

export class BrokerError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface PromptRequest {
  conversationId: number;
  projectId: number;
  toolName: string;
  input: Record<string, unknown>;
  toolUseId?: string | null;
  agentId?: string | null;
  suggestions?: PermissionUpdate[];
  decisionReason?: string | null;
  helpersActive?: boolean;
  signal?: AbortSignal;
}

/** A prompt from the outside-session hook (spec section 6.7, items 7 to 9). */
export interface OutsidePromptRequest {
  projectId: number | null;
  toolName: string;
  input: Record<string, unknown>;
  suggestions?: unknown[];
  agentId?: string | null;
  sessionId: string;
  cwd: string | null;
  transcriptPath: string | null;
  location: 'container' | 'host';
  container?: string | null;
}

/**
 * Called when Dave answers an outside prompt. The hook module hands the
 * result to the waiting hook (spec section 6.7, item 10).
 */
export type OutsideAnswerListener = (promptId: number, result: PermissionResult) => void;

interface PromptRow {
  id: number;
  source: 'acc' | 'outside';
  kind: PromptKind;
  project_id: number | null;
  conversation_id: number | null;
  tool_name: string | null;
  tool_use_id: string | null;
  agent_id: string | null;
  input_json: string;
  suggestions_json: string;
  decision_reason: string | null;
  helpers_active: number;
  status: PromptStatus;
  answer_json: string | null;
  created_at: string;
  answered_at: string | null;
  outside_session_id?: string | null;
  outside_cwd?: string | null;
  transcript_path?: string | null;
  outside_location?: string | null;
  outside_container?: string | null;
  explanation_state?: 'none' | 'pending' | 'ready' | 'failed';
  explanation_json?: string | null;
  explanation_error?: string | null;
}

interface Pending {
  promptId: number;
  conversationId: number;
  resolve: (r: PermissionResult) => void;
}

export interface PromptFilter {
  status?: PromptStatus | 'all';
  conversationId?: number;
  projectId?: number;
}

/** Called whenever the number of open prompts in a conversation changes. */
export type OpenPromptsListener = (conversationId: number, openCount: number) => void;

export interface PermissionRuleValue {
  toolName: string;
  ruleContent?: string;
}

/** Parses `Bash(npm test:*)` into its tool name and content. */
export function parseRule(rule: string): PermissionRuleValue {
  const m = /^([^()]+)\((.*)\)$/s.exec(rule.trim());
  if (!m) return { toolName: rule.trim() };
  return { toolName: m[1]!.trim(), ruleContent: m[2]! };
}

export function formatRule(r: PermissionRuleValue): string {
  return r.ruleContent !== undefined && r.ruleContent !== '' ? `${r.toolName}(${r.ruleContent})` : r.toolName;
}

const now = () => new Date().toISOString();

/** How long ACC waits for an explanation before it calls the attempt failed (spec section 6.7, item 24). */
export const EXPLAIN_TIMEOUT_MS = 60_000;

export class PromptBroker {
  private readonly pending = new Map<number, Pending>();
  private listener: OpenPromptsListener | null = null;
  private outsideListener: OutsideAnswerListener | null = null;
  private explainer: PromptExplainer | null = null;
  private roots: TranscriptRoots = { container: null, host: null };
  private log: (msg: string, extra?: Record<string, unknown>) => void = () => {};
  private readonly explaining = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  /**
   * Turns on ACC's explanation of permission prompts (spec section 6.7,
   * items 23 to 25). Without an explainer, prompts carry no explanation.
   */
  setExplainer(explainer: PromptExplainer | null, log?: (msg: string, extra?: Record<string, unknown>) => void): void {
    this.explainer = explainer;
    if (log) this.log = log;
  }

  /** Where ACC reads outside sessions' transcripts for the agent's last words (spec section 6.7, item 26.3). */
  setTranscriptRoots(roots: TranscriptRoots): void {
    this.roots = roots;
  }

  /** Resolves when every running explanation has settled. Tests use it. */
  async explanationsSettled(): Promise<void> {
    while (this.explaining.size) await Promise.allSettled([...this.explaining]);
  }

  /**
   * After a restart, an open prompt whose explanation was running gets a new
   * attempt. A closed one is marked failed, since no one waits for it.
   */
  resumeExplanations(): void {
    this.db
      .prepare(
        "UPDATE prompts SET explanation_state = 'failed', explanation_error = ? WHERE explanation_state = 'pending' AND status != 'open'",
      )
      .run('ACC restarted before the explanation arrived.');
    const rows = this.db.prepare("SELECT * FROM prompts WHERE explanation_state = 'pending' AND status = 'open'").all() as PromptRow[];
    for (const row of rows) {
      if (!this.explainer) {
        this.finishExplanation(row.id, { error: 'ACC restarted without a way to explain prompts.' });
        continue;
      }
      this.startExplanation(row.id, row.tool_name ?? 'unknown', JSON.parse(row.input_json) as Record<string, unknown>, this.cwdOf(row));
    }
  }

  setOpenPromptsListener(listener: OpenPromptsListener): void {
    this.listener = listener;
  }

  setOutsideAnswerListener(listener: OutsideAnswerListener): void {
    this.outsideListener = listener;
  }

  /**
   * Stores a prompt from the outside-session hook and publishes
   * prompt.created with source "outside", so the "needs you" list labels it
   * "started in VS Code" (spec section 6.7, items 7 to 9). Returns its ID.
   */
  requestOutside(req: OutsidePromptRequest): number {
    const kind: PromptKind = req.toolName === 'AskUserQuestion' ? 'question' : 'permission';
    const explain = this.explainer !== null && explains(kind, req.toolName);
    const r = this.db
      .prepare(
        `INSERT INTO prompts (source, kind, project_id, conversation_id, outside_session_id, outside_cwd, transcript_path,
           outside_location, outside_container, tool_name, agent_id, input_json, suggestions_json, status, created_at, explanation_state)
         VALUES ('outside', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        kind,
        req.projectId,
        req.sessionId,
        req.cwd,
        req.transcriptPath,
        req.location,
        req.container ?? null,
        req.toolName,
        req.agentId ?? null,
        JSON.stringify(req.input ?? {}),
        JSON.stringify(req.suggestions ?? []),
        now(),
        explain ? 'pending' : 'none',
      );
    const promptId = Number(r.lastInsertRowid);
    if (explain) this.startExplanation(promptId, req.toolName, req.input ?? {}, req.cwd);
    this.bus.publish('prompt.created', {
      promptId,
      conversationId: null,
      projectId: req.projectId,
      kind,
      helpersActive: false,
      source: 'outside',
      summary: promptSummary(req.toolName, req.input ?? {}),
      toolName: req.toolName,
    });
    return promptId;
  }

  /**
   * Ends an open outside prompt that the hook gave up on (spec section 6.7,
   * item 11).
   *   1. closed_elsewhere means Dave answered or closed the dialog in VS Code.
   *      The prompt is settled, so its alert resolves.
   *   2. answer_in_vscode means the dialog may still be open but no hook
   *      waits for it. The alert stays and gets the "answer in VS Code" label.
   * Returns false when the prompt was not an open outside prompt.
   */
  closeOutside(promptId: number, status: 'closed_elsewhere' | 'answer_in_vscode'): boolean {
    const row = this.row(promptId);
    if (!row || row.source !== 'outside' || row.status !== 'open') return false;
    if (status === 'closed_elsewhere') return this.settle(promptId, 'closed_elsewhere', null);
    const r = this.db
      .prepare("UPDATE prompts SET status = 'answer_in_vscode', answered_at = ? WHERE id = ? AND status = 'open'")
      .run(now(), promptId);
    if (r.changes === 0) return false;
    this.bus.publish('prompt.updated', { promptId, answerInVscode: true });
    return true;
  }

  /**
   * Marks ACC prompts left open by an earlier run as cancelled. Their Claude
   * processes are gone, so no answer can reach them. Prompts from outside
   * sessions belong to the hook and stay as they are.
   */
  cancelStale(): number {
    const r = this.db
      .prepare("UPDATE prompts SET status = 'cancelled', answered_at = ? WHERE source = 'acc' AND status = 'open'")
      .run(now());
    return r.changes;
  }

  /** The `canUseTool` body. The promise settles only when Dave answers or the SDK aborts. */
  request(req: PromptRequest): Promise<PermissionResult> {
    const kind: PromptKind = req.toolName === 'AskUserQuestion' ? 'question' : 'permission';
    const explain = this.explainer !== null && explains(kind, req.toolName);
    const r = this.db
      .prepare(
        `INSERT INTO prompts (source, kind, project_id, conversation_id, tool_name, tool_use_id, agent_id, input_json,
           suggestions_json, decision_reason, helpers_active, status, created_at, explanation_state)
         VALUES ('acc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        kind,
        req.projectId,
        req.conversationId,
        req.toolName,
        req.toolUseId ?? null,
        req.agentId ?? null,
        JSON.stringify(req.input ?? {}),
        JSON.stringify(req.suggestions ?? []),
        req.decisionReason ?? null,
        req.helpersActive ? 1 : 0,
        now(),
        explain ? 'pending' : 'none',
      );
    const promptId = Number(r.lastInsertRowid);
    if (explain) this.startExplanation(promptId, req.toolName, req.input ?? {}, this.conversationCwd(req.conversationId));

    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(promptId, { promptId, conversationId: req.conversationId, resolve });
      req.signal?.addEventListener('abort', () => {
        if (this.settle(promptId, 'cancelled', null)) {
          resolve({ behavior: 'deny', message: 'The request was cancelled.' });
        }
      });
      this.notify(req.conversationId);
      this.bus.publish('prompt.created', {
        promptId,
        conversationId: req.conversationId,
        projectId: req.projectId,
        kind,
        helpersActive: Boolean(req.helpersActive),
        source: 'acc',
        summary: promptSummary(req.toolName, req.input ?? {}),
        toolName: req.toolName,
      });
    });
  }

  /** Applies Dave's answer and returns the updated prompt. */
  answer(promptId: number, answer: PromptAnswer): Prompt {
    const row = this.row(promptId);
    if (!row) throw new BrokerError(404, 'Prompt not found');
    if (row.status !== 'open') throw new BrokerError(409, `The prompt is already ${row.status}`);
    if (row.source === 'outside') {
      // The hook module holds the waiting hook (spec section 6.7, item 10).
      if (!this.outsideListener) throw new BrokerError(409, 'The outside-session hook is not connected to this app');
      const { result, status } = this.decide(row, JSON.parse(row.input_json) as Record<string, unknown>, answer);
      this.settle(promptId, status, answer);
      this.outsideListener(promptId, result);
      return this.get(promptId)!;
    }
    const pending = this.pending.get(promptId);
    if (!pending) {
      this.settle(promptId, 'cancelled', null);
      throw new BrokerError(409, 'The session that asked is no longer running. Resume the conversation to continue.');
    }

    const input = JSON.parse(row.input_json) as Record<string, unknown>;
    const { result, status } = this.decide(row, input, answer);
    this.settle(promptId, status, answer);
    pending.resolve(result);
    return this.get(promptId)!;
  }

  /** Denies every open prompt of a conversation, for a stop or a closed session. */
  cancelForConversation(conversationId: number, message = 'Dave stopped the reply.'): void {
    for (const p of [...this.pending.values()]) {
      if (p.conversationId !== conversationId) continue;
      if (this.settle(p.promptId, 'cancelled', null)) p.resolve({ behavior: 'deny', message, interrupt: true });
    }
  }

  /**
   * Records whether a helper is still working on the conversation's open
   * prompts, and publishes prompt.updated for each one that changed (spec
   * section 6.9, item 5).
   */
  setHelpersActive(conversationId: number, active: boolean): void {
    const rows = this.db
      .prepare("SELECT id FROM prompts WHERE conversation_id = ? AND status = 'open' AND helpers_active != ?")
      .all(conversationId, active ? 1 : 0) as { id: number }[];
    for (const { id } of rows) {
      this.db.prepare('UPDATE prompts SET helpers_active = ? WHERE id = ?').run(active ? 1 : 0, id);
      this.bus.publish('prompt.updated', { promptId: id, helpersActive: active });
    }
  }

  openCount(conversationId: number): number {
    let n = 0;
    for (const p of this.pending.values()) if (p.conversationId === conversationId) n++;
    return n;
  }

  /** One prompt. An open prompt also carries why the agent asks (spec section 6.7, item 26). */
  get(id: number): Prompt | null {
    const row = this.row(id);
    return row ? this.withContext(row) : null;
  }

  list(filter: PromptFilter = {}): Prompt[] {
    const where: string[] = [];
    const args: unknown[] = [];
    const status = filter.status ?? 'open';
    if (status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }
    if (filter.conversationId !== undefined) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    const sql = `SELECT * FROM prompts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id LIMIT 500`;
    return (this.db.prepare(sql).all(...args) as PromptRow[]).map((r) => this.withContext(r));
  }

  /** Stored ACC project permission rules (spec section 6.7, item 3, and 6.19, item 13.2). */
  permissionRules(projectId: number): { allow: string[]; deny: string[] } {
    const rows = this.db
      .prepare('SELECT behavior, rule FROM project_permission_rules WHERE project_id = ? ORDER BY id')
      .all(projectId) as { behavior: 'allow' | 'deny'; rule: string }[];
    return {
      allow: rows.filter((r) => r.behavior === 'allow').map((r) => r.rule),
      deny: rows.filter((r) => r.behavior === 'deny').map((r) => r.rule),
    };
  }

  addPermissionRule(projectId: number, behavior: 'allow' | 'deny', rule: string, source: 'prompt' | 'dave' = 'prompt'): void {
    this.db
      .prepare(
        `INSERT INTO project_permission_rules (project_id, behavior, rule, source, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, behavior, rule) DO NOTHING`,
      )
      .run(projectId, behavior, rule, source, now());
  }

  private withContext(row: PromptRow): Prompt {
    const p = toPrompt(row);
    if (row.status !== 'open') return p;
    try {
      p.context = promptContext(
        this.db,
        {
          source: row.source,
          conversationId: row.conversation_id,
          toolName: row.tool_name,
          toolUseId: row.tool_use_id,
          input: p.input,
          transcriptPath: row.transcript_path ?? null,
          location: p.outside?.location ?? null,
        },
        this.roots,
      );
    } catch (err) {
      // The prompt still works without its context.
      this.log('reading why a prompt was asked failed', { promptId: row.id, error: (err as Error).message });
      p.context = null;
    }
    return p;
  }

  private conversationCwd(conversationId: number): string | null {
    const row = this.db.prepare('SELECT cwd FROM conversations WHERE id = ?').get(conversationId) as { cwd: string | null } | undefined;
    return row?.cwd ?? null;
  }

  private cwdOf(row: PromptRow): string | null {
    return row.source === 'outside' ? (row.outside_cwd ?? null) : row.conversation_id !== null ? this.conversationCwd(row.conversation_id) : null;
  }

  /** Runs ACC's explanation in the background. The prompt never waits for it (spec section 6.7, item 24). */
  private startExplanation(promptId: number, toolName: string, input: Record<string, unknown>, cwd: string | null): void {
    const explainer = this.explainer;
    if (!explainer) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No explanation arrived within ${EXPLAIN_TIMEOUT_MS / 1000} seconds.`)), EXPLAIN_TIMEOUT_MS);
      timer.unref?.();
    });
    const run = Promise.race([explainer.explain({ toolName, input, description: agentDescription(toolName, input), cwd }), timeout])
      .then(
        (out) => this.finishExplanation(promptId, { explanation: out.explanation, model: out.model, inputTokens: out.inputTokens, outputTokens: out.outputTokens }),
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.log('explaining a prompt failed', { promptId, error: message.slice(0, 500) });
          this.finishExplanation(promptId, { error: message });
        },
      )
      .finally(() => {
        clearTimeout(timer);
        this.explaining.delete(run);
      });
    this.explaining.add(run);
  }

  private finishExplanation(
    promptId: number,
    out: { explanation: PromptExplanation; model: string; inputTokens: number; outputTokens: number } | { error: string },
  ): void {
    let changes: number;
    try {
      changes =
        'error' in out
          ? this.db
              .prepare("UPDATE prompts SET explanation_state = 'failed', explanation_error = ? WHERE id = ? AND explanation_state = 'pending'")
              .run(out.error.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Unknown error.', promptId).changes
          : this.db
              .prepare(
                `UPDATE prompts SET explanation_state = 'ready', explanation_json = ?, explanation_model = ?,
                   explanation_input_tokens = ?, explanation_output_tokens = ? WHERE id = ? AND explanation_state = 'pending'`,
              )
              .run(JSON.stringify(out.explanation), out.model, out.inputTokens, out.outputTokens, promptId).changes;
    } catch (err) {
      // The database can close while a call runs, such as when a test ends.
      this.log('storing a prompt explanation failed', { promptId, error: (err as Error).message });
      return;
    }
    if (changes > 0) this.bus.publish('prompt.updated', { promptId, explanation: 'error' in out ? 'failed' : 'ready' });
  }

  private decide(row: PromptRow, input: Record<string, unknown>, answer: PromptAnswer): { result: PermissionResult; status: PromptStatus } {
    if (answer.decision === 'deny') {
      const message = typeof answer.message === 'string' ? answer.message.trim() : '';
      if (!message) throw new BrokerError(400, 'A deny needs a reason, which the agent sees');
      return { result: { behavior: 'deny', message }, status: 'denied' };
    }

    if (row.kind === 'question') {
      if (answer.decision !== 'answer') throw new BrokerError(400, 'A question takes answers or a deny');
      return { result: { behavior: 'allow', updatedInput: questionInput(input, answer) }, status: 'answered' };
    }

    if (answer.decision === 'allow_once') {
      return { result: { behavior: 'allow', updatedInput: input }, status: 'allowed' };
    }
    if (answer.decision === 'allow_always') {
      // A stored rule would approve every later plan unread.
      if (row.tool_name === 'ExitPlanMode') throw new BrokerError(400, 'A plan takes allow_once or deny');
      const rules = this.alwaysRules(row, input, answer.rule);
      // An outside session is not an ACC session, so its "allow always"
      // reaches only that session and stores no ACC project rule.
      if (row.source === 'acc') for (const r of rules) this.addPermissionRule(row.project_id!, 'allow', formatRule(r), 'prompt');
      // The rule reaches the running session only. A destination such as
      // localSettings would write the project's files (spec 6.7, item 3).
      const update: PermissionUpdate = { type: 'addRules', rules, behavior: 'allow', destination: 'session' };
      return { result: { behavior: 'allow', updatedInput: input, updatedPermissions: [update] }, status: 'allowed' };
    }
    throw new BrokerError(400, 'A permission prompt takes allow_once, allow_always, or deny');
  }

  /** Dave's rule, else Claude Code's suggested allow rules, else a rule for this exact call. */
  private alwaysRules(row: PromptRow, input: Record<string, unknown>, rule: string | undefined): PermissionRuleValue[] {
    if (typeof rule === 'string' && rule.trim()) return [parseRule(rule)];
    const suggestions = JSON.parse(row.suggestions_json) as PermissionUpdate[];
    const fromSuggestions: PermissionRuleValue[] = [];
    for (const s of suggestions) {
      if (s.type === 'addRules' && s.behavior === 'allow') {
        for (const r of s.rules) fromSuggestions.push({ toolName: r.toolName, ...(r.ruleContent !== undefined ? { ruleContent: r.ruleContent } : {}) });
      }
    }
    if (fromSuggestions.length) return fromSuggestions;
    const tool = row.tool_name ?? 'unknown';
    if (tool === 'Bash' && typeof input.command === 'string') return [{ toolName: 'Bash', ruleContent: input.command }];
    return [{ toolName: tool }];
  }

  /** Records the outcome. Returns false when the prompt was already settled. */
  private settle(promptId: number, status: PromptStatus, answer: PromptAnswer | null): boolean {
    const pending = this.pending.get(promptId);
    const r = this.db
      .prepare("UPDATE prompts SET status = ?, answer_json = ?, answered_at = ? WHERE id = ? AND status = 'open'")
      .run(status, answer ? JSON.stringify(answer) : null, now(), promptId);
    this.pending.delete(promptId);
    if (r.changes === 0) return false;
    this.bus.publish('prompt.answered', { promptId, outcome: status as PromptOutcome });
    if (pending) this.notify(pending.conversationId);
    return true;
  }

  private notify(conversationId: number): void {
    this.listener?.(conversationId, this.openCount(conversationId));
  }

  private row(id: number): PromptRow | null {
    return (this.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) as PromptRow | undefined) ?? null;
  }
}

/**
 * Builds AskUserQuestion's updated input: the original input plus `answers`,
 * keyed by the exact question text. Labels of a multi-select answer join with
 * ", " (spike section 4).
 */
export function questionInput(
  input: Record<string, unknown>,
  answer: { answers: Record<string, string | string[]>; notes?: Record<string, string> },
): Record<string, unknown> {
  const questions = Array.isArray(input.questions) ? (input.questions as { question?: unknown }[]) : [];
  const texts = new Set(questions.map((q) => q.question).filter((q): q is string => typeof q === 'string'));
  const answers: Record<string, string> = {};
  if (!answer.answers || typeof answer.answers !== 'object') throw new BrokerError(400, 'answers must map question text to a label');
  for (const [q, v] of Object.entries(answer.answers)) {
    if (!texts.has(q)) throw new BrokerError(400, `No question has the text "${q}"`);
    const value = Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'string' ? v : null;
    if (value === null || value === '') throw new BrokerError(400, `The answer to "${q}" is empty`);
    answers[q] = value;
  }
  if (Object.keys(answers).length === 0) throw new BrokerError(400, 'Answer at least one question');
  const out: Record<string, unknown> = { ...input, answers };
  if (answer.notes && Object.keys(answer.notes).length) {
    const annotations: Record<string, { notes: string }> = {};
    for (const [q, n] of Object.entries(answer.notes)) {
      if (texts.has(q) && typeof n === 'string' && n.trim()) annotations[q] = { notes: n.trim() };
    }
    if (Object.keys(annotations).length) out.annotations = annotations;
  }
  return out;
}

/** A one-line, human-readable summary of what the agent asks for. */
export function promptSummary(toolName: string, input: Record<string, unknown>): string {
  const clip = (t: string, n = 300) => {
    const one = t.replace(/\s+/g, ' ').trim();
    return one.length > n ? `${one.slice(0, n - 3)}...` : one;
  };
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : null);
  if (toolName === 'AskUserQuestion') {
    const qs = Array.isArray(input.questions) ? (input.questions as { question?: unknown }[]) : [];
    const first = typeof qs[0]?.question === 'string' ? (qs[0].question as string) : 'The agent has a question.';
    return clip(qs.length > 1 ? `${first} (and ${qs.length - 1} more)` : first);
  }
  if (toolName === 'Bash') {
    const cmd = str('command');
    const why = str('description');
    if (cmd) return clip(why ? `Run \`${cmd}\` (${why})` : `Run \`${cmd}\``);
  }
  const file = str('file_path') ?? str('notebook_path') ?? str('path');
  if (file) return clip(`${toolName} ${file}`);
  const url = str('url');
  if (url) return clip(`${toolName} ${url}`);
  const keys = Object.keys(input);
  return clip(keys.length ? `${toolName} ${JSON.stringify(input)}` : `Use ${toolName}`);
}

function toPrompt(r: PromptRow): Prompt {
  return {
    id: r.id,
    source: r.source,
    kind: r.kind,
    projectId: r.project_id,
    conversationId: r.conversation_id,
    toolName: r.tool_name,
    toolUseId: r.tool_use_id,
    agentId: r.agent_id,
    input: JSON.parse(r.input_json) as Record<string, unknown>,
    suggestions: JSON.parse(r.suggestions_json ?? '[]') as unknown[],
    decisionReason: r.decision_reason,
    helpersActive: r.helpers_active === 1,
    status: r.status,
    answer: r.answer_json ? (JSON.parse(r.answer_json) as PromptAnswer) : null,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
    outside:
      r.source === 'outside'
        ? {
            sessionId: r.outside_session_id ?? null,
            cwd: r.outside_cwd ?? null,
            transcriptPath: r.transcript_path ?? null,
            location: r.outside_location === 'host' || r.outside_location === 'container' ? r.outside_location : null,
            container: r.outside_container ?? null,
          }
        : null,
    explanation: explanationOf(r),
  };
}

function explanationOf(r: PromptRow): NonNullable<Prompt['explanation']> {
  const state = r.explanation_state ?? 'none';
  let explanation: PromptExplanation | null = null;
  if (state === 'ready' && r.explanation_json) {
    try {
      explanation = JSON.parse(r.explanation_json) as PromptExplanation;
    } catch {
      return { state: 'failed', explanation: null, error: 'ACC stored an explanation that it cannot read.' };
    }
  }
  return { state, explanation, error: state === 'failed' ? (r.explanation_error ?? null) : null };
}
