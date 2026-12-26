// The runtime manager (spec sections 6.1, 6.4, 6.5, 6.17 item 4, and 10).
//
// It turns a project into a running container that other modules can
// `docker exec` into. A project runs either in its repo's own dev container
// or in an ACC container that ACC builds from its own definition.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import './events.js';
import type { EventBus } from '../../shared/events.js';
import type {
  AccAddon,
  AccSwitchPreview,
  AccTemplate,
  CapabilityResult,
  DefinitionPlan,
  RuntimeHandle,
  RuntimeKind,
  RuntimeState,
  RuntimeStatus,
} from '../../shared/runtime.js';
import type { Project } from '../../shared/types.js';
import { AccountsStore, displayNameOf, type VcAccount } from '../accounts/store.js';
import { PROVIDER_VARS } from '../../shared/providers.js';
import type { Instance } from '../config.js';
import type { Db } from '../db/index.js';
import type { ProjectsStore } from '../projects-store.js';
import { parseProviderJson } from '../providers/store.js';
import { accContainerName, accImageTag, planAccContainer, type AccContainerPlan } from './acc-container.js';
import { evaluateCapability, findExposedProjects } from './capability.js';
import type { CommandResult, CommandRunner } from './command.js';
import {
  DEFAULT_IDLE_MS,
  DEFAULT_VOLUMES,
  LABELS,
  TARGETS,
  VSCODE_USER,
  loginMount,
  gitSupportsRelativeWorktrees,
  type VolumeNames,
} from './constants.js';
import {
  hashText,
  planDefinition,
  previewDefinition,
  readDefinition,
  renderDefinition,
  usesBaseImageOnly,
  validateChoice,
  writeDefinition,
  type Definition,
  type DefinitionPreview,
} from './definitions.js';
import { CannotBuildError, OPEN_IN_VSCODE_HINT, buildDevcontainer } from './devcontainer-build.js';
import {
  LOCAL_FOLDER_LABEL,
  hostRelative,
  parseDevcontainerMetadata,
  pickDevcontainer,
  resolveFolders,
  resolveRemoteUser,
  METADATA_LABEL,
} from './devcontainer.js';
import { Docker, type ContainerInfo, type ExecOptions } from './docker.js';
import { ensureGitSafeDirectory, isVsCodeAttached, probeContainer, readContainerClaudeMd, type ProbeFacts } from './probe.js';
import { RuntimeStore, type RuntimeRecord } from './store.js';

/** A runtime failure with a plain-English next step for Dave. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly hint: string | null = null,
    readonly statusCode = 409,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

/** A confirm call whose plan key no longer matches (milestone M17). It carries the new preview. */
export class DefinitionConflictError extends RuntimeError {
  constructor(readonly preview: DefinitionPlan) {
    super('The definition changed since the preview. Check the new preview and confirm again.', null, 409);
    this.name = 'DefinitionConflictError';
  }
}

export interface RuntimeManagerOptions {
  db: Db;
  projects: ProjectsStore;
  bus: EventBus;
  instance: Instance;
  docker: Docker;
  /** Runs the devcontainer CLI. Defaults to the Docker runner. */
  cli?: CommandRunner;
  devcontainerBinary?: string;
  /** HOST_USERPROFILE, the host's home folder. */
  hostUserProfile: string | null;
  /** ACC's own view of the host's ~/.claude, where CLAUDE.md and style-examples.md are bind-mounted (spec 7.3). */
  localClaudeDir: string;
  /** `_agent-command-center/containers`, where per-project definitions live. */
  definitionsDir: string;
  /** The folder that holds the acc-runner Dockerfile. */
  runnerContextDir: string;
  /** The acc-runner image tag. */
  baseImage: string;
  volumes?: VolumeNames;
  /** Provider variables for the default provider (spec section 6.14, item 2). */
  providerDefaults: () => Record<string, string>;
  /** Labels added to every container and image ACC creates, such as acc.test=true. */
  extraLabels?: Record<string, string>;
  network?: string | null;
  idleMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface RuntimeExecOptions {
  /** Defaults to the handle's remote user. */
  user?: string;
  /** Defaults to the handle's project folder. */
  cwd?: string;
  /** Passed as `-e NAME` without a value, so values stay off the command line. */
  env?: Record<string, string>;
  input?: string | Buffer;
  timeoutMs?: number;
  onOutput?: ExecOptions['onOutput'];
}

export interface StopResult {
  stopped: boolean;
  reason: string;
}

export class RuntimeManager {
  readonly store: RuntimeStore;
  readonly volumes: VolumeNames;
  readonly docker: Docker;
  /** The accounts and their login volumes (Phase 8 spec section 5). */
  private readonly accounts: AccountsStore;
  private readonly inFlight = new Map<number, Promise<RuntimeHandle>>();
  /** Removals of a container that still holds an old account's login. A start waits for them. */
  private readonly dropping = new Map<number, Promise<boolean>>();
  private readonly active = new Map<number, Set<string>>();
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private runnerBuild: Promise<void> | null = null;

  constructor(private readonly opts: RuntimeManagerOptions) {
    this.store = new RuntimeStore(opts.db);
    this.accounts = new AccountsStore(opts.db);
    this.volumes = opts.volumes ?? DEFAULT_VOLUMES;
    this.docker = opts.docker;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(msg: string, extra?: Record<string, unknown>): void {
    this.opts.log?.(msg, extra);
  }

  private project(projectId: number): Project {
    const p = this.opts.projects.get(projectId);
    if (!p) throw new RuntimeError('Project not found.', null, 404);
    return p;
  }

  /** The kind that ACC uses for a project: Dave's choice, else the repo's dev container when it has one. */
  choiceFor(project: Project): RuntimeKind {
    // A volume project can't use the devcontainer CLI, which needs a host folder (milestone M19).
    if (project.storage === 'volume') return 'acc';
    const settings = this.store.projectSettings(project.id);
    const stored = settings?.runtime ?? project.runtime;
    if (stored === 'devcontainer' && project.hasDevcontainer && project.kind !== 'created') return 'devcontainer';
    if (stored === 'acc') return 'acc';
    return project.hasDevcontainer && project.kind !== 'created' ? 'devcontainer' : 'acc';
  }

  // ---------------------------------------------------------------------
  // Public interface
  // ---------------------------------------------------------------------

  /**
   * Starts the project's container when needed and returns a handle. Calls for
   * the same project share one start. The first start of a repo dev container
   * also runs the capability check and stores its result (spec 6.4, item 6).
   */
  ensureRunning(projectId: number): Promise<RuntimeHandle> {
    const pending = this.inFlight.get(projectId);
    if (pending) return pending;
    const p = this.ensureRunningNow(projectId).finally(() => this.inFlight.delete(projectId));
    this.inFlight.set(projectId, p);
    return p;
  }

  /** Whether a start of the project's container is under way. Every caller of that start shares its container. */
  isStarting(projectId: number): boolean {
    return this.inFlight.has(projectId);
  }

  /** Returns a handle when the container already runs, without starting anything. */
  async getHandle(projectId: number): Promise<RuntimeHandle | null> {
    const rec = this.store.get(projectId);
    if (!rec?.containerId || rec.state !== 'running') return null;
    const info = await this.docker.inspect(rec.containerId);
    if (!info?.running) return null;
    return this.handleFrom(rec, info);
  }

  /** Runs a command inside the project's container as the remote user. */
  exec(handle: RuntimeHandle, argv: string[], opts: RuntimeExecOptions = {}): Promise<CommandResult> {
    return this.docker.exec(handle.containerId, argv, {
      user: opts.user ?? handle.remoteUser,
      workdir: opts.cwd ?? handle.projectFolder,
      env: opts.env,
      input: opts.input,
      timeoutMs: opts.timeoutMs,
      onOutput: opts.onOutput,
    });
  }

  /**
   * Stops a project's container. It refuses when the container carries the
   * other instance's label or when ACC did not start it (spec 6.17, item 4,
   * and 6.4, "Idle containers"). It also refuses while a conversation is
   * active, unless `force` is set.
   */
  async stop(projectId: number, opts: { force?: boolean } = {}): Promise<StopResult> {
    const rec = this.store.get(projectId);
    if (!rec?.containerId) return { stopped: false, reason: 'ACC has no container for this project.' };
    const info = await this.docker.inspect(rec.containerId);
    if (!info) {
      this.setState(projectId, rec.kind ?? 'acc', 'missing', rec.containerName);
      return { stopped: false, reason: 'The container no longer exists.' };
    }
    if (!info.running) {
      this.setState(projectId, rec.kind ?? 'acc', 'stopped', info.name);
      return { stopped: false, reason: 'The container is not running.' };
    }
    const refusal = this.stopRefusal(rec, info);
    if (refusal) return { stopped: false, reason: refusal };
    if (!opts.force && this.activeCount(projectId) > 0) {
      return { stopped: false, reason: 'A conversation is still active in this container.' };
    }
    await this.docker.stop(info.id);
    this.setState(projectId, rec.kind ?? 'acc', 'stopped', info.name);
    return { stopped: true, reason: 'ACC stopped the container.' };
  }

  /**
   * Removes the project's ACC container, for example before ACC deletes the
   * project's volume (milestone M19). It touches only a container that this
   * instance created for this project, and it refuses while a conversation is
   * active.
   */
  async removeAccContainer(projectId: number): Promise<{ removed: boolean; name: string }> {
    const project = this.project(projectId);
    const name = accContainerName(this.opts.instance, project.slug);
    if (this.activeCount(projectId) > 0) throw new RuntimeError('A conversation is still active in this container. Stop it first.', null, 409);
    const info = await this.docker.inspect(name);
    if (!info) return { removed: false, name };
    this.assertOwnAccContainer(info);
    if (info.labels[LABELS.projectId] !== String(projectId)) {
      throw new RuntimeError(`The container ${name} belongs to another project, so ACC leaves it alone.`, null, 409);
    }
    await this.docker.remove(info.id);
    this.setState(projectId, 'acc', 'missing', name);
    return { removed: true, name };
  }

  /**
   * Removes the project's ACC container when it still mounts the login volume
   * of an account that the project no longer uses (Phase 8 spec section 5.2,
   * item 1). It leaves a container that VS Code may be attached to.
   * ensureRunning() then refuses that container while it still holds the old
   * login. A start that is under way reads the new account itself.
   */
  dropAccContainer(projectId: number, login: string): Promise<boolean> {
    const p = this.dropNow(projectId, login).finally(() => {
      if (this.dropping.get(projectId) === p) this.dropping.delete(projectId);
    });
    this.dropping.set(projectId, p);
    return p;
  }

  private async dropNow(projectId: number, login: string): Promise<boolean> {
    if (this.isStarting(projectId)) return false;
    const info = await this.docker.inspect(accContainerName(this.opts.instance, this.project(projectId).slug));
    if (!info || !info.mounts.some((m) => m.type === 'volume' && m.name === login)) return false;
    const rec = this.store.get(projectId);
    if (info.running && (rec === null || !this.startedByAcc(rec, info) || this.activeCount(projectId) > 0)) return false;
    this.assertOwnAccContainer(info);
    if (info.labels[LABELS.projectId] !== String(projectId)) return false;
    await this.docker.remove(info.id);
    this.setState(projectId, 'acc', 'missing', info.name);
    return true;
  }

  /** The name of the project's ACC container. */
  accContainerName(projectId: number): string {
    return accContainerName(this.opts.instance, this.project(projectId).slug);
  }

  /** What the project page shows. It refreshes the running state from Docker. */
  async status(projectId: number): Promise<RuntimeStatus> {
    const project = this.project(projectId);
    const settings = this.store.projectSettings(projectId);
    let rec = this.store.get(projectId);
    if (rec?.containerId && (rec.state === 'running' || rec.state === 'stopped')) {
      try {
        const info = await this.docker.inspect(rec.containerId);
        const state: RuntimeState = !info ? 'missing' : info.running ? 'running' : 'stopped';
        if (state !== rec.state) rec = this.store.update(projectId, { state });
      } catch {
        // Docker may be unreachable. Keep the stored state.
      }
    }
    return {
      projectId,
      choice: this.choiceFor(project),
      choicePending: settings?.choicePending ?? false,
      recommended: rec?.recommended ?? null,
      state: rec?.state ?? 'unknown',
      containerName: rec?.containerName ?? null,
      template: settings?.template ?? null,
      addons: settings?.addons ?? [],
      lastError: rec?.lastError ?? null,
      hint: rec?.hint ?? null,
      capability: rec?.capability ?? null,
      startedAt: rec?.startedAt ?? null,
      lastActivityAt: rec?.lastActivityAt ?? null,
    };
  }

  /** The last stored capability result, or null before the first check. */
  lastCapability(projectId: number): CapabilityResult | null {
    return this.store.get(projectId)?.capability ?? null;
  }

  /**
   * Runs the capability check on the project's repo dev container (spec 6.4).
   * It finds, starts, or builds that container first. The result is stored,
   * and the recommendation follows it: the repo's container when no item
   * fails, and the ACC container otherwise.
   */
  async checkCapability(projectId: number): Promise<CapabilityResult> {
    const project = this.project(projectId);
    if (!project.hasDevcontainer) throw new RuntimeError('This project has no dev container of its own to check.', null, 400);
    // When the project uses its ACC container, the runtime row keeps tracking
    // that container. The check then only stores its result, and ACC stops a
    // repo container that it started just for the check.
    const record = this.choiceFor(project) === 'devcontainer';
    const { info, probe, remoteUser, startedNow } = await this.startDevcontainer(project, record);
    try {
      return await this.runCapability(project, info, probe, remoteUser);
    } finally {
      if (!record && startedNow && !this.otherInstanceLabel(info)) {
        await this.docker.stop(info.id).catch((e: unknown) => this.log('could not stop the checked container', { error: String(e) }));
      }
    }
  }

  /** Stores Dave's container choice (spec 6.4, "both kinds", item 5). */
  chooseContainer(projectId: number, kind: RuntimeKind): RuntimeStatus['choice'] {
    const project = this.project(projectId);
    if (kind === 'devcontainer' && !project.hasDevcontainer) {
      throw new RuntimeError('This project has no dev container of its own.', null, 400);
    }
    if (kind === 'devcontainer' && project.kind === 'created') {
      throw new RuntimeError('Projects that ACC created run in ACC containers (spec section 12, item 49).', null, 400);
    }
    if (kind === 'devcontainer' && project.storage === 'volume') {
      throw new RuntimeError(
        "This project lives in an ACC volume, so it runs in an ACC container. The devcontainer CLI needs a folder on the host (milestone M19).",
        null,
        400,
      );
    }
    this.store.setChoice(projectId, kind);
    this.opts.bus.publish('runtime.settings', { projectId });
    return kind;
  }

  /**
   * Previews or writes a project's ACC definition. ACC writes the files in
   * containers/<slug>/ only when `confirm` is true, after Dave saw the
   * preview (spec section 10, item 5).
   */
  setDefinition(
    projectId: number,
    template: AccTemplate | null,
    addons: AccAddon[],
    confirm: boolean,
    planKey?: string,
  ): { written: boolean; preview: DefinitionPlan } {
    const project = this.project(projectId);
    const unique = [...new Set(addons)];
    try {
      validateChoice(template, unique);
    } catch (err) {
      throw new RuntimeError((err as Error).message, null, 400);
    }
    const def = this.render(project, template, unique);
    const plan = planDefinition(this.opts.definitionsDir, project.slug, def);
    if (!confirm) return { written: false, preview: plan };
    // The route always sends the key of the preview that Dave saw (milestone
    // M17). Project creation confirms through its own creation plan instead.
    if (planKey !== undefined && planKey !== plan.planKey) throw new DefinitionConflictError(plan);
    writeDefinition(this.opts.definitionsDir, project.slug, def);
    this.store.setTemplate(projectId, template, unique);
    this.opts.bus.publish('runtime.settings', { projectId });
    return { written: true, preview: { ...plan, changed: false, files: plan.files.map((f) => ({ ...f, existed: true, before: f.content, changed: false })) } };
  }

  /**
   * Describes what "Use an ACC container instead" would do (spec section 6.4,
   * item 7). It builds the same plan that `docker run` would use, but it
   * starts, builds, and writes nothing (milestone M17).
   */
  async accPreview(projectId: number): Promise<AccSwitchPreview> {
    const project = this.project(projectId);
    let plan: AccContainerPlan;
    try {
      plan = await this.planFor(projectId);
    } catch (err) {
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError((err as Error).message, 'Change the template or add-ons on the project page.', 409);
    }
    const def = this.definitionFor(project);
    const account = this.accountOf(project);
    const login = loginMount(account);
    const nested = plan.mounts.filter((m) => m.type === 'volume' && m.source === null).length;
    const what = def.template ? `the ${def.template} template` : 'the base image';
    const extras = def.addons.length > 0 ? ` with the ${def.addons.join(' and ')} add-on${def.addons.length > 1 ? 's' : ''}` : '';
    const sentences = [
      'ACC stores the choice in its own database. It changes no file in the repo.',
      `New conversations run in the container ${plan.name}. ACC builds it from ${what}${extras}.`,
      `The container mounts only the project folder at ${plan.workspaceFolder}, the shared Claude and gcloud volumes, and the host's global CLAUDE.md read-only.`,
      account && login
        ? `It mounts only the login volume ${login.volume}, which belongs to the account ${displayNameOf(account)}. It mounts no other account's login.`
        : account
          ? `It mounts no login volume, because the account ${displayNameOf(account)} is a NAS account and its key stays in ACC.`
          : (project.accountProblem ?? 'It mounts no login volume, because the project has no version control account.'),
      ...(nested > 0 ? [`It hides ${nested === 1 ? 'one nested project folder' : `${nested} nested project folders`} behind empty volumes.`] : []),
      "The repo's dev container keeps running. ACC does not stop it or change it.",
      'Conversations that already run stay in the container where they started.',
      'You can switch back on the project settings page.',
    ];
    return {
      projectId,
      containerName: plan.name,
      image: plan.image,
      workspaceFolder: plan.workspaceFolder,
      template: def.template,
      addons: def.addons,
      mounts: plan.mounts.map((m) => ({ type: m.type, source: m.source, target: m.target, readonly: m.readonly, purpose: m.purpose })),
      envNames: Object.keys(plan.env).sort(),
      sentences,
      // A sentence above already says why there is no login volume.
      notes: login ? plan.notes : plan.notes.filter((n) => !/gets no login/.test(n)),
    };
  }

  /** Marks a conversation as working. A container with a working conversation never idles out. */
  conversationActive(projectId: number, conversationId: string | number): void {
    let set = this.active.get(projectId);
    if (!set) this.active.set(projectId, (set = new Set()));
    set.add(String(conversationId));
    this.touch(projectId);
  }

  /** Marks a conversation as idle. The idle timer counts from the last one (spec 6.4, "Idle containers"). */
  conversationIdle(projectId: number, conversationId: string | number): void {
    const set = this.active.get(projectId);
    set?.delete(String(conversationId));
    if (set && set.size === 0) this.active.delete(projectId);
    this.touch(projectId);
  }

  /** Records activity now, which restarts the idle timer. */
  touch(projectId: number): void {
    if (!this.store.get(projectId)) return;
    this.store.update(projectId, { lastActivityAt: new Date(this.now()).toISOString() });
  }

  activeCount(projectId: number): number {
    return this.active.get(projectId)?.size ?? 0;
  }

  /** Starts the idle timer. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweepIdle().catch((e: unknown) => this.log('idle sweep failed', { error: String(e) })), this.opts.sweepIntervalMs ?? 60_000);
    this.timer.unref();
  }

  stopTimers(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Stops containers whose last conversation went idle long enough ago. A
   * container that ACC did not start, that carries the other instance's
   * label, or that VS Code is attached to stays running. Returns the IDs of
   * the projects it stopped.
   */
  async sweepIdle(): Promise<number[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    const stopped: number[] = [];
    try {
      const idleMs = this.opts.idleMs ?? DEFAULT_IDLE_MS;
      for (const rec of this.store.list()) {
        if (rec.state !== 'running' || !rec.containerId) continue;
        if (this.activeCount(rec.projectId) > 0 || this.inFlight.has(rec.projectId)) continue;
        const last = Date.parse(rec.lastActivityAt ?? rec.startedAt ?? rec.updatedAt);
        if (Number.isFinite(last) && this.now() - last < idleMs) continue;
        const info = await this.docker.inspect(rec.containerId);
        if (!info || !info.running) {
          this.store.update(rec.projectId, { state: info ? 'stopped' : 'missing' });
          continue;
        }
        if (this.stopRefusal(rec, info)) continue;
        if (await isVsCodeAttached(this.docker, info.id)) continue;
        await this.docker.stop(info.id);
        this.setState(rec.projectId, rec.kind ?? 'acc', 'stopped', info.name);
        this.opts.bus.publish('runtime.idle-stopped', { projectId: rec.projectId, containerName: info.name });
        stopped.push(rec.projectId);
      }
    } finally {
      this.sweeping = false;
    }
    return stopped;
  }

  /** The acc-runner image tag. The GitHub login volume check runs its throwaway containers from it (milestone M18). */
  get runnerImage(): string {
    return this.opts.baseImage;
  }

  /** Labels for every container ACC creates, such as acc.test=true in tests (milestone M18). */
  get extraLabels(): Record<string, string> {
    return { ...(this.opts.extraLabels ?? {}) };
  }

  /** Builds the acc-runner base image (spec section 6.4, item 3). Calls that overlap share one build. */
  buildRunner(): Promise<void> {
    this.runnerBuild ??= this.buildRunnerNow().finally(() => (this.runnerBuild = null));
    return this.runnerBuild;
  }

  private async buildRunnerNow(): Promise<void> {
    const dockerfile = path.join(this.opts.runnerContextDir, 'Dockerfile');
    if (!existsSync(dockerfile)) throw new RuntimeError(`The acc-runner Dockerfile is missing at ${dockerfile}.`);
    const args = ['build', '--tag', this.opts.baseImage, '--label', `${LABELS.kind}=acc-runner`];
    for (const [k, v] of Object.entries(this.opts.extraLabels ?? {})) args.push('--label', `${k}=${v}`);
    args.push(this.opts.runnerContextDir);
    const r = await this.docker.raw(args, { timeoutMs: 45 * 60_000, onOutput: (c) => this.emitLog(null, c) });
    if (r.code !== 0) throw new RuntimeError(`Building ${this.opts.baseImage} failed: ${lastLines(r.stderr || r.stdout)}`);
  }

  // ---------------------------------------------------------------------
  // Starting containers
  // ---------------------------------------------------------------------

  private async ensureRunningNow(projectId: number): Promise<RuntimeHandle> {
    const project = this.project(projectId);
    const kind = this.choiceFor(project);
    if (!project.hostPath && project.storage !== 'volume') {
      const err = new RuntimeError(
        'ACC does not know the host path of this project.',
        'Set HOST_WORKSPACE_DIR to the host path of the workspace and restart ACC (spec section 6.5).',
      );
      this.fail(projectId, kind, null, err);
      throw err;
    }
    const before = this.store.get(projectId);
    await this.dropping.get(projectId)?.catch(() => false);
    try {
      const handle = kind === 'devcontainer' ? await this.ensureDevcontainer(project) : await this.ensureAcc(project);
      this.store.update(projectId, { lastActivityAt: new Date(this.now()).toISOString() });
      // The alert wiring (M4) resolves a runtime_failed alert and re-arms the
      // sign-in checks on this event, so it fires only when the container
      // became ready, not on every call.
      const changed = !before || before.state !== 'running' || before.containerId !== handle.containerId || before.startedAt !== this.store.get(projectId)?.startedAt;
      if (changed) this.opts.bus.publish('runtime.ready', { runtimeId: handle.containerName, projectId });
      return handle;
    } catch (err) {
      this.fail(projectId, kind, this.store.get(projectId)?.containerName ?? null, err);
      throw err;
    }
  }

  private async findRepoContainer(hostPath: string): Promise<ContainerInfo | null> {
    const ids = await this.docker.listIds([`label=${LOCAL_FOLDER_LABEL}`]);
    const infos = await this.docker.inspectMany(ids);
    return pickDevcontainer(infos, hostPath);
  }

  /** Finds, starts, or builds the repo dev container, then probes it. */
  private async startDevcontainer(
    project: Project,
    record = true,
  ): Promise<{ info: ContainerInfo; probe: ProbeFacts; remoteUser: string; startedNow: boolean }> {
    const hostPath = project.hostPath;
    if (!hostPath) throw new RuntimeError('ACC does not know the host path of this project.', 'Set HOST_WORKSPACE_DIR and restart ACC (spec section 6.5).');
    const projectId = project.id;
    const setState = (state: RuntimeState) => {
      if (record) this.setState(projectId, 'devcontainer', state, null);
    };
    setState('starting');
    let info = await this.findRepoContainer(hostPath);
    let startedNow = false;
    if (!info) {
      if (!project.hasDevcontainer) throw new RuntimeError('The project has no dev container config.', null, 400);
      setState('building');
      const up = await buildDevcontainer({
        runner: this.opts.cli ?? this.docker.runner,
        binary: this.opts.devcontainerBinary,
        projectContainerPath: project.containerPath,
        projectHostPath: hostPath,
        hostUserProfile: this.opts.hostUserProfile,
        onOutput: (c) => this.emitLog(projectId, c),
      });
      info = await this.docker.inspect(up.containerId);
      if (!info) throw new RuntimeError('The devcontainer CLI reported a container that Docker can not find.', OPEN_IN_VSCODE_HINT);
      startedNow = true;
    } else if (!info.running) {
      this.assertNotOtherInstance(info);
      await this.docker.start(info.id);
      info = (await this.docker.inspect(info.id)) ?? info;
      startedNow = true;
    }
    if (!info.running) throw new RuntimeError(`The container ${info.name} did not start.`, OPEN_IN_VSCODE_HINT);

    const meta = parseDevcontainerMetadata(info.labels[METADATA_LABEL]);
    const remoteUser = resolveRemoteUser(meta, info);
    const probe = await probeContainer(this.docker, info.id, remoteUser, this.githubLogins());
    if (record) this.recordStart(project.id, 'devcontainer', info, startedNow);
    return { info, probe, remoteUser, startedNow };
  }

  private async ensureDevcontainer(project: Project): Promise<RuntimeHandle> {
    const { info, probe, remoteUser } = await this.startDevcontainer(project);
    if (!probe.arch) {
      throw new RuntimeError(`The container runs on "${probe.machine}", and ACC has Claude binaries only for x64 and arm64.`, null);
    }
    const meta = parseDevcontainerMetadata(info.labels[METADATA_LABEL]);
    const folders = resolveFolders(info.mounts, project.hostPath!, meta);
    if (project.hasGit) {
      const added = await ensureGitSafeDirectory(this.docker, info.id, remoteUser, folders.projectFolder);
      if (added) this.log('added a git safe.directory entry', { container: info.name, folder: folders.projectFolder });
    }
    const rec = this.store.update(project.id, {
      kind: 'devcontainer',
      state: 'running',
      containerId: info.id,
      containerName: info.name,
      remoteUser,
      remoteHome: probe.home || null,
      workspaceFolder: folders.workspaceFolder,
      projectFolder: folders.projectFolder,
      arch: probe.arch,
      libc: probe.libc,
      gitVersion: probe.gitVersion,
      lastError: null,
      hint: null,
    });
    if (!rec.capability || rec.capabilityContainerId !== info.id) {
      await this.runCapability(project, info, probe, remoteUser);
    }
    this.publishState(project.id, 'devcontainer', 'running', info.name, null, null);
    return this.handleFrom(this.store.get(project.id)!, info, providerEnvFromContainer(info, meta));
  }

  private async runCapability(project: Project, info: ContainerInfo, probe: ProbeFacts, remoteUser: string): Promise<CapabilityResult> {
    const settings = this.store.projectSettings(project.id);
    const accDefinition =
      readDefinitionSafe(this.opts.definitionsDir, project.slug, this.volumes) ??
      (settings && (settings.template || settings.addons.length > 0) ? this.render(project, settings.template, settings.addons) : null);
    const others = this.opts.projects.list().filter((p) => p.id !== project.id);
    const result = evaluateCapability({
      containerName: info.name,
      remoteUser,
      probe,
      mounts: info.mounts,
      env: info.env,
      account: this.accountOf(project),
      volumes: this.volumes,
      loginVolumes: this.loginVolumes(),
      accDefinition,
      containerClaudeMd: await readContainerClaudeMd(this.docker, info.id, remoteUser),
      hostClaudeMd: readTextOrNull(path.join(this.opts.localClaudeDir, 'CLAUDE.md')),
      exposedProjects: findExposedProjects(info.mounts, project.hostPath!, others),
      checkedAt: new Date(this.now()).toISOString(),
    });
    const recommended: RuntimeKind = result.overall === 'fail' ? 'acc' : 'devcontainer';
    this.store.update(project.id, { capability: result, capabilityContainerId: info.id, recommended });
    this.opts.bus.publish('runtime.capability', { projectId: project.id, result, recommended });
    return result;
  }

  /**
   * Previews the definition of a project that does not exist yet, such as a
   * project in the creation form (spec section 6.11, item 3). It writes
   * nothing. Returns null when the choice needs no definition files.
   */
  previewNewDefinition(slug: string, template: AccTemplate | null, addons: AccAddon[]): DefinitionPreview | null {
    const unique = [...new Set(addons)];
    try {
      validateChoice(template, unique);
    } catch (err) {
      throw new RuntimeError((err as Error).message, null, 400);
    }
    if (template === null && unique.length === 0) return null;
    const def = renderDefinition({ slug, template, addons: unique, baseImage: this.opts.baseImage, volumes: this.volumes });
    return previewDefinition(this.opts.definitionsDir, slug, def);
  }

  /** The folder that holds per-project definitions, `containers/` in ACC's repo. */
  get definitionsDir(): string {
    return this.opts.definitionsDir;
  }

  private render(project: Project, template: AccTemplate | null, addons: AccAddon[]): Definition {
    return renderDefinition({ slug: project.slug, template, addons, baseImage: this.opts.baseImage, volumes: this.volumes });
  }

  /** The definition for a project: the file in containers/<slug>/, else one rendered from the project's settings. */
  definitionFor(project: Project): Definition {
    const fromFile = readDefinition(this.opts.definitionsDir, project.slug, this.volumes);
    if (fromFile) return fromFile;
    const settings = this.store.projectSettings(project.id);
    return this.render(project, settings?.template ?? null, settings?.addons ?? []);
  }

  /** Builds the `docker run` plan without running it. The project page and the tests use it. */
  async planFor(projectId: number, imageId?: string): Promise<AccContainerPlan> {
    const project = this.project(projectId);
    if (!project.hostPath && !project.volumeName) throw new RuntimeError('ACC does not know the host path of this project.');
    const def = this.definitionFor(project);
    const image = usesBaseImageOnly(def) ? this.opts.baseImage : accImageTag(this.opts.instance, project.slug);
    return planAccContainer({
      instance: this.opts.instance,
      project: { id: project.id, slug: project.slug, hostPath: project.hostPath, volumeName: project.volumeName },
      account: this.accountOf(project),
      nestedRelPaths: this.nestedRelPaths(project),
      hostUserProfile: this.opts.hostUserProfile,
      hostFiles: {
        claudeMd: existsSync(path.join(this.opts.localClaudeDir, 'CLAUDE.md')),
        styleExamples: existsSync(path.join(this.opts.localClaudeDir, 'style-examples.md')),
      },
      volumes: this.volumes,
      definition: def,
      providerEnv: this.providerEnv(project.id),
      image,
      imageId,
      extraLabels: this.opts.extraLabels,
      network: this.opts.network ?? null,
    });
  }

  /** Other projects whose folders lie inside this one, relative to it. */
  nestedRelPaths(project: Project): string[] {
    const out: string[] = [];
    for (const p of this.opts.projects.list()) {
      if (p.id === project.id || !p.hostPath || !project.hostPath) continue;
      const rel = hostRelative(project.hostPath, p.hostPath);
      if (rel) out.push(rel);
    }
    return out;
  }

  /**
   * The env to bake into an ACC container at `docker run` time. A project's
   * "own" or "default" choice uses ACC's defaults as-is. A "vertex" choice
   * merges its env over the defaults, so a field the choice leaves out (such
   * as a blank project ID) still gets the default's value instead of none at
   * all (spec section 6.14, item 3).
   */
  private providerEnv(projectId: number): Record<string, string> {
    const env = { ...this.opts.providerDefaults() };
    const raw = this.store.projectSettings(projectId)?.providerJson ?? null;
    const provider = parseProviderJson(raw);
    if (provider.kind !== 'vertex') return env;
    const out = { ...env, ...provider.env };
    if (provider.model) out.ANTHROPIC_MODEL = provider.model;
    return out;
  }

  private async ensureImage(project: Project, def: Definition): Promise<{ image: string; imageId: string }> {
    if (!(await this.docker.imageExists(this.opts.baseImage))) {
      this.setState(project.id, 'acc', 'building', null);
      await this.buildRunner();
    }
    if (usesBaseImageOnly(def)) return { image: this.opts.baseImage, imageId: await this.imageId(this.opts.baseImage) };

    const tag = accImageTag(this.opts.instance, project.slug);
    const baseId = await this.imageId(this.opts.baseImage);
    const wanted = hashText(def.dockerfile, baseId);
    const current = await this.docker.raw(['image', 'inspect', '--format', '{{index .Config.Labels "acc.dockerfile-hash"}}', tag]);
    if (current.code !== 0 || current.stdout.trim() !== wanted) {
      this.setState(project.id, 'acc', 'building', null);
      const args = [
        'build',
        '--tag',
        tag,
        '--label',
        `acc.dockerfile-hash=${wanted}`,
        '--label',
        `${LABELS.instance}=${this.opts.instance}`,
        '--label',
        `${LABELS.projectSlug}=${project.slug}`,
      ];
      for (const [k, v] of Object.entries(this.opts.extraLabels ?? {})) args.push('--label', `${k}=${v}`);
      // The Dockerfile arrives on stdin, so the build needs no context folder.
      args.push('-');
      const r = await this.docker.raw(args, { input: def.dockerfile, timeoutMs: 45 * 60_000, onOutput: (c) => this.emitLog(project.id, c) });
      if (r.code !== 0) throw new RuntimeError(`Building the image for ${project.slug} failed: ${lastLines(r.stderr || r.stdout)}`);
    }
    return { image: tag, imageId: await this.imageId(tag) };
  }

  private async imageId(tag: string): Promise<string> {
    const r = await this.docker.raw(['image', 'inspect', '--format', '{{.Id}}', tag]);
    return r.code === 0 ? r.stdout.trim() : '';
  }

  private async ensureAcc(project: Project, attempt = 1): Promise<RuntimeHandle> {
    const projectId = project.id;
    this.setState(projectId, 'acc', 'starting', null);
    const def = this.definitionFor(project);
    try {
      validateChoice(def.template, def.addons);
    } catch (err) {
      throw new RuntimeError((err as Error).message, 'Change the template or add-ons on the project page.', 400);
    }
    const { imageId } = await this.ensureImage(project, def);
    const plan = await this.planFor(projectId, imageId);

    let info = await this.docker.inspect(plan.name);
    let startedNow = false;
    if (info) {
      this.assertOwnAccContainer(info);
      if (info.labels[LABELS.configHash] !== plan.configHash) {
        const rec = this.store.get(projectId);
        const canReplace = !info.running || (rec !== null && this.startedByAcc(rec, info) && this.activeCount(projectId) === 0);
        if (canReplace) {
          await this.docker.remove(info.id);
          info = null;
        } else {
          // A container that still holds another account's login must not serve
          // this project (Phase 8 spec section 5.2, item 1).
          const foreign = this.foreignLogin(info, this.project(projectId));
          if (foreign) {
            throw new RuntimeError(
              `The container ${info.name} still mounts ${foreign.name}, which is not the login of this project's account.`,
              'Stop the conversations in the container, or close VS Code if it is attached. Then stop the container, and ACC makes a new one with the right login.',
            );
          }
          this.store.update(projectId, { hint: "The container's settings changed. ACC applies them after the container stops." });
        }
      }
    }
    if (info && !info.running) {
      await this.docker.start(info.id);
      info = (await this.docker.inspect(info.id)) ?? info;
      startedNow = true;
    }
    if (!info) {
      const r = await this.docker.raw(plan.runArgs, { timeoutMs: 5 * 60_000 });
      if (r.code !== 0) throw new RuntimeError(`docker run failed for ${plan.name}: ${lastLines(r.stderr)}`);
      info = await this.docker.inspect(plan.name);
      if (!info) throw new RuntimeError(`Docker can not find ${plan.name} after docker run.`);
      startedNow = true;
    }
    if (!info.running) throw new RuntimeError(`The container ${plan.name} did not start.`);

    const probe = await probeContainer(this.docker, info.id, VSCODE_USER, this.githubLogins());
    this.recordStart(projectId, 'acc', info, startedNow);
    const keepHint = info.labels[LABELS.configHash] !== plan.configHash;
    this.store.update(projectId, {
      kind: 'acc',
      state: 'running',
      containerId: info.id,
      containerName: info.name,
      remoteUser: VSCODE_USER,
      remoteHome: probe.home || null,
      workspaceFolder: plan.workspaceFolder,
      projectFolder: plan.workspaceFolder,
      arch: probe.arch,
      libc: probe.libc,
      gitVersion: probe.gitVersion,
      configHash: info.labels[LABELS.configHash] ?? null,
      lastError: null,
      ...(keepHint ? {} : { hint: null }),
    });
    // The account or the remote may have changed while Docker worked. The
    // container then holds the wrong login, so no caller may get it. Another
    // round replaces it. Nothing after this check waits.
    const current = this.project(projectId);
    const own = loginMount(this.accountOf(current))?.volume;
    const lacksOwn = startedNow && own !== undefined && !info.mounts.some((m) => m.name === own);
    if (lacksOwn || this.foreignLogin(info, current)) {
      this.log('the account changed while the container started, so ACC starts it again', { projectId, container: info.name });
      if (attempt < 3) return this.ensureAcc(current, attempt + 1);
      if (startedNow) await this.docker.remove(info.id);
      throw new RuntimeError("The project's account kept changing while its container started.", 'Start the container again.');
    }
    this.publishState(projectId, 'acc', 'running', info.name, null, null);
    return this.handleFrom(this.store.get(projectId)!, info);
  }

  // ---------------------------------------------------------------------
  // Instance safety (spec 6.17, item 4)
  // ---------------------------------------------------------------------

  private otherInstanceLabel(info: ContainerInfo): boolean {
    const label = info.labels[LABELS.instance];
    return label !== undefined && label !== this.opts.instance;
  }

  private assertNotOtherInstance(info: ContainerInfo): void {
    if (this.otherInstanceLabel(info)) {
      throw new RuntimeError(`The container ${info.name} belongs to the ${info.labels[LABELS.instance]} instance of ACC. This instance leaves it alone.`);
    }
  }

  private assertOwnAccContainer(info: ContainerInfo): void {
    this.assertNotOtherInstance(info);
    if (info.labels[LABELS.instance] !== this.opts.instance || info.labels[LABELS.kind] !== 'acc') {
      throw new RuntimeError(`A container named ${info.name} exists, but ACC did not create it. ACC leaves it alone.`);
    }
  }

  /** True when this instance started the container and nobody restarted it since. */
  startedByAcc(rec: RuntimeRecord, info: ContainerInfo): boolean {
    if (this.otherInstanceLabel(info)) return false;
    return rec.containerId === info.id && rec.accStartedAt !== null && rec.accStartedAt === info.startedAt;
  }

  /** Why ACC must not stop a container, or null when it may. */
  private stopRefusal(rec: RuntimeRecord, info: ContainerInfo): string | null {
    if (this.otherInstanceLabel(info)) return `The container belongs to the ${info.labels[LABELS.instance]} instance of ACC.`;
    if (!this.startedByAcc(rec, info)) return 'ACC did not start this container, so it counts as attached to VS Code.';
    return null;
  }

  private recordStart(projectId: number, kind: RuntimeKind, info: ContainerInfo, startedNow: boolean): void {
    const rec = this.store.get(projectId);
    const keep = rec !== null && rec.containerId === info.id && rec.accStartedAt === info.startedAt;
    this.store.update(projectId, {
      kind,
      containerId: info.id,
      containerName: info.name,
      accStartedAt: startedNow ? info.startedAt : keep ? rec!.accStartedAt : null,
      startedAt: info.startedAt,
    });
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  /** The version-control account that the project may use. An account that no longer fits the remote counts as none. */
  accountOf(project: Pick<Project, 'vcAccountId' | 'accountProblem'>): VcAccount | null {
    return project.accountProblem ? null : this.accounts.vc(project.vcAccountId);
  }

  /** The project's account as the database holds it now, and why the project can't use it. */
  currentAccount(projectId: number): { account: VcAccount | null; problem: string | null } {
    const project = this.project(projectId);
    return { account: this.accountOf(project), problem: project.accountProblem };
  }

  /** A login in the container that is not the project's own, or null. */
  private foreignLogin(info: ContainerInfo, project: Project): ContainerInfo['mounts'][number] | null {
    const own = loginMount(this.accountOf(project))?.volume;
    return info.mounts.find((m) => m.type === 'volume' && m.name !== null && m.name !== own && this.isLoginVolume(m)) ?? null;
  }

  /** The volumes that hold one account's login each, plus ACC's own shared one. */
  private loginVolumes(): string[] {
    return [...this.accounts.vcAccounts().flatMap((a) => loginMount(a)?.volume ?? []), this.volumes.ghShared];
  }

  /** Whether a mount carries a login. The target counts too, because the account behind the volume may be gone. */
  private isLoginVolume(m: ContainerInfo['mounts'][number]): boolean {
    return m.destination === TARGETS.gh || m.destination === TARGETS.bitbucket || (m.name !== null && this.loginVolumes().includes(m.name));
  }

  private githubLogins(): string[] {
    return this.accounts.vcAccounts().flatMap((a) => (a.kind === 'github' ? [a.identifier] : []));
  }

  private handleFrom(rec: RuntimeRecord, info: ContainerInfo, providerEnv?: Record<string, string>): RuntimeHandle {
    return {
      projectId: rec.projectId,
      kind: rec.kind ?? 'acc',
      containerId: info.id,
      containerName: info.name,
      remoteUser: rec.remoteUser ?? VSCODE_USER,
      remoteHome: rec.remoteHome ?? `/home/${rec.remoteUser ?? VSCODE_USER}`,
      workspaceFolder: rec.workspaceFolder ?? rec.projectFolder ?? '/',
      projectFolder: rec.projectFolder ?? rec.workspaceFolder ?? '/',
      arch: rec.arch ?? 'x64',
      libc: rec.libc ?? 'glibc',
      gitVersion: rec.gitVersion,
      gitSupportsRelativeWorktrees: gitSupportsRelativeWorktrees(rec.gitVersion),
      startedByAcc: this.startedByAcc(rec, info),
      ...(providerEnv && Object.keys(providerEnv).length > 0 ? { providerEnv } : {}),
    };
  }

  private setState(projectId: number, kind: RuntimeKind, state: RuntimeState, containerName: string | null): void {
    this.store.update(projectId, { kind, state, ...(containerName ? { containerName } : {}) });
    this.publishState(projectId, kind, state, containerName, null, null);
  }

  private publishState(projectId: number, kind: RuntimeKind, state: RuntimeState, containerName: string | null, error: string | null, hint: string | null): void {
    this.opts.bus.publish('runtime.state', { projectId, kind, state, containerName, error, hint });
  }

  private fail(projectId: number, kind: RuntimeKind, containerName: string | null, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const hint = err instanceof RuntimeError || err instanceof CannotBuildError ? err.hint : null;
    this.store.update(projectId, { kind, state: 'failed', lastError: message.slice(0, 2000), hint });
    this.publishState(projectId, kind, 'failed', containerName, message, hint);
    // The alert wiring (M4) raises a runtime_failed alert for this event.
    this.opts.bus.publish('runtime.failed', {
      runtimeId: containerName ?? `project-${projectId}`,
      projectId,
      error: hint ? `${message} ${hint}` : message,
    });
    this.log('runtime failed', { projectId, error: message });
  }

  private emitLog(projectId: number | null, chunk: string): void {
    for (const line of chunk.split('\n')) {
      const t = line.trimEnd();
      if (t) this.opts.bus.publish('runtime.log', { projectId, line: t.slice(0, 500) });
    }
  }
}

function readTextOrNull(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function readDefinitionSafe(root: string, slug: string, volumes: VolumeNames): Definition | null {
  try {
    return readDefinition(root, slug, volumes);
  } catch {
    return null;
  }
}

function lastLines(s: string, n = 3): string {
  return s.trim().split('\n').slice(-n).join(' ').slice(0, 600);
}

/**
 * The provider variables a repo dev container already names, from its
 * container environment (`docker inspect`) and its `remoteEnv` (spec section
 * 6.14, item 3). `docker exec` inherits the container's own environment on
 * its own, but never `remoteEnv`, so the session layer carries both along as
 * `inheritedEnv` to tell a named provider from one that names none. A value
 * that still holds an unresolved `${...}` substitution is skipped, since ACC
 * can't act on it.
 */
function providerEnvFromContainer(info: ContainerInfo, meta: { remoteEnv: Record<string, string> }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PROVIDER_VARS) {
    const fromContainer = info.env[k];
    if (fromContainer !== undefined && !fromContainer.includes('${')) out[k] = fromContainer;
  }
  for (const k of PROVIDER_VARS) {
    const fromRemote = meta.remoteEnv[k];
    if (fromRemote !== undefined && !fromRemote.includes('${')) out[k] = fromRemote;
  }
  return out;
}
