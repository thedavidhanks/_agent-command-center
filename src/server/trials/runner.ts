// Runs one trial run in its disposable container (spec section 6.20, items
// 23 to 25).
//
// 1. ACC starts a container from the project's image with the plan from
//    container.ts. It refuses a plan that mounts or passes a credential.
// 2. ACC copies its Claude binary into the container, as for any session.
// 3. One SDK query runs the agent once on the case's prompt. The process runs
//    through `docker exec -i`, like every ACC session.
//    a. The agent being tried runs as the main thread through the SDK's
//       `agents` and `agent` options, on the trial's model.
//    b. "Today's way" runs Claude Code's own system prompt on the model of
//       the original calls. A built-in agent type, such as Explore, runs as
//       that agent.
// 4. The permission mode is "dontAsk", so a tool that no rule allows is
//    denied instead of waiting for Dave. The rules are the "trial-safe"
//    bundle (item 24) plus the baseline deny list (section 6.7). A
//    PreToolUse hook also checks every command with guard.ts, which denies
//    every git push. No MCP server is loaded (item 24.5).
// 5. Claude Code's state lives on a tmpfs that disappears with the
//    container. The session is not persisted either.
// 6. ACC removes the container when the run ends, even after a failure.
import { existsSync } from 'node:fs';
import type { HookCallback, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Docker } from '../runtime/docker.js';
import { LABELS, TARGETS } from '../runtime/constants.js';
import type { Settings } from '../settings.js';
import { baselineDenyRules } from '../prompts/baseline.js';
import type { DockerClient } from '../sessions/docker.js';
import { buildSessionEnv } from '../sessions/environment.js';
import { parseProviderJson } from '../providers/store.js';
import type { BinaryProvider, QueryFn, QueryLike } from '../sessions/manager.js';
import type { RuntimeHandle } from '../sessions/runtime-port.js';
import { createDockerSpawner } from '../sessions/spawn.js';
import { estimateCost } from '../review/pricing.js';
import { assertTrialIsolation, planTrialContainer, TRIAL_LABELS, TRIAL_WORKDIR, type TrialContainerPlan } from './container.js';
import { trialToolCheck, type ScratchScope } from './guard.js';

/** Built-in Claude Code agents that "today's way" can run as the main thread. */
export const BUILT_IN_AGENTS = new Set(['Explore', 'Plan']);

export interface DeniedCall {
  tool: string;
  command: string | null;
  reason: string;
}

export interface TrialRunRequest {
  trialId: number;
  runId: number;
  project: { id: number; providerJson: string | null };
  variant: 'agent' | 'today';
  model: string;
  /** The definition being tried. Null for "today's way". */
  agent: { name: string; description: string; prompt: string; tools: string[] | null } | null;
  /** For "today's way": a built-in agent type such as Explore, or null for Claude Code's own prompt. */
  todayAgentType: string | null;
  prompt: string;
  /** The scratch checkout as ACC's container sees it. */
  scratchDir: string;
  bundle: { allow: string[]; deny: string[] };
  maxTurns: number;
  timeoutMs: number;
  /** The SDK stops the run when it reaches this cost. */
  maxBudgetUsd: number | null;
}

export interface TrialRunOutcome {
  status: 'done' | 'failed';
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
  resultSubtype: string | null;
  outputText: string | null;
  denied: DeniedCall[];
  error: string | null;
  containerName: string | null;
}

export interface TrialRunExecutor {
  run(req: TrialRunRequest): Promise<TrialRunOutcome>;
  /** Removes every trial container of this instance. Returns their names or IDs. */
  sweep(): Promise<string[]>;
  /** Removes one trial's containers. */
  removeForTrial(trialId: number): Promise<string[]>;
}

export interface ProjectImage {
  image: string;
  user: string;
  arch: 'x64' | 'arm64';
  libc: 'glibc' | 'musl';
}

export interface ContainerExecutorDeps {
  instance: 'daily' | 'dev';
  volumes: { gcloud: string };
  /** M2's Docker wrapper, for run, rm, and ps. */
  docker: Docker;
  /** The session manager's Docker client, for exec and cp. */
  exec: DockerClient;
  binaries: BinaryProvider;
  query: QueryFn;
  settings: Settings;
  /** The project's image and its user, from the project's runtime. */
  imageFor(projectId: number): Promise<ProjectImage>;
  /** Turns a path in ACC's container into a host path (spec section 6.5). */
  hostPath(containerPath: string): string | null;
  extraLabels?: Record<string, string>;
  network?: string | null;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** The trial run's environment. It is built from scratch and holds no credential (spec section 6.20, item 23a). */
export function trialEnv(settings: Settings, providerJson: string | null, model: string): Record<string, string> {
  const models = { opus: settings.get('models.opus'), sonnet: settings.get('models.sonnet'), haiku: settings.get('models.haiku') };
  const { env } = buildSessionEnv({
    handle: { container: '', remoteUser: '', workdir: TRIAL_WORKDIR, arch: 'x64', libc: 'glibc', kind: 'acc' },
    projectProvider: parseProviderJson(providerJson),
    defaultProvider: settings.get('sessions.defaultProvider'),
    // A trial runs in a disposable container and reads no project files.
    ownFiles: null,
    models,
    // Helpers that the agent starts use the trial's model too.
    subagentModel: model,
    account: 'none',
    identity: null,
    ghToken: null,
  });
  delete env.ANTHROPIC_MODEL;
  return {
    ...env,
    CLAUDE_CONFIG_DIR: TARGETS.claudeConfig,
    CLOUDSDK_CONFIG: TARGETS.gcloud,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'ACC trial',
    GIT_AUTHOR_EMAIL: 'acc-trial@localhost.invalid',
    GIT_COMMITTER_NAME: 'ACC trial',
    GIT_COMMITTER_EMAIL: 'acc-trial@localhost.invalid',
    DISABLE_AUTOUPDATER: '1',
  };
}

/** The SDK options of one trial run. Exported so a test can inspect them. */
export function trialOptions(
  req: TrialRunRequest,
  env: Record<string, string>,
  hooks: { preToolUse: HookCallback; deny: (tool: string, input: unknown, reason: string) => void },
): Options {
  const agentName = req.agent ? req.agent.name : null;
  const options: Options = {
    cwd: TRIAL_WORKDIR,
    model: req.model,
    env,
    permissionMode: 'dontAsk',
    // Project settings load the repo's CLAUDE.md. User settings stay out, so
    // Dave's plugins, hooks, and MCP servers never load (item 24.5).
    settingSources: ['project'],
    strictMcpConfig: true,
    mcpServers: {},
    persistSession: false,
    allowedTools: req.bundle.allow,
    disallowedTools: [...new Set([...req.bundle.deny, ...baselineDenyRules({ baseBranch: null, defaultBranch: 'main' }), 'Bash(git push)', 'Bash(git push:*)'])],
    maxTurns: req.maxTurns,
    ...(req.maxBudgetUsd !== null ? { maxBudgetUsd: Math.max(0.01, req.maxBudgetUsd) } : {}),
    canUseTool: async (toolName, input) => {
      const reason = 'Trial runs can ask no one for permission, so a tool that no rule allows is denied.';
      hooks.deny(toolName, input, reason);
      return { behavior: 'deny', message: reason };
    },
    hooks: { PreToolUse: [{ hooks: [hooks.preToolUse] }] },
  };
  if (agentName && req.agent) {
    options.agents = {
      [agentName]: {
        description: req.agent.description,
        prompt: req.agent.prompt,
        model: req.model,
        ...(req.agent.tools?.length ? { tools: req.agent.tools } : {}),
      },
    };
    options.agent = agentName;
  } else {
    options.systemPrompt = { type: 'preset', preset: 'claude_code' };
    if (req.todayAgentType && BUILT_IN_AGENTS.has(req.todayAgentType)) options.agent = req.todayAgentType;
  }
  return options;
}

/** A PreToolUse hook that applies guard.ts and records each denial. `scope` names the scratch checkout. */
export function trialHook(onDeny: (tool: string, input: unknown, reason: string) => void, scope: ScratchScope = {}): HookCallback {
  return async (input) => {
    const toolName = String((input as { tool_name?: unknown }).tool_name ?? '');
    const toolInput = (input as { tool_input?: unknown }).tool_input;
    const decision = trialToolCheck(toolName, toolInput, scope);
    if (decision.allowed) return { continue: true };
    onDeny(toolName, toolInput, decision.reason);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
  };
}

interface ResultLike {
  subtype?: string;
  is_error?: boolean;
  result?: string;
  errors?: string[];
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  permission_denials?: { tool_name?: string; tool_use_id?: string; tool_input?: Record<string, unknown> }[];
}

export class ContainerTrialExecutor implements TrialRunExecutor {
  constructor(private readonly d: ContainerExecutorDeps) {}

  private log(msg: string, extra?: Record<string, unknown>): void {
    this.d.log?.(msg, extra);
  }

  /** Plans the container of one run. Exported for the isolation test. */
  async plan(req: TrialRunRequest): Promise<{ plan: TrialContainerPlan; image: ProjectImage; env: Record<string, string> }> {
    const image = await this.d.imageFor(req.project.id);
    const host = this.d.hostPath(req.scratchDir);
    if (!host) throw new Error('ACC does not know the host path of the scratch folder. Set HOST_WORKSPACE_DIR.');
    const plan = planTrialContainer({
      instance: this.d.instance,
      trialId: req.trialId,
      runId: req.runId,
      projectId: req.project.id,
      image: image.image,
      user: image.user,
      hostScratchDir: host,
      volumes: this.d.volumes,
      extraLabels: this.d.extraLabels,
      network: this.d.network ?? null,
    });
    const env = trialEnv(this.d.settings, req.project.providerJson, req.model);
    assertTrialIsolation(plan, env);
    return { plan, image, env };
  }

  async run(req: TrialRunRequest): Promise<TrialRunOutcome> {
    const denied: DeniedCall[] = [];
    const seen = new Set<string>();
    const deny = (tool: string, input: unknown, reason: string) => {
      const command = typeof (input as { command?: unknown } | null)?.command === 'string' ? String((input as { command: string }).command).slice(0, 1000) : null;
      const key = `${tool}\n${command ?? JSON.stringify(input ?? null).slice(0, 300)}`;
      if (seen.has(key)) return;
      seen.add(key);
      denied.push({ tool, command, reason });
    };
    const empty: TrialRunOutcome = {
      status: 'failed',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      costUsd: null,
      durationMs: null,
      numTurns: null,
      resultSubtype: null,
      outputText: null,
      denied,
      error: null,
      containerName: null,
    };
    let planned: Awaited<ReturnType<ContainerTrialExecutor['plan']>>;
    try {
      planned = await this.plan(req);
    } catch (err) {
      return { ...empty, error: errorText(err) };
    }
    const { plan, image, env } = planned;
    const started = Date.now();
    try {
      await this.d.docker.ok(plan.runArgs);
      const handle: RuntimeHandle = { container: plan.name, remoteUser: image.user, workdir: TRIAL_WORKDIR, arch: image.arch, libc: image.libc, kind: 'acc' };
      const binPath = await this.d.binaries.ensure(handle);
      const spawner = createDockerSpawner({
        handle,
        binPath,
        allowedEnv: Object.keys(env),
        processId: `trial-${req.trialId}-${req.runId}`,
        docker: this.d.exec,
        onStderr: (text) => this.log('trial claude stderr', { runId: req.runId, text: text.slice(0, 1000) }),
      });
      const options = trialOptions(req, env, { preToolUse: trialHook(deny, { root: TRIAL_WORKDIR, localDir: existsSync(req.scratchDir) ? req.scratchDir : null }), deny });
      options.spawnClaudeCodeProcess = spawner.spawn;
      options.stderr = (text) => this.log('trial claude stderr', { runId: req.runId, text: text.slice(0, 1000) });
      const outcome = await this.consume(req, options, deny);
      return { ...outcome, denied, containerName: plan.name, durationMs: outcome.durationMs ?? Date.now() - started };
    } catch (err) {
      return { ...empty, error: errorText(err), containerName: plan.name, durationMs: Date.now() - started };
    } finally {
      await this.remove(plan.name);
    }
  }

  private async consume(req: TrialRunRequest, options: Options, deny: (tool: string, input: unknown, reason: string) => void): Promise<Omit<TrialRunOutcome, 'denied' | 'containerName'>> {
    let finish: () => void = () => {};
    const done = new Promise<void>((r) => (finish = r));
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: req.prompt }, parent_tool_use_id: null };
      // Keep stdin open until the result arrives. The docker proxy cuts the
      // stream about 0.5 seconds after stdin closes (sessions/docker.ts).
      await done;
    }
    const q: QueryLike = this.d.query({ prompt: prompt(), options });
    let lastText: string | null = null;
    let result: ResultLike | null = null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void q.interrupt().catch(() => undefined);
      setTimeout(() => {
        finish();
        try {
          q.close();
        } catch {
          // Already closed.
        }
      }, 10_000).unref?.();
    }, req.timeoutMs);
    timer.unref?.();
    let failure: unknown = null;
    try {
      for await (const msg of q as AsyncIterable<SDKMessage>) {
        const m = msg as SDKMessage & { parent_tool_use_id?: string | null };
        if (m.type === 'assistant' && !m.parent_tool_use_id) {
          const content = (m as { message?: { content?: unknown } }).message?.content;
          const text = Array.isArray(content)
            ? (content as { type?: string; text?: string }[]).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n').trim()
            : '';
          if (text) lastText = text;
        }
        if (m.type === 'result') {
          result = m as unknown as ResultLike;
          finish();
          break;
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      clearTimeout(timer);
      finish();
      try {
        q.close();
      } catch {
        // Already closed.
      }
    }
    const r = result as ResultLike | null;
    for (const p of r?.permission_denials ?? []) deny(String(p.tool_name ?? 'unknown'), p.tool_input ?? null, 'A permission rule of the trial denied it.');
    const u = r?.usage ?? {};
    const inputTokens = u.input_tokens ?? 0;
    const outputTokens = u.output_tokens ?? 0;
    const cacheReadTokens = u.cache_read_input_tokens ?? 0;
    const cacheCreationTokens = u.cache_creation_input_tokens ?? 0;
    const cost =
      typeof r?.total_cost_usd === 'number' ? r.total_cost_usd : estimateCost(req.model, { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens });
    const error = timedOut
      ? `The run reached its time limit of ${Math.round(req.timeoutMs / 60_000)} minutes.`
      : failure
        ? errorText(failure)
        : !r
          ? 'The run ended without a result.'
          : r.is_error
            ? `The run ended with ${r.subtype ?? 'an error'}${r.errors?.length ? `: ${r.errors.join('; ')}` : ''}.`
            : null;
    return {
      status: r && !timedOut && !failure ? 'done' : 'failed',
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      costUsd: cost,
      durationMs: r?.duration_ms ?? null,
      numTurns: r?.num_turns ?? null,
      resultSubtype: r?.subtype ?? null,
      outputText: (typeof r?.result === 'string' && r.result.trim() ? r.result : lastText)?.slice(0, 50_000) ?? null,
      error,
    };
  }

  private async remove(name: string): Promise<void> {
    try {
      await this.d.docker.raw(['rm', '-f', '-v', name]);
    } catch (err) {
      this.log('could not remove a trial container', { name, error: errorText(err) });
    }
  }

  private async removeMatching(filters: string[]): Promise<string[]> {
    // Extra labels, such as a test's owner label, narrow the sweep to this ACC's own containers.
    const own = Object.entries(this.d.extraLabels ?? {}).map(([k, v]) => `label=${k}=${v}`);
    const ids = await this.d.docker.listIds([`label=${TRIAL_LABELS.kind}=trial`, `label=${LABELS.instance}=${this.d.instance}`, ...own, ...filters]);
    for (const id of ids) await this.remove(id);
    return ids;
  }

  sweep(): Promise<string[]> {
    return this.removeMatching([]);
  }

  removeForTrial(trialId: number): Promise<string[]> {
    return this.removeMatching([`label=${TRIAL_LABELS.trial}=${trialId}`]);
  }
}

/** Used when Docker is off, as under Vitest without a fake. */
export class UnavailableTrialExecutor implements TrialRunExecutor {
  constructor(private readonly why: string) {}
  async run(): Promise<TrialRunOutcome> {
    throw new Error(this.why);
  }
  async sweep(): Promise<string[]> {
    return [];
  }
  async removeForTrial(): Promise<string[]> {
    return [];
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
