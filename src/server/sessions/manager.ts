// The session manager (spec section 6.6).
//
// Each conversation is one Agent SDK `query()` in streaming-input mode. Dave's
// messages go into an async queue, so he can add to a reply in progress. The
// Claude process runs in the project's container through `docker exec`. Every
// SDK message is stored, and state changes, prompts, and usage are published
// on the event bus for the browser and the alerts module.
import path from 'node:path';
import {
  query as sdkQuery,
  type AgentDefinition,
  type HookCallback,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { EventBus } from '../../shared/events.js';
import type {
  Conversation,
  ConversationMessage,
  ConversationState,
  ConversationSummaries,
  ConversationTotals,
  ModelChoice,
  ModelUsageTotals,
  PermissionMode,
  SessionOptions,
  SlashCommandInfo,
} from '../../shared/sessions.js';
import { FALLBACK_PERMISSION_MODE, isPermissionMode, modelHasAutoMode, PERMISSION_MODE_LABEL, PERMISSION_MODES, startingMode } from '../../shared/sessions.js';
import { AccountsStore, displayNameOf } from '../accounts/store.js';
import type { Db } from '../db/index.js';
import type { Settings } from '../settings.js';
import { baselineDenyRules, checkBaseline } from '../prompts/baseline.js';
import type { PromptBroker } from '../prompts/broker.js';
import { parseProviderJson } from '../providers/store.js';
import { readOwnProvider } from '../providers/detect.js';
import { BinaryDelivery } from './binary.js';
import { CliDockerClient, type DockerClient } from './docker.js';
import { buildSessionEnv, redactEnv, resolveModelAlias } from './environment.js';
import { HelperTracker } from './helpers.js';
import { AsyncQueue } from './message-queue.js';
import { dockerRepoStateReader, EMPTY_REPO_STATE, type RepoState, type RepoStateReader } from './repo-state.js';
import type { RuntimeHandle, RuntimeProvider } from './runtime-port.js';
import { createDockerSpawner, type DockerSpawner } from './spawn.js';
import { ConversationsStore, emptyTotals, type ProjectFacts, type TaskFacts } from './store.js';
import { commandInfos, commandsFromInit, isLocalCommandEcho, mergeModels, modelChoices, withAccCommands, type ListedCommand } from './session-options.js';
import { listSummaries, type SummaryFilter } from './summaries.js';
import { buildSystemPromptAppend, DEFAULT_MODEL_GUIDANCE } from './system-prompt.js';
import { DockerSkillPluginWriter, type SessionSkill, type SkillPluginWriter } from './skills-plugin.js';

/** The part of the SDK's Query that the manager uses. */
export interface QueryLike extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  /** Resolves with the mode now in effect, and rejects when Claude Code refuses the mode. */
  setPermissionMode(mode: PermissionMode): Promise<{ mode?: string } | undefined>;
  /** Changes the model of the running session, and rejects an unknown model. */
  setModel(model?: string): Promise<void>;
  supportedModels?(): Promise<Array<{ value: string; resolvedModel?: string; displayName: string }>>;
  supportedCommands?(): Promise<ListedCommand[]>;
  close(): void;
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export interface BinaryProvider {
  ensure(handle: RuntimeHandle): Promise<string>;
}

/** Fetches a GitHub token inside the runtime. Returns null with a reason when it can't. */
export type GhTokenFetcher = (handle: RuntimeHandle, login: string) => Promise<{ token: string | null; problem?: string }>;

/** The parts of M5's TaskService that sessions use. */
export interface TaskLookup {
  workingFolder(taskId: number): { relPath: string; mode: string; worktreeRelative: boolean; worktreeRemoved: boolean };
  setStatus?(taskId: number, status: 'active' | 'waiting' | 'done'): unknown;
  /** Recreates the empty worktree that ACC removed. Returns whether it did (spec section 6.13, item 18). */
  restoreWorktree?(taskId: number): Promise<boolean>;
}

export class SessionError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SessionManagerOptions {
  db: Db;
  bus: EventBus;
  settings: Settings;
  broker: PromptBroker;
  runtime: RuntimeProvider;
  docker?: DockerClient;
  binaries?: BinaryProvider;
  /** Folder with Claude binaries as `<platform>/claude`. M8's `config.claudeBinDir` (ACC_CLAUDE_BIN_DIR). */
  claudeBinariesDir?: string | null;
  /**
   * Runs after the runtime is up and before the Claude process starts. The
   * context runs the auth monitor's first-conversation checks here (spec 6.8,
   * item 2). A failure is logged and does not stop the conversation.
   */
  beforeConversation?: (projectId: number) => Promise<void>;
  query?: QueryFn;
  repoState?: RepoStateReader;
  ghToken?: GhTokenFetcher;
  /** M5's task service: the working folder and the task's status (spec section 6.13, item 7). */
  tasks?: TaskLookup;
  /** Runs `git worktree repair` in the runtime. Defaults to docker exec. */
  worktreeRepair?: (handle: RuntimeHandle, worktreeDir: string) => Promise<void>;
  /**
   * The project's ACC project agents as the SDK's `agents` option (spec
   * section 6.19, item 13.3). The context passes M12's
   * projectAgentsForSession. A failure is logged and the session starts
   * without them.
   */
  projectAgents?: (projectId: number) => Record<string, AgentDefinition>;
  /**
   * The project's ACC project skills (spec section 6.19, item 13.3). The
   * context passes M12's projectSkillsForSession. ACC writes them as a local
   * plugin in the container and passes it as `options.plugins` (milestone M18).
   */
  projectSkills?: (projectId: number) => SessionSkill[];
  /** Writes and removes the skills plugin. Defaults to docker exec with the manager's docker client. */
  skillPlugins?: SkillPluginWriter;
  /** Extra SDK options, such as `maxTurns` in live tests. */
  extraOptions?: Partial<Options>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Assistant errors that mean a sign-in has expired (spec section 6.8, item 1). */
export const SIGN_IN_ERRORS = new Set(['authentication_failed', 'cloud_credential_error', 'oauth_org_not_allowed']);

/**
 * Origins of conversations that ACC runs. An imported conversation is a host or
 * dev container conversation that Dave continued in ACC (spec section 6.15).
 */
export const ACC_RUN_ORIGINS: ReadonlySet<string> = new Set(['acc', 'imported']);

/** A model ID, which may end in a context size such as [1m]. */
const MODEL_ID = /^[A-Za-z0-9._@:/-]{1,100}(?:\[[0-9a-z]{1,8}\])?$/;

/** A process that is still starting answers only once it is ready. */
const MODE_CHANGE_TIMEOUT_MS = 30_000;

export const DEFAULT_RESUME_TEXT = 'The app restarted while you were replying. Continue where you left off.';

interface Live {
  conversationId: number;
  projectId: number;
  taskId: number | null;
  queue: AsyncQueue<SDKUserMessage>;
  q: QueryLike;
  handle: RuntimeHandle;
  spawner: DockerSpawner | null;
  /** The skills plugin folder inside the container, removed when the process ends (milestone M18). */
  skillsDir: string | null;
  helpers: HelperTracker;
  /** Totals from before this Claude process. Result messages count from the process start. */
  base: { totals: ConversationTotals; modelUsage: Record<string, ModelUsageTotals> };
  stopRequested: boolean;
  closing: boolean;
  needsSignIn: boolean;
  /** Set when the Claude process died and the SDK did not notice. */
  exitFailure: string | null;
  idleTimer: NodeJS.Timeout | null;
  /** Mode changes run one after another. */
  modeChange: Promise<unknown>;
  /** Mode changes that wait for Claude Code's answer. ACC ignores Claude Code's own mode reports meanwhile. */
  modePending: number;
  initSeen: boolean;
  /** Dave approved a plan, and Claude Code has not reported the mode after it yet. */
  planApproved: boolean;
  done: Promise<void>;
}

export class SessionManager {
  readonly store: ConversationsStore;
  private readonly accounts: AccountsStore;
  private readonly live = new Map<number, Live>();
  /** Models for which Claude Code refused auto mode since ACC started. */
  private readonly noAutoModels = new Set<string>();
  /** What the latest session of each project listed (spec section 6.6, item 10). */
  private readonly listed = new Map<number, { models: ModelChoice[]; commands: SlashCommandInfo[] }>();
  private readonly starting = new Map<number, Promise<Live>>();
  private readonly deliveries = new Map<number, Promise<void>>();
  private readonly docker: DockerClient;
  private readonly binaries: BinaryProvider;
  private readonly queryFn: QueryFn;
  private readonly repoState: RepoStateReader;
  private readonly ghToken: GhTokenFetcher;
  private readonly worktreeRepair: (handle: RuntimeHandle, worktreeDir: string) => Promise<void>;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private shuttingDown = false;

  constructor(private readonly o: SessionManagerOptions) {
    this.store = new ConversationsStore(o.db);
    this.accounts = new AccountsStore(o.db);
    this.docker = o.docker ?? new CliDockerClient();
    this.binaries = o.binaries ?? new BinaryDelivery({ docker: this.docker, extraDir: o.claudeBinariesDir ?? null, log: o.log });
    this.queryFn = o.query ?? (sdkQuery as unknown as QueryFn);
    this.repoState = o.repoState ?? dockerRepoStateReader(this.docker);
    this.ghToken = o.ghToken ?? defaultGhToken(this.docker);
    this.worktreeRepair = o.worktreeRepair ?? defaultWorktreeRepair(this.docker);
    this.log = o.log ?? (() => {});
    o.broker.setOpenPromptsListener((id, open) => this.onOpenPrompts(id, open));
  }

  /**
   * Runs once at startup. Conversations that were mid-reply become
   * interrupted, and their prompts are cancelled (spec section 6.6, item 9).
   */
  init(): { interrupted: number[]; cancelledPrompts: number } {
    const interrupted = this.store.markInterrupted();
    const cancelledPrompts = this.o.broker.cancelStale();
    return { interrupted, cancelledPrompts };
  }

  isLive(id: number): boolean {
    return this.live.has(id);
  }

  get(id: number): Conversation | null {
    const c = this.store.get(id, this.isLive(id));
    return c && this.withModes(c);
  }

  list(filter: Parameters<ConversationsStore['list']>[0] = {}): Conversation[] {
    return this.store.list(filter, (id) => this.isLive(id)).map((c) => this.withModes(c));
  }

  /** The rows of Home's conversation list. */
  summaries(filter: SummaryFilter = {}): ConversationSummaries {
    return listSummaries(this.o.db, filter);
  }

  /** The permission modes for a conversation that Dave has not started yet. */
  modesFor(projectId: number, taskId: number | null): PermissionMode[] {
    const project = this.store.project(projectId);
    if (!project) throw new SessionError(404, 'Project not found');
    const task = taskId === null ? null : this.store.task(taskId);
    if (taskId !== null && task?.projectId !== projectId) throw new SessionError(404, 'Task not found in this project');
    return this.modesOfModel(this.expectedModel(project, task));
  }

  /** The modes, models, and slash commands for a project's conversations (spec sections 6.6, item 10, and 6.20, item 11a). */
  optionsFor(projectId: number, taskId: number | null): SessionOptions {
    const permissionModes = this.modesFor(projectId, taskId);
    const defaultModel = this.expectedModel(this.store.project(projectId)!, taskId === null ? null : this.store.task(taskId));
    const ids = this.modelIds();
    const known = this.listed.get(projectId);
    const models = mergeModels(
      [
        { value: ids.opus, label: 'Opus' },
        { value: ids.sonnet, label: 'Sonnet' },
        { value: ids.haiku, label: 'Haiku' },
      ],
      known?.models ?? [],
      defaultModel ? [{ value: defaultModel, label: defaultModel }] : [],
    );
    // After a restart, the last session's own start message still names its commands.
    const commands = known?.commands ?? commandsFromInit(this.store.latestInit(projectId));
    return { permissionModes, models, defaultModel, commands: withAccCommands(commands ?? []), commandsKnown: commands !== null };
  }

  /** Reads the models and commands that a new session offers. A failure only leaves the lists shorter. */
  private readListed(live: Live): void {
    void Promise.all([live.q.supportedModels?.() ?? [], live.q.supportedCommands?.() ?? []]).then(
      ([models, commands]) => {
        this.listed.set(live.projectId, { models: modelChoices(models), commands: commandInfos(commands) });
        this.o.bus.publish('session.options', { projectId: live.projectId });
      },
      (err: unknown) => this.log('could not read the session options', { conversationId: live.conversationId, error: errorText(err) }),
    );
  }

  /**
   * Changes the conversation's model (spec section 6.20, item 11a). A running
   * Claude process takes it for the next reply, and otherwise the next process
   * starts with it. The task's and the project's pins stay as they are.
   * Returns a notice when the new model has no auto mode.
   */
  async setModel(id: number, model: string): Promise<string | null> {
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    if (!ACC_RUN_ORIGINS.has(row.origin)) throw new SessionError(409, 'Only conversations that ACC runs have a model here');
    if (row.state === 'in_vscode') throw new SessionError(409, 'The conversation is open in VS Code. Bring it back first.');
    const wanted = resolveModelAlias(model, this.modelIds());
    if (!MODEL_ID.test(wanted)) throw new SessionError(400, 'The model has a character that is not allowed.');
    // A process that is starting has read the old model already.
    const live = this.live.get(id) ?? (await this.starting.get(id)?.catch(() => undefined));
    if (live && !live.closing) {
      try {
        await withTimeout(live.q.setModel(wanted), MODE_CHANGE_TIMEOUT_MS);
      } catch (err) {
        // The process ended meanwhile, so the next one starts with this model.
        if (this.live.get(id) === live) throw new SessionError(409, `Claude Code did not change the model to ${wanted}: ${errorText(err)}`);
      }
    }
    if (this.store.row(id)?.model === wanted) return null;
    this.store.update(id, { model: wanted });
    this.note(id, `Dave changed the model to ${wanted}.`);
    let notice: string | null = null;
    if (this.store.row(id)!.permission_mode === 'auto' && !this.modesOfModel(wanted).includes('auto')) {
      await this.setPermissionMode(id, FALLBACK_PERMISSION_MODE);
      notice = this.autoRefusedText(id);
    }
    this.publishModel(id);
    return notice;
  }

  private publishModel(id: number): void {
    const { model, permissionMode, permissionModes } = this.get(id)!;
    this.o.bus.publish('conversation.model', { conversationId: id, model, permissionMode, permissionModes });
  }

  private modesOfModel(model: string | null): PermissionMode[] {
    const auto = modelHasAutoMode(model) && !this.noAutoModels.has(model ?? '');
    return PERMISSION_MODES.filter((m) => m !== 'auto' || auto);
  }

  private modelIds() {
    const { settings } = this.o;
    return { opus: settings.get('models.opus'), sonnet: settings.get('models.sonnet'), haiku: settings.get('models.haiku') };
  }

  private modesOf(c: Pick<Conversation, 'model' | 'projectId' | 'taskId'>): PermissionMode[] {
    if (c.model) return this.modesOfModel(resolveModelAlias(c.model, this.modelIds()));
    const project = this.store.project(c.projectId);
    return this.modesOfModel(project ? this.expectedModel(project, c.taskId === null ? null : this.store.task(c.taskId)) : null);
  }

  private withModes(c: Conversation): Conversation {
    const permissionModes = this.modesOf(c);
    return { ...c, permissionModes, permissionMode: permissionModes.includes(c.permissionMode) ? c.permissionMode : FALLBACK_PERMISSION_MODE };
  }

  /**
   * The model that a new conversation would start with, by the same order as
   * `startLive`. Null when only the project's container can tell.
   */
  private expectedModel(project: ProjectFacts, task: TaskFacts | null): string | null {
    const models = this.modelIds();
    const pin = task?.modelPin ?? project.modelPin;
    if (pin) return resolveModelAlias(pin, models);
    const provider = parseProviderJson(project.providerJson);
    const fallback = this.o.settings.get('sessions.defaultProvider').model ?? models.opus;
    if (provider.kind === 'vertex') return resolveModelAlias(provider.model ?? fallback, models);
    if (provider.kind === 'own' && project.storage !== 'volume') {
      const own = readOwnProvider(project.containerPath, project.containerPath, {});
      if (own.named) return own.model ? resolveModelAlias(own.model, models) : null;
    }
    return resolveModelAlias(fallback, models);
  }

  messages(id: number, afterSeq = 0, limit = 500): ConversationMessage[] {
    return this.store.listMessages(id, afterSeq, limit);
  }

  /** Creates a conversation in a project, optionally inside a task. */
  create(input: {
    projectId: number;
    taskId?: number | null;
    title?: string | null;
    model?: string | null;
    permissionMode?: PermissionMode;
  }): Conversation {
    const project = this.store.project(input.projectId);
    if (!project) throw new SessionError(404, 'Project not found');
    const taskId = input.taskId ?? null;
    if (taskId !== null) {
      const task = this.store.task(taskId);
      if (!task || task.projectId !== project.id) throw new SessionError(404, 'Task not found in this project');
    }
    const model = input.model?.trim() || null;
    // A conversation starts in Auto when its model offers Auto, and otherwise in Accept edits (Dave's decision of 2026-12-31).
    const startsIn = startingMode(this.modesOf({ model, projectId: project.id, taskId }));
    const id = this.store.create({
      projectId: project.id,
      taskId,
      title: input.title?.trim() || null,
      model,
      permissionMode: input.permissionMode ?? startsIn,
      // A conversation that starts in Plan has no earlier mode, so an approved plan goes to the default.
      modeAfterPlan: startsIn,
    });
    const conversation = this.get(id)!;
    this.o.bus.publish('conversation.created', { conversation });
    return conversation;
  }

  /**
   * Stores Dave's message and delivers it. The Claude process starts, or
   * resumes, when the conversation has none. Returns at once with the stored
   * message. `settled(id)` waits for delivery.
   */
  send(id: number, text: string): ConversationMessage {
    if (this.shuttingDown) throw new SessionError(503, 'ACC is shutting down');
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    if (!ACC_RUN_ORIGINS.has(row.origin)) throw new SessionError(409, 'Only conversations that ACC runs can receive messages');
    if (row.state === 'in_vscode') throw new SessionError(409, 'The conversation is open in VS Code. Bring it back first.');
    const body = text.trim();
    if (!body) throw new SessionError(400, 'The message is empty');

    const userMessage: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: body },
      parent_tool_use_id: null,
    };
    const message = this.store.appendMessage({ conversationId: id, origin: 'dave', type: 'user', content: userMessage });
    this.o.bus.publish('conversation.message', { conversationId: id, message });
    if (!row.first_prompt) this.store.update(id, { firstPrompt: body.slice(0, 2000), ...(row.title ? {} : { title: titleFrom(body) }) });

    const live = this.live.get(id);
    if (live) {
      this.clearIdleTimer(live);
      live.needsSignIn = false;
    }
    this.setState(id, 'running', null);
    if (row.task_id !== null && this.store.task(row.task_id)?.status === 'waiting') this.o.tasks?.setStatus?.(row.task_id, 'active');

    const previous = this.deliveries.get(id) ?? Promise.resolve();
    const delivery = previous
      .then(async () => {
        const l = await this.ensureLive(id);
        l.queue.push(userMessage);
        this.o.runtime.markActivity?.(l.projectId);
      })
      .catch((err: unknown) => {
        const msg = errorText(err);
        this.log('could not deliver a message', { conversationId: id, error: msg });
        this.note(id, `ACC could not start the agent: ${msg}`);
        this.setState(id, 'error', msg);
      });
    this.deliveries.set(id, delivery);
    return message;
  }

  /**
   * Changes the conversation's permission mode (spec section 6.7, item 16). A
   * running Claude process takes the new mode at once. Otherwise the next
   * process starts in it. Returns a notice when Claude Code refused auto mode
   * and ACC chose Accept edits instead.
   */
  async setPermissionMode(id: number, mode: PermissionMode): Promise<string | null> {
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    if (!ACC_RUN_ORIGINS.has(row.origin)) throw new SessionError(409, 'Only conversations that ACC runs have a permission mode here');
    if (row.state === 'in_vscode') throw new SessionError(409, 'The conversation is open in VS Code. Bring it back first.');
    const live = this.live.get(id);
    if (live && !live.closing) return this.changeMode(live, mode);
    // A process that is starting reads the stored mode just before it starts.
    this.storeMode(id, mode);
    return null;
  }

  private storeMode(id: number, mode: PermissionMode): void {
    if (this.store.row(id)?.permission_mode === mode) return;
    this.store.setPermissionMode(id, mode);
    const { permissionMode, permissionModes } = this.get(id)!;
    this.o.bus.publish('conversation.mode', { conversationId: id, permissionMode, permissionModes });
  }

  private changeMode(live: Live, mode: PermissionMode): Promise<string | null> {
    live.modePending++;
    const change = live.modeChange.then(() => this.applyMode(live, mode)).finally(() => live.modePending--);
    live.modeChange = change.catch(() => {});
    return change;
  }

  private async applyMode(live: Live, mode: PermissionMode): Promise<string | null> {
    const id = live.conversationId;
    let refusal: string;
    try {
      const answer = await withTimeout(live.q.setPermissionMode(mode), MODE_CHANGE_TIMEOUT_MS);
      const inEffect = answer?.mode ?? mode;
      if (inEffect === mode) {
        this.storeMode(id, mode);
        return null;
      }
      refusal = `Claude Code stays in the mode "${inEffect}"`;
    } catch (err) {
      // The process ended meanwhile, so the next one starts in this mode.
      if (this.live.get(id) !== live) {
        this.storeMode(id, mode);
        return null;
      }
      refusal = errorText(err);
    }
    if (mode !== 'auto') throw new SessionError(409, `Claude Code did not change the permission mode to ${PERMISSION_MODE_LABEL[mode]}: ${refusal}`);
    if (/unavailable for this model/i.test(refusal)) this.rememberNoAuto(id);
    await this.applyMode(live, FALLBACK_PERMISSION_MODE);
    return this.autoRefusedText(id, refusal);
  }

  private rememberNoAuto(id: number): void {
    const model = this.store.row(id)?.model;
    if (model) this.noAutoModels.add(model);
  }

  private autoRefusedText(id: number, refusal?: string): string {
    const model = this.store.row(id)?.model;
    return `Auto mode is not available for ${model ?? 'this model'}, so ACC uses Accept edits.${refusal ? ` Claude Code said: ${refusal}` : ''}`;
  }

  /**
   * Follows a mode that Claude Code reports itself. This happens when a new
   * process does not get the mode that ACC asked for, when Dave approves a
   * plan, and when the agent enters plan mode on its own.
   */
  private syncMode(live: Live, reported: unknown, atStart: boolean): void {
    if (live.modePending > 0 || typeof reported !== 'string') return;
    const id = live.conversationId;
    const row = this.store.row(id);
    if (!row) return;
    const approved = live.planApproved;
    if (!atStart && reported !== 'plan') live.planApproved = false;
    if (reported === row.permission_mode) return;

    let next: PermissionMode;
    if (row.permission_mode === 'auto' && reported !== 'plan') {
      if (atStart) this.rememberNoAuto(id);
      this.note(id, this.autoRefusedText(id));
      next = FALLBACK_PERMISSION_MODE;
    } else if (atStart || !isPermissionMode(reported)) {
      // ACC's stored mode is the one that Dave sees, so it wins.
      next = row.permission_mode;
    } else if (row.permission_mode === 'plan' && approved) {
      next = row.mode_after_plan;
    } else {
      this.storeMode(id, reported);
      return;
    }
    if (next === reported) {
      this.storeMode(id, next);
      return;
    }
    this.changeMode(live, next).then(
      (notice) => notice && this.note(id, notice),
      (err: unknown) => {
        if (isPermissionMode(reported)) this.storeMode(id, reported);
        this.note(id, errorText(err));
      },
    );
  }

  /** Resolves when every message sent so far has reached the Claude process, or failed to. */
  async settled(id: number): Promise<void> {
    await this.deliveries.get(id);
  }

  /** Resumes an interrupted or ended conversation with one message (spec section 6.6, items 6 and 9). */
  resume(id: number, text?: string | null): ConversationMessage {
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    if (this.live.has(id)) throw new SessionError(409, 'The conversation is already running');
    if (!row.sdk_session_id) throw new SessionError(409, 'The conversation has no Claude session to resume yet');
    return this.send(id, text?.trim() || DEFAULT_RESUME_TEXT);
  }

  /**
   * Stops the reply in progress. The Claude process stays for the next
   * message. When the interrupt does not answer in time, ACC ends the process.
   */
  async stop(id: number): Promise<void> {
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    // The review module reads this note as the "interrupted" warning sign (spec section 6.19, item 4.1).
    if (row.state === 'running' || row.state === 'waiting') {
      const message = this.store.appendMessage({ conversationId: id, origin: 'acc', type: 'acc_note', subtype: 'stop', content: { text: 'Dave stopped the reply.' } });
      this.o.bus.publish('conversation.message', { conversationId: id, message });
    }
    const live = this.live.get(id) ?? (await this.starting.get(id)?.catch(() => undefined));
    if (!live) {
      if (row.state === 'running' || row.state === 'waiting') this.setState(id, 'idle');
      return;
    }
    live.stopRequested = true;
    this.o.broker.cancelForConversation(id);
    try {
      await withTimeout(live.q.interrupt(), 10_000);
      this.setState(id, 'idle');
      this.armIdleTimer(live);
    } catch (err) {
      this.log('interrupt failed, ending the process', { conversationId: id, error: errorText(err) });
      await this.forceClose(live);
      this.setState(id, 'idle');
    }
  }

  /** Ends the conversation's Claude process. The conversation can resume later. */
  async close(id: number): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    // Ending stdin mid-reply would lose output: the docker proxy cuts the
    // stream about 0.5 seconds after stdin closes. Stop the reply first.
    const row = this.store.row(id);
    if (row && (row.state === 'running' || row.state === 'waiting')) await this.stop(id);
    if (this.live.get(id) !== live) return;
    live.closing = true;
    this.clearIdleTimer(live);
    live.queue.end();
    const ended = await Promise.race([live.done.then(() => true), sleep(10_000).then(() => false)]);
    if (!ended) await this.forceClose(live);
  }

  /**
   * Whether an agent works in this project right now, or is about to. A change
   * of the project's account waits for it (Phase 8 spec section 5.2, item 1).
   */
  busyInProject(projectId: number): boolean {
    const inProject = (id: number) => this.store.row(id)?.project_id === projectId;
    if ([...this.starting.keys()].some(inProject)) return true;
    return [...this.live.values()].some((l) => {
      const state = l.projectId === projectId ? this.store.row(l.conversationId)?.state : null;
      return state === 'running' || state === 'waiting';
    });
  }

  /**
   * Ends the idle Claude processes of a project. Each one still holds the
   * token of the account it started with. The conversations can resume.
   */
  async closeProject(projectId: number): Promise<void> {
    await Promise.all([...this.live.values()].filter((l) => l.projectId === projectId).map((l) => this.close(l.conversationId)));
  }

  /**
   * Ends the idle Claude processes of a task, so that ACC can remove its empty
   * worktree. Returns false, and ends nothing, while a conversation of the task
   * runs, waits for Dave, starts, or is in VS Code (spec section 6.13, item
   * 14.4). The checks and the start of every close run without a pause, so a
   * message that Dave sends meanwhile starts a new process.
   */
  async releaseTask(taskId: number): Promise<boolean> {
    const mine = this.store.list({ taskId }, (id) => this.isLive(id));
    if (mine.some((c) => c.state === 'in_vscode' || this.starting.has(c.id)) || this.store.busyInTask(taskId) > 0) return false;
    const live = [...this.live.values()].filter((l) => l.taskId === taskId);
    if (live.some((l) => l.helpers.activeCount > 0)) return false;
    await Promise.all(live.map((l) => this.close(l.conversationId)));
    return true;
  }

  /**
   * Moves a conversation into or out of the "in VS Code" state (spec section
   * 6.15, items 6.2 and 9). The history module calls it after it closed the
   * Claude process, and again when Dave brings the conversation back.
   */
  setInVscode(id: number, inVscode: boolean): void {
    const row = this.store.row(id);
    if (!row) throw new SessionError(404, 'Conversation not found');
    if (inVscode) {
      if (this.live.has(id) || this.starting.has(id)) throw new SessionError(409, 'ACC still runs a Claude process for this conversation');
      this.setState(id, 'in_vscode', null);
    } else if (row.state === 'in_vscode') {
      this.setState(id, 'idle', null);
    }
  }

  /** Ends every Claude process. Running conversations become interrupted, so Dave can resume them. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const all = [...this.live.values()];
    for (const live of all) {
      const row = this.store.row(live.conversationId);
      if (row && (row.state === 'running' || row.state === 'waiting')) this.setState(live.conversationId, 'interrupted');
    }
    await Promise.all(all.map((l) => this.forceClose(l)));
  }

  // -------------------------------------------------------------------------
  // Starting a session

  private ensureLive(id: number): Promise<Live> {
    const existing = this.live.get(id);
    if (existing && !existing.closing) return Promise.resolve(existing);
    let p = this.starting.get(id);
    if (!p) {
      p = this.startLive(id).finally(() => this.starting.delete(id));
      this.starting.set(id, p);
    }
    return p;
  }

  /** The project's enabled ACC project agents, or null when it has none. */
  private projectAgentsFor(projectId: number): Record<string, AgentDefinition> | null {
    if (!this.o.projectAgents) return null;
    try {
      const agents = this.o.projectAgents(projectId);
      return Object.keys(agents).length ? agents : null;
    } catch (err) {
      this.log('project agents could not be read', { projectId, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * Writes the project's enabled skills as a local plugin inside the container
   * (spec section 6.19, item 13.3). A failure adds a note, and the session
   * starts without them.
   */
  private async deliverSkills(conversationId: number, projectId: number, handle: RuntimeHandle, processId: string): Promise<string | null> {
    if (!this.o.projectSkills) return null;
    try {
      const skills = this.o.projectSkills(projectId);
      if (skills.length === 0) return null;
      const writer = this.o.skillPlugins ?? new DockerSkillPluginWriter(this.docker);
      return await writer.write(handle, processId, skills);
    } catch (err) {
      this.note(conversationId, `ACC could not give the agent the project's skills: ${errorText(err)}. The agent runs without them.`);
      return null;
    }
  }

  private removeSkills(handle: RuntimeHandle, dir: string): void {
    const writer = this.o.skillPlugins ?? new DockerSkillPluginWriter(this.docker);
    writer.remove(handle, dir).catch((err: unknown) => this.log('the skills plugin could not be removed', { dir, error: errorText(err) }));
  }

  private async startLive(id: number): Promise<Live> {
    const row = this.store.row(id)!;
    const project = this.store.project(row.project_id);
    if (!project) throw new Error('The project no longer exists');
    const task = row.task_id ? this.store.task(row.task_id) : null;
    const { settings, broker } = this.o;

    const handle = await this.o.runtime.ensureRunning(project.id);
    if (this.o.beforeConversation) {
      try {
        await this.o.beforeConversation(project.id);
      } catch (err) {
        this.o.log?.('the checks before a conversation failed', { projectId: project.id, error: errorText(err) });
      }
    }
    const binPath = await this.binaries.ensure(handle);

    if (task) await this.prepareWorktree(id, task.id, handle);
    // M5 decides the folder. A removed worktree falls back to the project folder.
    const folder = task ? this.taskFolder(task) : null;
    const cwd = runtimeCwd(handle, folder?.relPath ?? '');
    let resumeId = row.sdk_session_id;
    if (row.cwd && row.cwd !== cwd && resumeId) {
      // Claude Code finds a session by its folder, so a moved folder starts a new session.
      this.note(id, `The task's folder changed from ${row.cwd} to ${cwd}. ACC starts a new Claude session there.`);
      resumeId = null;
    }

    // GitHub token and commit identity (spec section 6.10, item 3).
    // Only the project's own account counts, and only GitHub has a token here.
    // ACC reads the project again, because the container start took a while.
    const now = this.store.project(project.id) ?? project;
    const account = now.accountProblem ? null : this.accounts.vc(now.vcAccountId);
    if (now.accountProblem) this.note(id, now.accountProblem);
    let ghToken: string | null = null;
    if (account?.kind === 'github') {
      const t = await this.ghToken(handle, account.identifier);
      ghToken = t.token;
      if (!t.token) this.note(id, `ACC could not get a GitHub token for ${account.identifier}: ${t.problem ?? 'unknown reason'}. The agent runs without one.`);
    }

    const models = this.modelIds();
    const providerSetting = parseProviderJson(project.providerJson);
    // "own setup" reads the project's own dev container and Claude settings
    // files, so ACC can tell one that names a provider from one that names
    // none (spec section 6.14, item 3). ACC can't read a volume project's
    // files from outside its container yet, a known gap.
    const ownFiles =
      providerSetting.kind === 'own' && project.storage !== 'volume'
        ? readOwnProvider(project.containerPath, project.containerPath, {
            containerEnv: (handle.kind ?? 'acc') === 'devcontainer' ? handle.inheritedEnv : undefined,
          })
        : null;
    const envResult = buildSessionEnv({
      handle,
      projectProvider: providerSetting,
      defaultProvider: settings.get('sessions.defaultProvider'),
      ownFiles,
      models,
      subagentModel: settings.get('sessions.subagentModel'),
      account,
      ghToken,
    });
    if (envResult.identityOmitted && account) {
      this.note(
        id,
        `The account "${displayNameOf(account)}" has no commit name and email, so ACC started this session without a commit identity. A commit fails until Dave sets them on the Settings page, under Accounts.`,
      );
    }

    // A pin overrides the model rules (spec section 6.20, item 11). An "own
    // setup" project with no pin and no named model stays on Claude Code's
    // own choice, instead of ACC forcing Opus onto it.
    const ownSetupNoPin = envResult.providerSource === 'container' || envResult.providerSource === 'project-files';
    const chosen = row.model ?? task?.modelPin ?? project.modelPin ?? envResult.providerModel ?? (ownSetupNoPin ? null : models.opus);
    const model = chosen ? resolveModelAlias(chosen, models) : undefined;

    const repo = project.hasGit ? await this.repoState(handle, cwd) : EMPTY_REPO_STATE;
    const rules = broker.permissionRules(project.id);
    const append = buildSystemPromptAppend({
      modelGuidance: settings.get('sessions.modelGuidance') || DEFAULT_MODEL_GUIDANCE,
      projectRules: this.store.projectRules(project.id),
      doneCriteria: task?.doneCriteria ?? null,
    });

    const processId = `conv-${id}-${Date.now()}`;
    const skillsDir = await this.deliverSkills(id, project.id, handle, processId);
    const spawner = createDockerSpawner({
      handle,
      binPath,
      allowedEnv: Object.keys(envResult.env),
      processId,
      docker: this.docker,
      onStderr: (text) => this.log('claude stderr', { conversationId: id, text: text.slice(0, 2000) }),
      // If the process dies and the SDK keeps waiting, ACC ends the query itself.
      onExit: (code, signal) => {
        const timer = setTimeout(() => {
          const l = this.live.get(id);
          if (!l || l.spawner !== spawner || l.closing) return;
          l.exitFailure = `The Claude process exited with ${code !== null ? `code ${code}` : `signal ${signal}`}.`;
          void this.forceClose(l);
        }, 3000);
        timer.unref?.();
      },
    });

    const queue = new AsyncQueue<SDKUserMessage>();
    const helpers = new HelperTracker();
    const conversationId = id;
    const agents = this.projectAgentsFor(project.id);

    this.store.update(id, { runtimeContainer: handle.container, cwd, ...(model ? { model } : {}) });
    // The pin can have changed since Dave chose auto mode.
    if (this.store.row(id)!.permission_mode === 'auto' && !this.modesOfModel(model ?? null).includes('auto')) {
      this.note(id, this.autoRefusedText(id));
      this.storeMode(id, FALLBACK_PERMISSION_MODE);
    }

    const options: Options = {
      cwd,
      ...(model ? { model } : {}),
      env: envResult.env,
      // A forced provider (Dave's "default" or "vertex" choice) rides in the
      // flag-tier settings too, so it beats the project's own
      // .claude/settings.json and .claude/settings.local.json env instead of
      // silently losing to them (spec section 6.14, item 3, bug fix).
      ...(Object.keys(envResult.forcedEnv).length > 0 ? { settings: { env: envResult.forcedEnv } } : {}),
      // Spec section 6.7, item 16. ACC reads the row again, because Dave can change the mode during a slow start.
      permissionMode: this.store.row(id)!.permission_mode,
      settingSources: ['user', 'project', 'local'],
      settingsDelivery: 'initialize',
      systemPrompt: { type: 'preset', preset: 'claude_code', append },
      allowedTools: rules.allow,
      disallowedTools: [...rules.deny, ...baselineDenyRules({ baseBranch: task?.baseBranch ?? null, defaultBranch: repo.defaultBranch })],
      ...(resumeId ? { resume: resumeId } : {}),
      ...(agents ? { agents } : {}),
      // ACC project skills arrive as one local plugin (spec section 11, item 17). It loads no MCP servers.
      ...(skillsDir ? { plugins: [{ type: 'local' as const, path: skillsDir, skipMcpDiscovery: true }] } : {}),
      canUseTool: async (toolName, input, opts) => {
        const result = await broker.request({
          conversationId,
          projectId: project.id,
          toolName,
          input,
          toolUseId: opts.toolUseID ?? null,
          agentId: (opts as { agentID?: string }).agentID ?? null,
          suggestions: opts.suggestions,
          decisionReason: opts.decisionReason ?? null,
          helpersActive: helpers.activeCount > 0,
          signal: opts.signal,
        });
        if (toolName !== 'ExitPlanMode' || result?.behavior !== 'allow') return result;
        // An approved plan returns to the mode from before the plan.
        const l = this.live.get(conversationId);
        if (l) l.planApproved = true;
        const mode = this.store.row(conversationId)?.mode_after_plan ?? FALLBACK_PERMISSION_MODE;
        return { ...result, updatedPermissions: [{ type: 'setMode' as const, mode, destination: 'session' as const }] };
      },
      hooks: { PreToolUse: [{ hooks: [this.baselineHook(conversationId, handle, project, task)] }] },
      spawnClaudeCodeProcess: spawner.spawn,
      stderr: (text) => this.log('claude stderr', { conversationId: id, text: text.slice(0, 2000) }),
      ...this.o.extraOptions,
    };

    this.log('starting a Claude process', {
      conversationId: id,
      container: handle.container,
      cwd,
      model: model ?? null,
      resume: resumeId ?? null,
      // Values such as GH_TOKEN never reach the log.
      env: redactEnv(envResult.env),
    });
    const current = this.store.row(id)!;
    const base = {
      totals: {
        inputTokens: current.input_tokens,
        outputTokens: current.output_tokens,
        cacheReadTokens: current.cache_read_tokens,
        cacheCreationTokens: current.cache_creation_tokens,
        costUsd: current.cost_usd,
        numTurns: current.num_turns,
        durationMs: current.duration_ms,
      },
      modelUsage: safeJson<Record<string, ModelUsageTotals>>(current.model_usage_json, {}),
    };

    const q = this.queryFn({ prompt: queue, options });
    const live: Live = {
      conversationId: id,
      projectId: project.id,
      taskId: task?.id ?? null,
      queue,
      q,
      handle,
      spawner,
      skillsDir,
      helpers,
      base,
      stopRequested: false,
      closing: false,
      needsSignIn: false,
      exitFailure: null,
      idleTimer: null,
      modeChange: Promise.resolve(),
      modePending: 0,
      initSeen: false,
      planApproved: false,
      done: Promise.resolve(),
    };
    live.done = this.pump(live);
    this.live.set(id, live);
    this.readListed(live);
    return live;
  }

  private async pump(live: Live): Promise<void> {
    let failure: unknown = null;
    try {
      for await (const msg of live.q) {
        try {
          this.onMessage(live, msg);
        } catch (err) {
          this.log('failed to handle an SDK message', { conversationId: live.conversationId, error: errorText(err) });
        }
      }
    } catch (err) {
      failure = err;
    }
    this.onEnd(live, failure);
  }

  // -------------------------------------------------------------------------
  // Messages

  private onMessage(live: Live, msg: SDKMessage): void {
    const id = live.conversationId;
    if (msg.type === 'stream_event') return;
    const m = msg as SDKMessage & { subtype?: string; parent_tool_use_id?: string | null; uuid?: string; session_id?: string };

    const stored = this.store.appendMessage({
      conversationId: id,
      origin: 'sdk',
      type: m.type,
      subtype: typeof m.subtype === 'string' ? m.subtype : null,
      parentToolUseId: m.parent_tool_use_id ?? null,
      sdkUuid: m.uuid ?? null,
      content: msg,
    });
    this.o.bus.publish('conversation.message', { conversationId: id, message: stored });
    this.o.runtime.markActivity?.(live.projectId);

    const row = this.store.row(id);
    if (!row) return;
    if (m.session_id && row.sdk_session_id !== m.session_id) this.store.update(id, { sdkSessionId: m.session_id });

    if (m.type === 'system' && m.subtype === 'init') {
      const init = m as { model?: string };
      if (init.model && init.model !== row.model) {
        this.store.update(id, { model: init.model });
        this.publishModel(id);
      }
      if (!live.initSeen) {
        live.initSeen = true;
        this.syncMode(live, (m as { permissionMode?: unknown }).permissionMode, true);
      }
    }
    if (m.type === 'system' && m.subtype === 'commands_changed') {
      const commands = (m as { commands?: ListedCommand[] }).commands;
      if (Array.isArray(commands)) {
        this.listed.set(live.projectId, { models: this.listed.get(live.projectId)?.models ?? [], commands: commandInfos(commands) });
        this.o.bus.publish('session.options', { projectId: live.projectId });
      }
    }
    if (m.type === 'system' && m.subtype === 'status') this.syncMode(live, (m as { permissionMode?: unknown }).permissionMode, false);

    if (m.type === 'assistant') {
      const error = (m as { error?: string }).error;
      if (error && SIGN_IN_ERRORS.has(error)) {
        live.needsSignIn = true;
        const text = `Claude Code reported "${error}". The runtime's sign-in has expired or is missing.`;
        this.setState(id, 'needs_signin', text, error);
      } else if (error) {
        this.store.setState(id, row.state, `Claude Code reported "${error}"`);
      }
    }

    // Any reply after a turn ended, as from a background helper, means work again.
    // Claude Code's echo of a local command, such as a model change, is no reply.
    if ((m.type === 'assistant' || (m.type === 'user' && !isLocalCommandEcho(msg))) && row.state === 'idle' && !live.needsSignIn) {
      this.setState(id, 'running');
    }

    const before = live.helpers.activeCount;
    for (const u of live.helpers.observe(msg)) {
      const usage = this.store.upsertHelperUsage({ conversationId: id, projectId: live.projectId, taskId: live.taskId, ...u });
      this.o.bus.publish('usage.helper', { usage });
    }
    if (live.helpers.activeCount !== before) this.helpersChanged(id, before, live.helpers.activeCount);

    if (m.type === 'system' && m.subtype === 'session_state_changed') {
      const state = (m as { state?: string }).state;
      if (state === 'idle') this.turnOver(live);
      else if (state === 'running' && !live.needsSignIn && this.o.broker.openCount(id) === 0) this.setState(id, 'running');
    }

    if (m.type === 'result') {
      this.applyResult(live, m as unknown as ResultLike);
      this.turnOver(live, m as unknown as ResultLike);
    }
  }

  private applyResult(live: Live, r: ResultLike): void {
    const id = live.conversationId;
    const row = this.store.row(id)!;
    // modelUsage and total_cost_usd are running totals for the session. A
    // resumed process restores the session's earlier totals, as the live test
    // showed on 2026-12-23. ACC therefore takes them as they are. If a process
    // did not restore them, which shows as a model whose counts went down,
    // ACC adds them to the totals from before the process instead.
    const reported = r.modelUsage ?? {};
    const restored = Object.entries(live.base.modelUsage).every(
      ([model, prev]) => (reported[model]?.outputTokens ?? -1) >= prev.outputTokens,
    );
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };
    const modelUsage: Record<string, ModelUsageTotals> = restored ? {} : { ...live.base.modelUsage };
    const sum = { ...zero };
    for (const [model, u] of Object.entries(reported)) {
      const prev = restored ? zero : (live.base.modelUsage[model] ?? zero);
      modelUsage[model] = {
        inputTokens: prev.inputTokens + (u.inputTokens ?? 0),
        outputTokens: prev.outputTokens + (u.outputTokens ?? 0),
        cacheReadTokens: prev.cacheReadTokens + (u.cacheReadInputTokens ?? 0),
        cacheCreationTokens: prev.cacheCreationTokens + (u.cacheCreationInputTokens ?? 0),
        costUsd: prev.costUsd + (u.costUSD ?? 0),
      };
      sum.inputTokens += u.inputTokens ?? 0;
      sum.outputTokens += u.outputTokens ?? 0;
      sum.cacheReadTokens += u.cacheReadInputTokens ?? 0;
      sum.cacheCreationTokens += u.cacheCreationInputTokens ?? 0;
      sum.costUsd += u.costUSD ?? 0;
    }
    const base = restored ? { ...zero } : live.base.totals;
    const totals: ConversationTotals = {
      inputTokens: base.inputTokens + sum.inputTokens,
      outputTokens: base.outputTokens + sum.outputTokens,
      cacheReadTokens: base.cacheReadTokens + sum.cacheReadTokens,
      cacheCreationTokens: base.cacheCreationTokens + sum.cacheCreationTokens,
      costUsd: base.costUsd + (typeof r.total_cost_usd === 'number' ? r.total_cost_usd : sum.costUsd),
      // Turns and duration are counted per result.
      numTurns: row.num_turns + (r.num_turns ?? 0),
      durationMs: row.duration_ms + (r.duration_ms ?? 0),
    };
    this.store.setTotals(id, totals, modelUsage);
    this.publishUsage(id);
  }

  /** A turn ended. The conversation goes idle unless a prompt, a sign-in, or an error holds it. */
  private turnOver(live: Live, result?: ResultLike): void {
    const id = live.conversationId;
    if (live.needsSignIn) return;
    if (live.stopRequested) {
      // The interrupted turn's result may arrive after a state message.
      if (result) live.stopRequested = false;
      this.setState(id, 'idle');
      this.armIdleTimer(live);
      return;
    }
    if (this.o.broker.openCount(id) > 0) {
      this.setState(id, 'waiting');
      return;
    }
    if (result?.is_error) {
      const detail = Array.isArray(result.errors) && result.errors.length ? `: ${result.errors.join('; ')}` : '';
      this.setState(id, 'error', `The reply ended with ${result.subtype ?? 'an error'}${detail}`);
      this.armIdleTimer(live);
      return;
    }
    const row = this.store.row(id);
    if (row && row.state === 'error' && !result) return;
    this.setState(id, 'idle', result ? null : undefined);
    this.armIdleTimer(live);
    // A local command such as /context takes no turn, so the agent finished no work.
    if (result && !result.is_error && result.num_turns !== 0) this.replyEnded(live);
  }

  /**
   * Tells Dave that a reply ended. A reply that ends with a question needs his
   * answer, with or without a task (spec section 6.9, item 5). Any other reply
   * only counts as a finished one.
   */
  private replyEnded(live: Live): void {
    const id = live.conversationId;
    const row = live.helpers.activeCount > 0 ? undefined : this.summaries({ id }).conversations[0];
    if (!row?.question || row.finished) return this.maybeTaskDone(live);
    this.o.bus.publish('conversation.question', { conversationId: id, projectId: row.projectId, taskId: row.taskId, question: row.question });
    if (live.taskId !== null && this.store.busyInTask(live.taskId) === 0 && this.store.task(live.taskId)?.status === 'active') this.o.tasks?.setStatus?.(live.taskId, 'waiting');
  }

  /**
   * Raises "finished task" (spec section 5, item 10.5) when the agent ends its
   * work in a task: a reply ended without an error, no helper still works, and
   * no conversation of the task runs or waits on a prompt. The task's status
   * becomes "waiting on Dave". Dave's next message makes it active again.
   * Dave marking the task done himself does not raise it.
   */
  private maybeTaskDone(live: Live): void {
    if (live.taskId === null || live.helpers.activeCount > 0) return;
    const task = this.store.task(live.taskId);
    if (!task || task.status === 'done') return;
    if (this.store.busyInTask(live.taskId) > 0) return;
    this.o.bus.publish('task.done', { taskId: task.id, projectId: task.projectId, title: task.title });
    if (task.status === 'active') this.o.tasks?.setStatus?.(task.id, 'waiting');
  }

  private helpersChanged(id: number, before: number, after: number): void {
    this.store.setActiveHelpers(id, after);
    this.o.bus.publish('conversation.helpers', { conversationId: id, activeHelpers: after });
    if ((before > 0) !== (after > 0)) this.o.broker.setHelpersActive(id, after > 0);
    this.publishUsage(id);
  }

  /**
   * Makes a task's worktree ready for a Claude process or for VS Code. It
   * recreates one that ACC removed, and tells Dave (spec section 6.13, item 18).
   * It repairs absolute links for this runtime (item 8c).
   */
  async prepareWorktree(conversationId: number, taskId: number, handle: RuntimeHandle): Promise<void> {
    if (await this.o.tasks?.restoreWorktree?.(taskId)) {
      this.note(
        conversationId,
        "ACC created this task's worktree again. ACC had removed it because it was empty. The files may be newer than the ones that the agent read before.",
      );
    }
    const task = this.store.task(taskId);
    const folder = task && this.taskFolder(task);
    if (!folder || folder.mode !== 'worktree' || !folder.relPath || folder.worktreeRelative) return;
    const cwd = runtimeCwd(handle, folder.relPath);
    try {
      await this.worktreeRepair(handle, cwd);
    } catch (err) {
      this.note(conversationId, `ACC could not run git worktree repair in ${cwd}: ${errorText(err)}`);
    }
  }

  private taskFolder(task: TaskFacts): { relPath: string; mode: string; worktreeRelative: boolean } {
    if (this.o.tasks) {
      const wf = this.o.tasks.workingFolder(task.id);
      return { relPath: wf.relPath, mode: wf.mode, worktreeRelative: wf.worktreeRelative };
    }
    const removed = task.worktreeRemovedAt !== null;
    return {
      relPath: task.mode === 'worktree' && !removed && task.worktreeRelPath ? task.worktreeRelPath : '',
      mode: task.mode,
      worktreeRelative: task.worktreeRelative,
    };
  }

  private onEnd(live: Live, failure: unknown): void {
    const id = live.conversationId;
    if (this.live.get(id) === live) this.live.delete(id);
    this.clearIdleTimer(live);
    live.queue.end();
    if (live.skillsDir) this.removeSkills(live.handle, live.skillsDir);
    const before = live.helpers.activeCount;
    live.helpers.reset();
    if (before !== 0) this.helpersChanged(id, before, 0);
    this.o.broker.cancelForConversation(id, 'The Claude process ended.');
    const row = this.store.row(id);
    if (!row) return;
    if (live.exitFailure && !this.shuttingDown) {
      this.note(id, `The agent stopped: ${live.exitFailure}`);
      if (!live.needsSignIn) this.setState(id, 'error', live.exitFailure);
      this.publishUsage(id);
      return;
    }
    if (live.closing || this.shuttingDown) {
      if (row.state === 'running' || row.state === 'waiting') this.setState(id, this.shuttingDown ? 'interrupted' : 'idle');
      return;
    }
    if (failure || row.state === 'running' || row.state === 'waiting') {
      const msg = failure ? errorText(failure) : 'The Claude process ended in the middle of a reply.';
      this.note(id, `The agent stopped: ${msg}`);
      if (!live.needsSignIn) this.setState(id, 'error', msg);
    }
    this.publishUsage(id);
  }

  // -------------------------------------------------------------------------
  // Baseline hook (spec section 6.7, item 18)

  private baselineHook(conversationId: number, handle: RuntimeHandle, project: ProjectFacts, task: TaskFacts | null): HookCallback {
    return async (input) => {
      const toolInput = (input as { tool_input?: unknown }).tool_input as { command?: unknown } | undefined;
      const command = toolInput?.command;
      if (typeof command !== 'string') return { continue: true };
      const cwd = (input as { cwd?: string }).cwd ?? handle.workdir;
      let repo: RepoState = EMPTY_REPO_STATE;
      // Quotes can split the word, as in `pu''sh`, so the check ignores them.
      if (/push|send-pack/i.test(command.replace(/['"\\]/g, '')) || (/\b(sf|sfdx)\b/.test(command) && project.productionTargets.length)) {
        repo = await this.repoState(handle, cwd);
      }
      const decision = checkBaseline(command, {
        currentBranch: repo.currentBranch,
        upstream: repo.upstream,
        baseBranch: task?.baseBranch ?? null,
        defaultBranch: repo.defaultBranch,
        productionTargets: project.productionTargets,
        salesforceDefaultTarget: repo.salesforceDefaultTarget,
      });
      if (decision.allowed) return { continue: true };
      const message = this.store.appendMessage({
        conversationId,
        origin: 'acc',
        type: 'acc_baseline_block',
        content: { command, reason: decision.reason },
      });
      this.o.bus.publish('conversation.message', { conversationId, message });
      this.o.bus.publish('conversation.baseline_blocked', { conversationId, command, reason: decision.reason });
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: decision.reason,
        },
      };
    };
  }

  // -------------------------------------------------------------------------
  // State

  private onOpenPrompts(id: number, open: number): void {
    const row = this.store.row(id);
    if (!row) return;
    if (open > 0 && (row.state === 'running' || row.state === 'idle')) this.setState(id, 'waiting');
    else if (open === 0 && row.state === 'waiting' && this.live.has(id)) this.setState(id, 'running');
  }

  private setState(id: number, state: ConversationState, error?: string | null, errorCode?: string): void {
    const previous = this.store.setState(id, state, error);
    if (previous === null) return;
    const row = this.store.row(id)!;
    // M2's idle timer must not stop a runtime while a conversation works in it.
    const busy = (s: ConversationState) => s === 'running' || s === 'waiting';
    if (busy(state) && !busy(previous)) this.o.runtime.conversationActive?.(row.project_id, id);
    if (!busy(state) && busy(previous)) this.o.runtime.conversationIdle?.(row.project_id, id);
    if (previous !== state || error !== undefined) {
      const live = this.live.get(id);
      const runtimeId = live?.handle.container ?? row.runtime_container ?? undefined;
      this.o.bus.publish('conversation.state', {
        conversationId: id,
        projectId: row.project_id,
        state,
        ...((state === 'error' || state === 'needs_signin') && row.last_error ? { error: row.last_error } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(runtimeId ? { runtimeId } : {}),
        activeHelpers: row.active_helpers,
      });
    }
  }

  private publishUsage(id: number): void {
    const c = this.store.get(id);
    if (!c) return;
    this.o.bus.publish('conversation.usage', { conversationId: id, totals: c.totals, modelUsage: c.modelUsage, activeHelpers: c.activeHelpers });
  }

  private note(id: number, text: string): void {
    const message = this.store.appendMessage({ conversationId: id, origin: 'acc', type: 'acc_note', content: { text } });
    this.o.bus.publish('conversation.message', { conversationId: id, message });
  }

  private armIdleTimer(live: Live): void {
    this.clearIdleTimer(live);
    const minutes = this.o.settings.get('sessions.idleCloseMinutes');
    if (!(minutes > 0)) return;
    live.idleTimer = setTimeout(() => {
      const row = this.store.row(live.conversationId);
      if (row && row.state !== 'running' && row.state !== 'waiting') void this.close(live.conversationId);
    }, minutes * 60_000);
    live.idleTimer.unref?.();
  }

  private clearIdleTimer(live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
  }

  private async forceClose(live: Live): Promise<void> {
    live.closing = true;
    this.clearIdleTimer(live);
    live.queue.end();
    try {
      live.q.close();
    } catch {
      // Already closed.
    }
    await live.spawner?.killInner('TERM');
    const ended = await Promise.race([live.done.then(() => true), sleep(5_000).then(() => false)]);
    if (!ended) await live.spawner?.killInner('KILL');
  }
}

interface ResultLike {
  subtype?: string;
  is_error?: boolean;
  errors?: string[];
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  modelUsage?: Record<
    string,
    { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; costUSD?: number }
  >;
}

/** The working folder inside the runtime: the task's folder relative to the project, or the project folder. */
export function runtimeCwd(handle: RuntimeHandle, relPath: string): string {
  const rel = relPath.replace(/^\/+|\/+$/g, '');
  if (!rel || rel.split('/').includes('..')) return handle.workdir;
  return path.posix.join(handle.workdir, rel);
}

function defaultWorktreeRepair(docker: DockerClient): (handle: RuntimeHandle, worktreeDir: string) => Promise<void> {
  return async (handle, worktreeDir) => {
    const r = await docker.exec(
      handle.container,
      ['git', '-c', 'safe.directory=*', '-C', handle.workdir, 'worktree', 'repair', worktreeDir],
      { user: handle.remoteUser, timeoutMs: 30_000 },
    );
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git exited with ${r.code}`);
  };
}

function defaultGhToken(docker: DockerClient): GhTokenFetcher {
  return async (handle, login) => {
    try {
      const r = await docker.exec(handle.container, ['gh', 'auth', 'token', '--user', login], { user: handle.remoteUser, timeoutMs: 20_000 });
      const token = r.stdout.trim();
      if (r.code === 0 && token) return { token };
      return { token: null, problem: r.stderr.trim().split('\n')[0] || `gh exited with ${r.code}` };
    } catch (err) {
      return { token: null, problem: errorText(err) };
    }
  };
}

function titleFrom(text: string): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref?.());
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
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
