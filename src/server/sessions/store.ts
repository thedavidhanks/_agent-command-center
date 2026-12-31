// SQLite access for conversations, messages, and helper usage (spec sections
// 6.6, 6.18, and 6.20, item 12).
import type { Db } from '../db/index.js';
import type {
  Conversation,
  ConversationMessage,
  ConversationState,
  ConversationTotals,
  HelperUsage,
  MessageOrigin,
  ModelUsageTotals,
  PermissionMode,
} from '../../shared/sessions.js';
import { DEFAULT_PERMISSION_MODE, PERMISSION_MODES } from '../../shared/sessions.js';
import { salesforceProductionOrgs } from '../project-settings/targets.js';
import { accountProblem } from '../accounts/remote.js';
import { AccountsStore } from '../accounts/store.js';

interface ConversationRow {
  id: number;
  project_id: number;
  task_id: number | null;
  origin: Conversation['origin'];
  sdk_session_id: string | null;
  runtime_container: string | null;
  cwd: string | null;
  state: ConversationState;
  model: string | null;
  permission_mode: PermissionMode;
  /** The mode that returns once Dave approves a plan. */
  mode_after_plan: Exclude<PermissionMode, 'plan'>;
  title: string | null;
  first_prompt: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
  num_turns: number;
  duration_ms: number;
  active_helpers: number;
  last_error: string | null;
  model_usage_json: string;
  created_at: string;
  updated_at: string;
  last_activity_at: string | null;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  seq: number;
  origin: MessageOrigin;
  type: string;
  subtype: string | null;
  parent_tool_use_id: string | null;
  content_json: string;
  created_at: string;
}

interface UsageRow {
  id: number;
  conversation_id: number;
  tool_use_id: string;
  agent_type: string | null;
  model: string | null;
  description: string | null;
  status: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number | null;
  tool_uses: number | null;
  duration_ms: number | null;
  cost_usd: number | null;
}

/** The project facts that a session needs. */
export interface ProjectFacts {
  id: number;
  name: string;
  containerPath: string;
  /** The project's version-control account, or null for none. */
  vcAccountId: string | null;
  /** Why the account no longer fits the remote, or null. A session then gets nothing from it. */
  accountProblem: string | null;
  providerJson: string | null;
  modelPin: string | null;
  productionTargets: string[];
  hasGit: boolean;
  /** "volume" projects live in an ACC Docker volume, which ACC can't read from outside yet (spec section 6.14, item 3). */
  storage: 'workspace' | 'volume';
}

/** The task facts that a session needs. */
export interface TaskFacts {
  id: number;
  projectId: number;
  title: string;
  doneCriteria: string | null;
  branch: string | null;
  baseBranch: string | null;
  status: 'active' | 'waiting' | 'done';
  mode: 'worktree' | 'main_checkout' | 'project_folder';
  /** Relative to the project root, such as `.claude/worktrees/issue-3-fix`. */
  worktreeRelPath: string | null;
  worktreeRelative: boolean;
  worktreeRemovedAt: string | null;
  modelPin: string | null;
}

export interface ConversationFilter {
  projectId?: number;
  taskId?: number;
  /** Only conversations that belong to no task (spec section 6.16, item 2). */
  noTask?: boolean;
  state?: ConversationState;
  limit?: number;
}

export interface HelperUsageInput {
  conversationId: number;
  projectId: number;
  taskId: number | null;
  toolUseId: string;
  agentType?: string | null;
  model?: string | null;
  description?: string | null;
  status?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens?: number | null;
  toolUses?: number | null;
  durationMs?: number | null;
  costUsd?: number | null;
}

const now = () => new Date().toISOString();

export function emptyTotals(): ConversationTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 0, durationMs: 0 };
}

export class ConversationsStore {
  constructor(private readonly db: Db) {}

  create(input: { projectId: number; taskId: number | null; title: string | null; model: string | null; permissionMode?: PermissionMode; modeAfterPlan?: Exclude<PermissionMode, 'plan'> }): number {
    const t = now();
    const r = this.db
      .prepare(
        `INSERT INTO conversations (project_id, task_id, origin, state, model, permission_mode, mode_after_plan, title, created_at, updated_at)
         VALUES (?, ?, 'acc', 'idle', ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.projectId, input.taskId, input.model, input.permissionMode ?? DEFAULT_PERMISSION_MODE, input.modeAfterPlan ?? DEFAULT_PERMISSION_MODE, input.title, t, t);
    return Number(r.lastInsertRowid);
  }

  row(id: number): ConversationRow | null {
    return (this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | undefined) ?? null;
  }

  get(id: number, live = false): Conversation | null {
    const row = this.row(id);
    return row ? toConversation(row, live) : null;
  }

  list(filter: ConversationFilter = {}, isLive: (id: number) => boolean = () => false): Conversation[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    if (filter.taskId !== undefined) {
      where.push('task_id = ?');
      args.push(filter.taskId);
    }
    if (filter.noTask) where.push('task_id IS NULL');
    if (filter.state !== undefined) {
      where.push('state = ?');
      args.push(filter.state);
    }
    const sql = `SELECT * FROM conversations ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY COALESCE(last_activity_at, updated_at) DESC, id DESC LIMIT ?`;
    args.push(filter.limit ?? 200);
    return (this.db.prepare(sql).all(...args) as ConversationRow[]).map((r) => toConversation(r, isLive(r.id)));
  }

  /** Sets the state and returns the previous one. */
  setState(id: number, state: ConversationState, error?: string | null): ConversationState | null {
    const row = this.row(id);
    if (!row) return null;
    const t = now();
    if (error === undefined) {
      this.db.prepare('UPDATE conversations SET state = ?, updated_at = ? WHERE id = ?').run(state, t, id);
    } else {
      this.db.prepare('UPDATE conversations SET state = ?, last_error = ?, updated_at = ? WHERE id = ?').run(state, error, t, id);
    }
    return row.state;
  }

  update(
    id: number,
    patch: Partial<{ sdkSessionId: string; runtimeContainer: string; cwd: string; model: string; firstPrompt: string; title: string }>,
  ): void {
    const cols: Record<string, string> = {
      sdkSessionId: 'sdk_session_id',
      runtimeContainer: 'runtime_container',
      cwd: 'cwd',
      model: 'model',
      firstPrompt: 'first_prompt',
      title: 'title',
    };
    const sets: string[] = [];
    const args: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${cols[k]} = ?`);
      args.push(v);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    args.push(now(), id);
    this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  }

  /** Stores the permission mode. A change to plan mode remembers the mode that it replaces. */
  setPermissionMode(id: number, mode: PermissionMode): void {
    this.db
      .prepare(
        `UPDATE conversations SET
           mode_after_plan = CASE WHEN ? = 'plan' AND permission_mode <> 'plan' THEN permission_mode ELSE mode_after_plan END,
           permission_mode = ?, updated_at = ? WHERE id = ?`,
      )
      .run(mode, mode, now(), id);
  }

  setTotals(id: number, totals: ConversationTotals, modelUsage: Record<string, ModelUsageTotals>): void {
    this.db
      .prepare(
        `UPDATE conversations SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?,
           cost_usd = ?, num_turns = ?, duration_ms = ?, model_usage_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        totals.inputTokens,
        totals.outputTokens,
        totals.cacheReadTokens,
        totals.cacheCreationTokens,
        totals.costUsd,
        totals.numTurns,
        totals.durationMs,
        JSON.stringify(modelUsage),
        now(),
        id,
      );
  }

  setActiveHelpers(id: number, n: number): void {
    this.db.prepare('UPDATE conversations SET active_helpers = ? WHERE id = ?').run(n, id);
  }

  appendMessage(input: {
    conversationId: number;
    origin: MessageOrigin;
    type: string;
    subtype?: string | null;
    parentToolUseId?: string | null;
    sdkUuid?: string | null;
    content: unknown;
  }): ConversationMessage {
    const t = now();
    const insert = this.db.transaction(() => {
      const { next } = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE conversation_id = ?')
        .get(input.conversationId) as { next: number };
      const r = this.db
        .prepare(
          `INSERT INTO messages (conversation_id, seq, sdk_uuid, type, subtype, parent_tool_use_id, content_json, created_at, origin)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.conversationId,
          next,
          input.sdkUuid ?? null,
          input.type,
          input.subtype ?? null,
          input.parentToolUseId ?? null,
          JSON.stringify(input.content),
          t,
          input.origin,
        );
      this.db.prepare('UPDATE conversations SET last_activity_at = ? WHERE id = ?').run(t, input.conversationId);
      return { id: Number(r.lastInsertRowid), seq: next };
    });
    const { id, seq } = insert();
    return {
      id,
      conversationId: input.conversationId,
      seq,
      origin: input.origin,
      type: input.type,
      subtype: input.subtype ?? null,
      parentToolUseId: input.parentToolUseId ?? null,
      content: input.content,
      createdAt: t,
    };
  }

  listMessages(conversationId: number, afterSeq = 0, limit = 500): ConversationMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?')
      .all(conversationId, afterSeq, limit) as MessageRow[];
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      seq: r.seq,
      origin: r.origin,
      type: r.type,
      subtype: r.subtype,
      parentToolUseId: r.parent_tool_use_id,
      content: JSON.parse(r.content_json) as unknown,
      createdAt: r.created_at,
    }));
  }

  /** The newest session start message in a project, which names the session's slash commands. */
  latestInit(projectId: number): unknown {
    const row = this.db
      .prepare(
        `SELECT m.content_json FROM conversations c JOIN messages m ON m.conversation_id = c.id
         WHERE c.project_id = ? AND m.type = 'system' AND m.subtype = 'init' ORDER BY m.id DESC LIMIT 1`,
      )
      .get(projectId) as { content_json: string } | undefined;
    return row ? (JSON.parse(row.content_json) as unknown) : null;
  }

  /** Marks conversations that were mid-reply as interrupted (spec section 6.6, item 9). Returns their IDs. */
  markInterrupted(): number[] {
    const ids = (
      this.db.prepare("SELECT id FROM conversations WHERE origin IN ('acc', 'imported') AND state IN ('running', 'waiting')").all() as { id: number }[]
    ).map((r) => r.id);
    if (ids.length) {
      this.db
        .prepare(
          `UPDATE conversations SET state = 'interrupted', active_helpers = 0, updated_at = ?
           WHERE origin IN ('acc', 'imported') AND state IN ('running', 'waiting')`,
        )
        .run(now());
    }
    return ids;
  }

  upsertHelperUsage(u: HelperUsageInput): HelperUsage {
    const existing = this.db
      .prepare('SELECT * FROM usage_records WHERE conversation_id = ? AND tool_use_id = ?')
      .get(u.conversationId, u.toolUseId) as UsageRow | undefined;
    const merged = {
      agent_type: u.agentType ?? existing?.agent_type ?? null,
      model: u.model ?? existing?.model ?? null,
      description: u.description ?? existing?.description ?? null,
      status: u.status ?? existing?.status ?? null,
      input_tokens: u.inputTokens ?? existing?.input_tokens ?? 0,
      output_tokens: u.outputTokens ?? existing?.output_tokens ?? 0,
      cache_read_tokens: u.cacheReadTokens ?? existing?.cache_read_tokens ?? 0,
      cache_creation_tokens: u.cacheCreationTokens ?? existing?.cache_creation_tokens ?? 0,
      total_tokens: u.totalTokens ?? existing?.total_tokens ?? null,
      tool_uses: u.toolUses ?? existing?.tool_uses ?? null,
      duration_ms: u.durationMs ?? existing?.duration_ms ?? null,
      cost_usd: u.costUsd ?? existing?.cost_usd ?? null,
    };
    if (existing) {
      this.db
        .prepare(
          `UPDATE usage_records SET agent_type = ?, model = ?, description = ?, status = ?, input_tokens = ?, output_tokens = ?,
             cache_read_tokens = ?, cache_creation_tokens = ?, total_tokens = ?, tool_uses = ?, duration_ms = ?, cost_usd = ?
           WHERE id = ?`,
        )
        .run(
          merged.agent_type,
          merged.model,
          merged.description,
          merged.status,
          merged.input_tokens,
          merged.output_tokens,
          merged.cache_read_tokens,
          merged.cache_creation_tokens,
          merged.total_tokens,
          merged.tool_uses,
          merged.duration_ms,
          merged.cost_usd,
          existing.id,
        );
      return toUsage({ ...existing, ...merged });
    }
    const r = this.db
      .prepare(
        `INSERT INTO usage_records (kind, project_id, task_id, conversation_id, tool_use_id, agent_type, model, description, status,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, tool_uses, duration_ms, cost_usd, created_at)
         VALUES ('helper', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.projectId,
        u.taskId,
        u.conversationId,
        u.toolUseId,
        merged.agent_type,
        merged.model,
        merged.description,
        merged.status,
        merged.input_tokens,
        merged.output_tokens,
        merged.cache_read_tokens,
        merged.cache_creation_tokens,
        merged.total_tokens,
        merged.tool_uses,
        merged.duration_ms,
        merged.cost_usd,
        now(),
      );
    return toUsage({ id: Number(r.lastInsertRowid), conversation_id: u.conversationId, tool_use_id: u.toolUseId, ...merged });
  }

  listHelperUsage(conversationId: number): HelperUsage[] {
    return (
      this.db
        .prepare("SELECT * FROM usage_records WHERE kind = 'helper' AND conversation_id = ? ORDER BY id")
        .all(conversationId) as UsageRow[]
    ).map(toUsage);
  }

  project(id: number): ProjectFacts | null {
    const r = this.db
      .prepare('SELECT id, name, container_path, git_remote, vc_account_id, provider_json, model_pin, production_targets_json, has_git, storage FROM projects WHERE id = ?')
      .get(id) as
      | {
          id: number;
          name: string;
          container_path: string;
          git_remote: string | null;
          vc_account_id: string | null;
          provider_json: string | null;
          model_pin: string | null;
          production_targets_json: string;
          has_git: number;
          storage: 'workspace' | 'volume' | null;
        }
      | undefined;
    if (!r) return null;
    // The settings page stores { kind, value, note } objects (milestone M9).
    const targets = salesforceProductionOrgs(r.production_targets_json);
    return {
      id: r.id,
      name: r.name,
      containerPath: r.container_path,
      vcAccountId: r.vc_account_id,
      accountProblem: accountProblem({ vcAccountId: r.vc_account_id, gitRemote: r.git_remote }, new AccountsStore(this.db).list()),
      providerJson: r.provider_json,
      modelPin: r.model_pin,
      productionTargets: targets,
      hasGit: r.has_git === 1,
      storage: r.storage ?? 'workspace',
    };
  }

  task(id: number): TaskFacts | null {
    const r = this.db
      .prepare(
        `SELECT id, project_id, title, done_criteria, branch, base_branch, status, work_mode, worktree_rel_path,
           worktree_relative, worktree_removed_at, model_pin FROM tasks WHERE id = ?`,
      )
      .get(id) as
      | {
          id: number;
          project_id: number;
          title: string;
          done_criteria: string | null;
          branch: string | null;
          base_branch: string | null;
          status: TaskFacts['status'];
          work_mode: TaskFacts['mode'];
          worktree_rel_path: string | null;
          worktree_relative: number;
          worktree_removed_at: string | null;
          model_pin: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      doneCriteria: r.done_criteria,
      branch: r.branch,
      baseBranch: r.base_branch,
      status: r.status,
      mode: r.work_mode,
      worktreeRelPath: r.worktree_rel_path,
      worktreeRelative: r.worktree_relative === 1,
      worktreeRemovedAt: r.worktree_removed_at,
      modelPin: r.model_pin,
    };
  }

  /** Conversations of a task that run or wait, plus open prompts in the task. */
  busyInTask(taskId: number): number {
    const c = this.db
      .prepare("SELECT COUNT(*) AS n FROM conversations WHERE task_id = ? AND state IN ('running', 'waiting')")
      .get(taskId) as { n: number };
    const p = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM prompts p JOIN conversations c ON c.id = p.conversation_id WHERE c.task_id = ? AND p.status = 'open'",
      )
      .get(taskId) as { n: number };
    return c.n + p.n;
  }

  /** Enabled ACC project rules, oldest first (spec section 6.19, item 13.1). */
  projectRules(projectId: number): string[] {
    return (
      this.db.prepare('SELECT text FROM project_rules WHERE project_id = ? AND enabled = 1 ORDER BY id').all(projectId) as { text: string }[]
    ).map((r) => r.text);
  }
}

function toConversation(r: ConversationRow, live: boolean): Conversation {
  let modelUsage: Record<string, ModelUsageTotals> = {};
  try {
    modelUsage = JSON.parse(r.model_usage_json) as Record<string, ModelUsageTotals>;
  } catch {
    modelUsage = {};
  }
  return {
    id: r.id,
    projectId: r.project_id,
    taskId: r.task_id,
    origin: r.origin,
    sdkSessionId: r.sdk_session_id,
    runtimeContainer: r.runtime_container,
    cwd: r.cwd,
    state: r.state,
    model: r.model,
    permissionMode: r.permission_mode,
    // The session manager narrows this to what the model offers.
    permissionModes: [...PERMISSION_MODES],
    title: r.title,
    firstPrompt: r.first_prompt,
    totals: {
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      costUsd: r.cost_usd,
      numTurns: r.num_turns,
      durationMs: r.duration_ms,
    },
    modelUsage,
    activeHelpers: r.active_helpers,
    lastError: r.last_error,
    live,
    canResume: (r.origin === 'acc' || r.origin === 'imported') && r.sdk_session_id !== null && !live && r.state !== 'in_vscode',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastActivityAt: r.last_activity_at,
  };
}

function toUsage(r: UsageRow): HelperUsage {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    toolUseId: r.tool_use_id,
    agentType: r.agent_type,
    model: r.model,
    description: r.description,
    status: r.status,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    totalTokens: r.total_tokens,
    toolUses: r.tool_uses,
    durationMs: r.duration_ms,
    costUsd: r.cost_usd,
  };
}
