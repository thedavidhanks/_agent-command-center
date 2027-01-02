// Wires the server's services together. main.ts and the tests both use this,
// so a later module adds its service here once.
import { EventBus } from '../shared/events.js';
import { AlertService } from './alerts/alert-service.js';
import { systemClock, type Clock } from './alerts/clock.js';
import { connectAlertEvents } from './alerts/wiring.js';
import { createAuthModule, type AuthModule } from './auth/index.js';
import type { RuntimeExec, RuntimeSource } from './auth/runtime-exec.js';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/index.js';
import { VertexDescriber, type ProjectDescriber } from './indexing/describer.js';
import { Indexer } from './indexing/indexer.js';
import { PathTranslator } from './paths.js';
import { ProjectsStore } from './projects-store.js';
import { createRuntimeManager, type CommandRunner, type RuntimeManager } from './runtime/index.js';
import type { RuntimeManagerOptions } from './runtime/manager.js';
import { RuntimeMonitorAdapter, RuntimeTaskAdapter, connectRuntimeEvents } from './runtime/adapters.js';
import { disabledDockerRunner } from './runtime/command.js';
import { loadPrivateDefaults, privateDefaultsPath, Settings, type PrivateDefaultsFile } from './settings.js';
import path from 'node:path';
import { EmptyWorktreeCleaner } from './tasks/empty-worktrees.js';
import { PromptBroker } from './prompts/broker.js';
import { VertexPromptExplainer, type PromptExplainer } from './prompts/explainer.js';
import type { TranscriptRoots } from './prompts/why.js';
import { StructuredCaller } from './review/vertex-call.js';
import { SessionManager, type SessionManagerOptions } from './sessions/manager.js';
import { adaptRuntimeManager } from './sessions/runtime-port.js';
import { CliDockerClient } from './sessions/docker.js';
import { DevcontainerRecordMirror } from './history/devcontainer-records.js';
import { HistoryService, type HistoryServiceOptions } from './history/service.js';
import { ExecGitRunner, type GitRunner } from './git/exec.js';
import { GitService } from './git/service.js';
import { GhIssueSource, type CommandExecutor } from './tasks/issues.js';
import type { RuntimeGitProbe } from './tasks/runtime-git.js';
import { TaskService } from './tasks/service.js';
import { TaskStore } from './tasks/store.js';
import { AsanaService } from './asana/service.js';
import type { FetchLike } from './asana/client.js';
import { CatalogService } from './catalog/service.js';
import {
  GhCliExecutor,
  GitPushExecutor,
  OpenSshExecutor,
  refusingGitHub,
  refusingNasGit,
  SshNasGitExecutor,
  type NasGitExecutor,
  refusingPush,
  refusingSsh,
  type GitHubExecutor,
  type PushExecutor,
  type SshExecutor,
} from './creation/executors.js';
import { NasService, SshKeyscanScanner, type HostKeyScanner } from './creation/nas.js';
import { CreationService } from './creation/service.js';
import { NasProjectsService } from './nas-projects/service.js';
import { ProjectSettingsService } from './project-settings/service.js';
import { EffectiveSetupService, type EffectiveSetupDeps } from './project-settings/effective.js';
import { createHookService, type HookService } from './hook/index.js';
import type { HookServiceOptions } from './hook/service.js';
import { createReview, projectAgentsForSession, projectSkillsForSession, type ReviewOptions, type ReviewService } from './review/index.js';
import { createTrials, type TrialsModule, type TrialsOptions } from './trials/index.js';
import { GhVolumeService, ghCliTokenReader, refusingTokenReader, sharedGhLogins, type TokenReader } from './accounts/gh-volumes.js';
import { convertAccounts, prepareConversion } from './accounts/migrate.js';
import { AccountsService } from './accounts/service.js';
import { AccountsStore } from './accounts/store.js';
import { VolumeTools } from './accounts/volume-tools.js';
import { Docker } from './runtime/docker.js';
import { runtimeGlobalFilesReader } from './review/runtime-globals.js';
import { AddProjectService } from './add-project/service.js';
import { ProjectVolumes } from './add-project/volumes.js';
import { RepoAccess, refusingRepoFetch } from './add-project/repo-access.js';
import { BitbucketService, refusingBitbucketFetch } from './bitbucket/service.js';
import { BitbucketVolumeService } from './bitbucket/volume.js';
import { createTerminals, type TerminalRuntimeSource, type TerminalService, type TtyBackend } from './terminal/index.js';
import { PushService } from './push/service.js';
import { connectPushEvents } from './push/wiring.js';
import { vertexTarget } from './vertex-target.js';
import { createSetup, type SetupOptions, type SetupService } from './setup/index.js';

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  settings: Settings;
  store: ProjectsStore;
  translator: PathTranslator;
  indexer: Indexer;
  runtime: RuntimeManager;
  /** The runtime manager as the auth monitor sees it. */
  runtimeMonitor: RuntimeMonitorAdapter;
  /** Open permission prompts and rules (milestone M3). */
  broker: PromptBroker;
  /** Agent conversations (milestone M3). */
  sessions: SessionManager;
  git: GitService;
  tasks: TaskService;
  /** Removes the empty worktrees of idle tasks (spec section 6.13, item 13). */
  emptyWorktrees: EmptyWorktreeCleaner;
  /** The "needs you" list (milestone M4). */
  alerts: AlertService;
  /** Sign-in settings, the auth monitor, and reminders (milestone M4). */
  auth: AuthModule;
  /** Host conversations and the VS Code handoff (milestone M11). */
  history: HistoryService;
  clock: Clock;
  /** The plugin, skill, agent, and MCP server catalog, plus permission bundles (milestone M9). */
  catalog: CatalogService;
  /** The accounts and which project uses which (Phase 8 spec section 5). */
  accounts: AccountsService;
  /** The read-only Asana client and its token file (milestone M9). */
  asana: AsanaService;
  /** Each NAS account's SSH key and connection test (milestone M9). */
  nas: NasService;
  /** Project creation (milestone M9). */
  creation: CreationService;
  /** Puts existing projects on the NAS and pushes their commits there (spec section 6.11, items 8 to 10). */
  nasProjects: NasProjectsService;
  /** The project settings page (milestone M9). */
  projectSettings: ProjectSettingsService;
  /** The outside-session hook (milestone M10). */
  hook: HookService;
  /** Warning signs, findings, the judge, and proposed changes (milestone M12). */
  review: ReviewService;
  /** Usage records, agent suggestions, agent trials, and adopted agents (milestone M14). */
  trials: TrialsModule;
  /** Reads a running runtime's effective Claude setup (milestone M17). */
  effectiveSetup: EffectiveSetupService;
  /** Adding projects by folder or git origin, and removing them (milestone M19). */
  addProject: AddProjectService;
  /** The Docker volumes of cloned projects (milestone M19). */
  projectVolumes: ProjectVolumes;
  /** The Bitbucket token file, the account check, and repo creation (milestone M19). */
  bitbucket: BitbucketService;
  /** The browser terminal for sign-in (milestone M21). */
  terminals: TerminalService;
  /** The phone push channel through ntfy (milestone M25, GitHub issue #1). */
  push: PushService;
  /** Readiness checks and the first-run setup flag (Phase 8 spec sections 3 and 4). */
  setup: SetupService;
  /** Ends live sessions, then closes the database. */
  close(): Promise<void>;
}

export interface ContextOptions {
  /** Replaces the Vertex describer, for tests. */
  describer?: ProjectDescriber;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Replaces the Docker CLI runner, for tests (milestone M2). */
  dockerRunner?: CommandRunner;
  /** Overrides runtime manager options, for tests (milestone M2). */
  runtime?: Partial<RuntimeManagerOptions>;
  /**
   * Replaces parts of the session manager, for tests (milestone M3). Its
   * `runtime` replaces M2's runtime manager as the sessions' provider.
   */
  sessions?: Partial<Omit<SessionManagerOptions, 'db' | 'bus' | 'settings' | 'broker'>>;
  /** Replaces the git runner, for tests that need an isolated git config. */
  gitRunner?: GitRunner;
  /** Reports each runtime's git version. M2's runtime manager provides it (spec 6.13, item 8b). */
  runtimeGit?: RuntimeGitProbe;
  /** Runs gh in a project's runtime. M2's runtime manager provides it (spec 6.13, item 1.3). */
  commandExecutor?: CommandExecutor;
  /**
   * Runs git and small shell commands inside a volume project's own
   * container (milestone M22). Defaults to commandExecutor, the same
   * executor that runs gh there.
   */
  volumeExec?: CommandExecutor;
  /** Replaces the system clock, for tests (milestone M4). */
  clock?: Clock;
  /** Runs commands in runtimes. Milestone M2 provides the real one. */
  runtimeExec?: RuntimeExec;
  /** Lists running runtimes. Milestone M2 provides the real one. */
  runtimeSource?: RuntimeSource;
  /** Replaces fetch for the Asana client, for tests (milestone M9). Under Vitest the default refuses every call. */
  asanaFetch?: FetchLike;
  /** The Claude config folder that the catalog scans (milestone M9). */
  claudeConfigDir?: string;
  /** The user-level Claude config file with mcpServers (milestone M9). */
  claudeUserConfigFile?: string | null;
  /** Runs SSH on the NAS (milestone M9). Under Vitest the default refuses every call. */
  sshExecutor?: SshExecutor;
  nasGitExecutor?: NasGitExecutor;
  /** Runs gh as one account (milestone M9). Under Vitest the default refuses every call. */
  githubExecutor?: GitHubExecutor;
  /** Pushes the first commit of a created project (milestone M9). Under Vitest the default refuses every call. */
  pushExecutor?: PushExecutor;
  /** The folder for ACC's NAS keys. Defaults to ACC_SSH_DIR, then /home/vscode/.ssh. Under Vitest it defaults to <data dir>/ssh. */
  sshDir?: string;
  /** Scans the NAS for its SSH host key (milestone M23). Under Vitest the default refuses every call. */
  hostKeyScanner?: HostKeyScanner;
  /** Overrides hook options, such as a temp settings folder or a fake container lookup, for tests (milestone M10). */
  hook?: Partial<Omit<HookServiceOptions, 'db' | 'broker' | 'mapper'>> & {
    inspect?: (ref: string) => Promise<import('./runtime/docker.js').ContainerInfo | null>;
  };
  /** Replaces parts of the history service, for tests (milestone M11). */
  history?: Partial<Omit<HistoryServiceOptions, 'db' | 'bus' | 'projects' | 'sessions'>>;
  /**
   * Replaces the prompt explainer and the transcript folders (Phase 9, spec
   * section 6.7, items 23 and 26). Under Vitest the default has no explainer
   * and no transcript folders, so no test calls Vertex or reads real
   * transcripts.
   */
  prompts?: { explainer?: PromptExplainer | null; transcriptRoots?: TranscriptRoots };
  /** Replaces the review module's classifier, judge, or global file paths (milestone M12). Under Vitest the default classifier and judge refuse every call. */
  review?: ReviewOptions;
  /** Replaces the advisor, the grader, the trial executor, or the scratch root (milestone M14). Under Vitest the defaults refuse every call. */
  trials?: TrialsOptions;
  /**
   * Replaces the login volume parts, for tests (milestones M18 and M24). Under
   * Vitest the default token reader refuses every call, and Docker is off
   * unless a test opts in. `volumeName` names new volumes, so a Docker test
   * uses only acc-test- names.
   */
  accounts?: {
    runner?: CommandRunner;
    tokenReader?: TokenReader;
    image?: string;
    buildImage?: () => Promise<void>;
    volumeName?: (kind: 'github' | 'bitbucket', id: string) => string;
  };
  /** Replaces fetch for the Bitbucket client, for tests (milestone M19). Under Vitest the default refuses every call. */
  bitbucketFetch?: FetchLike;
  /** Replaces fetch for GitHub's repo list and for the clone preview's access check, for tests. Under Vitest the default refuses every call. */
  repoFetch?: FetchLike;
  /**
   * Replaces fetch for the ntfy push sender, for tests (milestone M25). Under
   * Vitest the default refuses every call unless ACC_LIVE_PUSH=1 is set, and
   * even then only test/live-push.test.ts uses it, gated on ACC_PUSH_TEST_TOPIC.
   */
  pushFetch?: FetchLike;
  /** Overrides the push batcher's collect window and rate limit, for tests (milestone M25). */
  push?: { collectWindowMs?: number; minIntervalMs?: number };
  /**
   * Replaces the Docker runner of the project volumes and the GitHub token
   * reader of the clone, for tests (milestone M19). Under Vitest the volumes
   * are off unless a test injects a runner or sets ACC_DOCKER_TESTS=1.
   */
  projectVolumes?: { runner?: CommandRunner; tokenReader?: TokenReader };
  /** Replaces how the effective setup read finds and runs in a runtime, for the browser tests (milestone M17). */
  effectiveSetup?: Partial<Pick<EffectiveSetupDeps, 'getHandle' | 'exec'>>;
  /**
   * Replaces the private defaults file, for tests (milestone M23). `undefined`
   * reads the real file at `ACC_PRIVATE_DEFAULTS`, or `<dataDir>/private-defaults.json`.
   * `null` forces the placeholder defaults, as if no file existed.
   */
  privateDefaults?: PrivateDefaultsFile | null;
  /**
   * Replaces the browser terminal's parts, for tests (milestone M21). Under
   * Vitest, the Docker Engine API is off unless a test injects a backend or
   * sets ACC_DOCKER_TESTS=1.
   */
  terminals?: {
    backend?: TtyBackend;
    runtimes?: TerminalRuntimeSource;
    runner?: CommandRunner;
    image?: string;
    maxOpen?: number;
    idleMs?: number;
  };
  /**
   * The setup module's parts, or "ready" to make every readiness check pass
   * (Phase 8). When VITEST is set, as in the browser test server, the default
   * is "ready". Pass an object with fakes to simulate a fresh instance.
   */
  setup?: SetupOptions | 'ready';
}

export function createContext(config: Config, opts: ContextOptions = {}): AppContext {
  const defaultsPath = privateDefaultsPath(config.dataDir);
  const privateDefaults =
    opts.privateDefaults !== undefined
      ? opts.privateDefaults
      : process.env.VITEST
        ? null
        : loadPrivateDefaults(defaultsPath, opts.log);
  // An instance from before Phase 8 gets a backup before anything changes, or
  // ACC refuses to start (Phase 8 spec section 5.6).
  const db = openDatabase(config.dbPath, undefined, (old) => prepareConversion(old, { dataDir: config.dataDir, privateDefaults, defaultsPath, log: opts.log }));
  // The default Vertex project ID and region fall back to ACC's own
  // environment when neither a saved setting nor the private defaults file
  // names one (spec section 6.14, item 2, and section 12). Tests skip this,
  // like the private defaults file above, so a Vitest run never picks up a
  // real value from the environment it runs in.
  const providerEnvFallback = process.env.VITEST ? null : { vertexProjectId: config.vertexProjectId, vertexRegion: config.vertexRegion };
  // That instance then turns its personal and work data into
  // accounts here, before any service reads it (Phase 8 spec section 5.6).
  convertAccounts(db, { dataDir: config.dataDir, privateDefaults, log: opts.log });
  const accountsStore = new AccountsStore(db);
  const settings = new Settings(db, privateDefaults, providerEnvFallback);
  const store = new ProjectsStore(db);
  const bus = new EventBus();
  // Without HOST_WORKSPACE_DIR, ACC uses the path that an earlier setup check proved (Phase 8 spec section 4.3).
  const translator = new PathTranslator(config.workspaceDir, config.hostWorkspaceDir ?? settings.get('setup.hostWorkspaceDir'));

  const describer =
    opts.describer ??
    // The target follows the saved provider, and it is null under Vitest without ACC_LIVE=1.
    new VertexDescriber({ target: () => vertexTarget(settings), model: () => settings.get('models.haiku') });

  // Tests never reach the real Docker daemon unless they inject a runner or
  // opt in with ACC_DOCKER_TESTS=1 (milestone M2).
  const dockerEnabled = opts.dockerRunner !== undefined || !process.env.VITEST || process.env.ACC_DOCKER_TESTS === '1';
  const runtime = createRuntimeManager({
    config,
    db,
    projects: store,
    bus,
    settings,
    runner: opts.dockerRunner ?? (dockerEnabled ? undefined : disabledDockerRunner),
    overrides: opts.runtime,
    log: opts.log,
  });
  const runtimeMonitor = new RuntimeMonitorAdapter(runtime);

  // Milestone M19: cloned projects live in their own Docker volumes. Tests
  // reach Docker only through an injected runner.
  const volumeDocker = opts.projectVolumes?.runner ? new Docker(opts.projectVolumes.runner) : runtime.docker;
  const volumesEnabled = opts.projectVolumes?.runner !== undefined || dockerEnabled;
  const projectVolumes = new ProjectVolumes({
    docker: volumeDocker,
    instance: config.instance,
    image: () => runtime.runnerImage,
    ensureImage: opts.projectVolumes?.runner
      ? undefined
      : async () => {
          if (!(await runtime.docker.imageExists(runtime.runnerImage))) await runtime.buildRunner();
        },
    extraLabels: runtime.extraLabels,
    network: opts.runtime?.network ?? null,
  });

  const indexer = new Indexer({
    db,
    store,
    settings,
    describer,
    translator,
    bus,
    accRepoDir: config.accRepoDir,
    hostClaudeProjectsDir: config.hostClaudeProjectsDir,
    volumes: volumesEnabled ? projectVolumes : null,
    log: opts.log,
  });
  const runtimeTasks = new RuntimeTaskAdapter(runtime);

  const git = new GitService(opts.gitRunner ?? new ExecGitRunner());
  // Tests never reach Asana unless they inject a fetch (milestone M9).
  const refusingFetch: FetchLike = async () => {
    throw new Error('Tests must inject asanaFetch. ACC never calls Asana from a test.');
  };
  const asana = new AsanaService({
    dataDir: config.dataDir,
    fetch: opts.asanaFetch ?? (process.env.VITEST ? refusingFetch : fetch),
    projects: store,
    accounts: accountsStore,
    log: opts.log,
  });
  const claudeConfigDir =
    opts.claudeConfigDir ?? (process.env.VITEST ? path.join(config.dataDir, 'no-claude-config') : claudeConfigDirFromEnv());
  const catalog = new CatalogService({
    db,
    bus,
    claudeConfigDir,
    userConfigFile:
      opts.claudeUserConfigFile !== undefined ? opts.claudeUserConfigFile : path.join(claudeConfigDir, '.claude.json'),
    log: opts.log,
  });
  const taskStore = new TaskStore(db);
  const tasks: TaskService = new TaskService({
    store,
    tasks: taskStore,
    git,
    bus,
    runtimeGit: opts.runtimeGit ?? runtimeTasks,
    issues: new GhIssueSource(opts.commandExecutor ?? runtimeTasks),
    volumeExec: opts.volumeExec ?? opts.commandExecutor ?? runtimeTasks,
    asana,
    releaseTask: (taskId) => sessions.releaseTask(taskId),
    log: opts.log,
  });
  const emptyWorktrees = new EmptyWorktreeCleaner({
    tasks,
    store: taskStore,
    projects: store,
    isRunning: async (project) => (await runtime.getHandle(project.id)) !== null,
    log: opts.log,
  });
  const clock = opts.clock ?? systemClock;
  const alerts = new AlertService({ db, bus, clock, log: opts.log });
  const auth = createAuthModule({
    db,
    bus,
    alerts,
    store,
    clock,
    exec: opts.runtimeExec ?? runtimeMonitor,
    runtimes: opts.runtimeSource ?? runtimeMonitor,
    log: opts.log,
  });
  // Milestone M9: creation, the NAS, and project settings. Tests never reach
  // SSH, GitHub, or a push unless they inject an executor.
  const underTest = Boolean(process.env.VITEST);
  const ssh = opts.sshExecutor ?? (underTest ? refusingSsh : new OpenSshExecutor());
  const refusingHostKeyScanner: HostKeyScanner = {
    scan: async () => {
      throw new Error('Scanning the NAS host key is turned off in tests. A test must inject a fake scanner.');
    },
  };
  const nas = new NasService({
    sshDir: opts.sshDir ?? (underTest ? path.join(config.dataDir, 'ssh') : process.env.ACC_SSH_DIR?.trim() || '/home/vscode/.ssh'),
    ssh,
    hostKeyScanner: opts.hostKeyScanner ?? (underTest ? refusingHostKeyScanner : new SshKeyscanScanner()),
  });
  // Milestone M19: the Bitbucket token file and client. Tests never reach
  // Bitbucket unless they inject a fetch or set ACC_BITBUCKET_LIVE=1.
  const bitbucket = new BitbucketService({
    dataDir: config.dataDir,
    accounts: accountsStore,
    fetch: opts.bitbucketFetch ?? (underTest && process.env.ACC_BITBUCKET_LIVE !== '1' ? refusingBitbucketFetch : fetch),
    log: opts.log,
  });
  // Milestone M25: the phone push channel through ntfy. Tests never reach the
  // network unless they inject a fetch or set ACC_LIVE_PUSH=1 (GitHub issue #1).
  const refusingPushFetch: FetchLike = async () => {
    throw new Error('Tests must inject pushFetch. ACC never sends a real push from a test without ACC_LIVE_PUSH=1.');
  };
  const push = new PushService({
    dataDir: config.dataDir,
    fetch: opts.pushFetch ?? (underTest && process.env.ACC_LIVE_PUSH !== '1' ? refusingPushFetch : fetch),
    log: opts.log,
  });
  // The accounts (Phase 8 spec section 5). An account picks both its login and
  // its volume, so no caller can pair a login with another account's volume.
  const loginTools = new VolumeTools({
    docker: opts.accounts?.runner ? new Docker(opts.accounts.runner) : runtime.docker,
    instance: config.instance,
    image: opts.accounts?.image ?? runtime.runnerImage,
    extraLabels: runtime.extraLabels,
    network: opts.runtime?.network ?? null,
    buildImage: opts.accounts?.buildImage ?? (() => runtime.buildRunner()),
    log: opts.log,
  });
  const ghVolumes = new GhVolumeService(loginTools, opts.accounts?.tokenReader ?? (underTest ? refusingTokenReader : ghCliTokenReader));
  const accounts = new AccountsService({
    store: accountsStore,
    projects: store,
    settings,
    privateDefaults,
    tools: loginTools,
    github: ghVolumes,
    sharedLogins: opts.accounts?.tokenReader || underTest ? undefined : sharedGhLogins,
    bitbucket,
    bitbucketVolume: new BitbucketVolumeService(loginTools, (id) => bitbucket.gitCredentials(id)),
    asana,
    nas,
    projectBusy: (projectId) => (sessions.busyInProject(projectId) || runtime.activeCount(projectId) > 0 ? 'agent' : runtime.isStarting(projectId) ? 'starting' : null),
    releaseProject: async (projectId, login) => {
      await sessions.closeProject(projectId);
      if (!dockerEnabled || !login) return;
      // A failure here is safe: the container's config hash no longer fits, so
      // the next start replaces it or refuses it.
      await runtime.dropAccContainer(projectId, login).catch((err: unknown) => opts.log?.('could not remove the container after an account change', { projectId, error: String(err) }));
    },
    projectChanged: (projectId) => bus.publish('project.updated', { projectId }),
    volumeName: opts.accounts?.volumeName,
    log: opts.log,
  });
  const creation = new CreationService({
    accounts,
    db,
    bus,
    config,
    settings,
    catalog,
    runtime,
    indexer,
    store,
    git: opts.gitRunner ?? new ExecGitRunner(),
    nas,
    ssh,
    github: opts.githubExecutor ?? (underTest ? refusingGitHub : new GhCliExecutor()),
    push: opts.pushExecutor ?? (underTest ? refusingPush : new GitPushExecutor((id) => bitbucket.gitCredentials(id))),
    bitbucket,
    translator,
    log: opts.log,
  });
  const nasProjects = new NasProjectsService({
    config,
    store,
    accounts,
    accountsStore,
    nas,
    git: opts.gitRunner ?? new ExecGitRunner(),
    nasGit: opts.nasGitExecutor ?? (underTest ? refusingNasGit : new SshNasGitExecutor()),
    translator,
    bus,
  });
  const ghToken = opts.projectVolumes?.tokenReader ?? (underTest ? refusingTokenReader : ghCliTokenReader);
  const addProject = new AddProjectService({
    accounts,
    config,
    store,
    settings,
    translator,
    bus,
    indexer,
    volumes: projectVolumes,
    dockerEnabled: volumesEnabled,
    runtime,
    nas,
    bitbucket,
    ghToken,
    repoAccess: new RepoAccess({ fetch: opts.repoFetch ?? (underTest ? refusingRepoFetch : fetch), bitbucket, nas, ghToken, log: opts.log }),
    image: () => runtime.runnerImage,
    log: opts.log,
  });
  const projectSettings = new ProjectSettingsService({ db, bus, store, catalog, settings });
  // Milestone M17. getHandle never starts a container (spec section 6.12, item 4).
  const effectiveSetup = new EffectiveSetupService({
    store,
    view: (projectId) => projectSettings.view(projectId),
    getHandle: opts.effectiveSetup?.getHandle ?? ((projectId) => runtime.getHandle(projectId)),
    exec: opts.effectiveSetup?.exec ?? ((handle, argv, o) => runtime.exec(handle, argv, o)),
  });
  const disconnectAlerts = connectAlertEvents({
    bus,
    alerts,
    store,
    gcloudKeyFor: (id) => auth.monitor.gcloudKeyFor(id),
    onSigninNeeded: (id) => auth.checkRuntimeSoon(id),
    onRuntimeReady: (id) => auth.monitor.forgetRuntime(id),
    log: opts.log,
  });
  // Milestone M25: a push goes out only for a fresh alert.raised event, after
  // the "push after" delay, when the alert is still open and not postponed.
  const disconnectPush = connectPushEvents({
    bus,
    alerts,
    push,
    store,
    collectWindowMs: opts.push?.collectWindowMs,
    minIntervalMs: opts.push?.minIntervalMs,
    log: opts.log,
  });
  // Subscribed after the alert wiring, so runtime.ready first re-arms the
  // sign-in checks and then runs them (spec sections 6.8 and 12, item 39).
  const disconnectRuntime = connectRuntimeEvents({
    bus,
    runtime,
    monitor: runtimeMonitor,
    auth,
    startOnTaskCreated: dockerEnabled,
    log: opts.log,
  });
  const broker = new PromptBroker(db, bus);
  // ACC's explanation and the agent's last words (spec section 6.7, items 21 to 28).
  const underVitest = Boolean(process.env.VITEST);
  broker.setExplainer(
    opts.prompts?.explainer !== undefined
      ? opts.prompts.explainer
      : underVitest
        ? null
        : new VertexPromptExplainer({ caller: new StructuredCaller(() => vertexTarget(settings)), model: () => settings.get('models.haiku') }),
    opts.log,
  );
  broker.setTranscriptRoots(
    opts.prompts?.transcriptRoots ?? (underVitest ? { container: null, host: null } : { container: config.claudeConfigProjectsDir, host: config.hostClaudeProjectsDir }),
  );
  // Sessions and history share one runtime provider and one docker client.
  const sessionRuntime = opts.sessions?.runtime ?? adaptRuntimeManager(runtime);
  const sessionDocker = opts.sessions?.docker ?? new CliDockerClient();
  const sessions: SessionManager = new SessionManager({
    db,
    bus,
    settings,
    broker,
    // M2's runtime manager starts each project's container (spec 6.4).
    runtime: sessionRuntime,
    docker: sessionDocker,
    claudeBinariesDir: config.claudeBinDir,
    tasks,
    // The auth monitor checks a runtime once before its first conversation (spec 6.8, item 2).
    beforeConversation: async (projectId) => {
      const rt = await runtimeMonitor.forProject(projectId);
      if (rt) await auth.monitor.beforeFirstConversation(rt);
    },
    // ACC project agents from milestone M12 reach every new session (spec 6.19, item 13.3).
    projectAgents: (projectId) => projectAgentsForSession(db, projectId),
    // ACC project skills reach every new session as a local plugin in the container (milestone M18).
    projectSkills: (projectId) => projectSkillsForSession(db, projectId),
    log: opts.log,
    ...opts.sessions,
  });
  sessions.init();
  // After cancelStale, an open outside prompt whose explanation was running gets a new attempt (spec 6.7, item 24).
  broker.resumeExplanations();
  // The outside-session hook (spec section 6.7, items 6 to 15). It finds a
  // hook's container through M2's Docker wrapper.
  const { inspect: hookInspect, ...hookOverrides } = opts.hook ?? {};
  const hook = createHookService({
    config,
    db,
    broker,
    projects: store,
    translator,
    inspect: hookInspect ?? (dockerEnabled ? (ref) => runtime.docker.inspect(ref) : null),
    overrides: hookOverrides,
    log: opts.log,
  });

  const history = new HistoryService({
    db,
    bus,
    projects: store,
    sessions,
    runtime: sessionRuntime,
    docker: sessionDocker,
    hostRoot: config.hostClaudeProjectsDir,
    volumeRoot: config.claudeConfigProjectsDir,
    workspaceDir: config.workspaceDir,
    runtimeFolders: (projectId) => runtime.store.get(projectId),
    // A dev container with its own Claude volume (spec section 6.15, item 3b).
    devcontainerRecords: dockerEnabled
      ? new DevcontainerRecordMirror({ docker: runtime.docker, cacheRoot: path.join(config.dataDir, 'devcontainer-records'), log: opts.log })
      : null,
    log: opts.log,
    ...opts.history,
  });

  const review = createReview(
    { config, db, bus, settings, clock, catalog, tasks, alertCounts: () => alerts.counts(), log: opts.log },
    // The judge reads a running runtime's own global files (spec section 6.19, item 9.2, milestone M18).
    { ...(dockerEnabled ? { runtimeGlobalFiles: runtimeGlobalFilesReader(runtime) } : {}), ...opts.review },
  );

  const trials = createTrials(
    {
      config,
      db,
      bus,
      settings,
      clock,
      git: opts.gitRunner ?? new ExecGitRunner(),
      review,
      catalog,
      tasks,
      runtime,
      sessionRuntime,
      sessionDocker,
      translator,
      dockerEnabled,
      // Outcomes wait for the correction classifier only when it can run (spec section 6.20, item 12.4).
      classifierOn: () => review.settings().enabled && (opts.review?.classifier !== undefined || (!underTest && vertexTarget(settings) !== null)),
      network: opts.runtime?.network ?? null,
      log: opts.log,
    },
    opts.trials,
  );

  // The browser terminal for sign-in (milestone M21). The browser names a
  // purpose and an ACC id, and the terminal module picks the container.
  const refusingBackend: TtyBackend = {
    open: async () => {
      throw new Error('The Docker Engine API is off in tests. Inject a terminal backend or set ACC_DOCKER_TESTS=1.');
    },
  };
  const terminals = createTerminals({
    instance: config.instance,
    docker: opts.terminals?.runner ? new Docker(opts.terminals.runner) : runtime.docker,
    alerts,
    auth,
    monitorRuntimes: opts.runtimeSource ?? runtimeMonitor,
    runtimes: opts.terminals?.runtimes,
    records: () => runtime.store.list(),
    accounts,
    ghVolumes,
    tools: loginTools,
    gcloudVolume: () => runtime.volumes.gcloud,
    image: () => opts.terminals?.image ?? runtime.runnerImage,
    extraLabels: () => runtime.extraLabels,
    network: opts.runtime?.network ?? null,
    backend: opts.terminals?.backend ?? (!underTest || process.env.ACC_DOCKER_TESTS === '1' ? undefined : refusingBackend),
    clock,
    maxOpen: opts.terminals?.maxOpen,
    idleMs: opts.terminals?.idleMs,
    log: opts.log,
  });

  // Readiness and the first-run setup (Phase 8).
  const setup = createSetup(
    {
      config,
      settings,
      bus,
      translator,
      docker: runtime.docker,
      runnerImage: () => runtime.runnerImage,
      buildRunner: () => runtime.buildRunner(),
      extraLabels: runtime.extraLabels,
      // Projects that ACC added without a host path get one at the next index run.
      accounts: {
        vcAccounts: () => accounts.vcAccounts(),
        prefills: () => accounts.prefills(),
        checkAccount: (id) => accounts.check(id),
      },
      onHostPath: () => void indexer.run('host-path').catch((err: unknown) => opts.log?.('the index run after a new host path failed', { error: String(err) })),
      log: opts.log,
    },
    opts.setup,
  );

  return {
    config,
    db,
    bus,
    settings,
    store,
    translator,
    indexer,
    runtime,
    runtimeMonitor,
    broker,
    sessions,
    git,
    tasks,
    emptyWorktrees,
    alerts,
    auth,
    history,
    clock,
    catalog,
    accounts,
    asana,
    nas,
    creation,
    nasProjects,
    projectSettings,
    effectiveSetup,
    hook,
    review,
    trials,
    addProject,
    projectVolumes,
    bitbucket,
    terminals,
    push,
    setup,
    async close() {
      await emptyWorktrees.stop();
      setup.stop();
      await terminals.closeAll();
      hook.stop();
      review.stop();
      trials.stop();
      indexer.stop();
      runtime.stopTimers();
      disconnectRuntime();
      auth.stop();
      disconnectPush();
      disconnectAlerts();
      await sessions.shutdown();
      // Sign checks that the shutdown started finish before the database closes.
      await Promise.race([Promise.all([review.settled(), trials.settled()]), new Promise((r) => setTimeout(r, 2000).unref?.())]);
      db.close();
    },
  };
}

/**
 * The Claude config folder that the catalog reads (spec section 6.12, item 1).
 * ACC_CLAUDE_CONFIG_DIR wins, then CLAUDE_CONFIG_DIR, then /home/vscode/.claude,
 * where ACC's container mounts the claude-code-config volume.
 */
function claudeConfigDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.ACC_CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || '/home/vscode/.claude';
}
