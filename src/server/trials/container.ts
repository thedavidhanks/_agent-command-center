// The disposable container of one trial run (spec section 6.20, items 23
// and 23a, and section 10).
//
// The container runs from the project's own image. It mounts exactly three
// things:
//   1. The run's scratch checkout, read-write, at /workspaces/trial.
//   2. The shared claude-code-config volume, because Claude Code keeps its
//      state there.
//   3. The gcloud-config volume, read-only, for the Vertex login.
// It mounts no GitHub, Salesforce, SSH, or Bitbucket credentials and gets no
// GitHub token. A trial run therefore has no credentials with which to
// write to an outside system. planTrialContainer is pure, so a test can
// inspect every mount and variable before anything runs.
import { mountArg, type PlannedMount } from '../runtime/acc-container.js';
import { LABELS, TARGETS } from '../runtime/constants.js';

export const TRIAL_WORKDIR = '/workspaces/trial';

/** Labels on every trial container. A restart removes every container with the kind label of its own instance. */
export const TRIAL_LABELS = {
  kind: LABELS.kind,
  trial: 'acc.trial',
  run: 'acc.trial-run',
  project: 'acc.trial-project',
} as const;

export interface TrialContainerInput {
  instance: 'daily' | 'dev';
  trialId: number;
  runId: number;
  projectId: number;
  image: string;
  /** The image's remote user, normally vscode (CLAUDE.md, Constraints, item 4). */
  user: string;
  /** The scratch checkout as the Docker host sees it (spec section 6.5). */
  hostScratchDir: string;
  volumes: { claudeConfig: string; gcloud: string };
  extraLabels?: Record<string, string>;
  network?: string | null;
}

export interface TrialContainerPlan {
  name: string;
  image: string;
  user: string;
  workdir: string;
  mounts: PlannedMount[];
  env: Record<string, string>;
  labels: Record<string, string>;
  runArgs: string[];
}

export function trialContainerName(instance: 'daily' | 'dev', trialId: number, runId: number): string {
  return `${instance === 'daily' ? 'acc' : 'acc-dev'}-trial-${trialId}-${runId}`;
}

export function planTrialContainer(input: TrialContainerInput): TrialContainerPlan {
  const name = trialContainerName(input.instance, input.trialId, input.runId);
  const mounts: PlannedMount[] = [
    { type: 'bind', source: input.hostScratchDir, target: TRIAL_WORKDIR, readonly: false, purpose: 'scratch checkout' },
    { type: 'volume', source: input.volumes.claudeConfig, target: TARGETS.claudeConfig, readonly: false, purpose: 'Claude state' },
    { type: 'volume', source: input.volumes.gcloud, target: TARGETS.gcloud, readonly: true, purpose: 'Vertex login, read-only' },
  ];
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: TARGETS.claudeConfig,
    CLOUDSDK_CONFIG: TARGETS.gcloud,
  };
  const labels: Record<string, string> = {
    [LABELS.instance]: input.instance,
    [TRIAL_LABELS.kind]: 'trial',
    [TRIAL_LABELS.trial]: String(input.trialId),
    [TRIAL_LABELS.run]: String(input.runId),
    [TRIAL_LABELS.project]: String(input.projectId),
    ...(input.extraLabels ?? {}),
  };
  const runArgs = ['run', '--detach', '--init', '--name', name, '--user', input.user, '--workdir', TRIAL_WORKDIR, '--security-opt', 'no-new-privileges'];
  for (const [k, v] of Object.entries(labels)) runArgs.push('--label', `${k}=${v}`);
  for (const m of mounts) runArgs.push('--mount', mountArg(m));
  for (const [k, v] of Object.entries(env)) runArgs.push('--env', `${k}=${v}`);
  if (input.network) runArgs.push('--network', input.network);
  // The image's own entrypoint may start services. A trial needs none, so the
  // container only sleeps, and the agent arrives through docker exec.
  runArgs.push('--entrypoint', 'sleep', input.image, 'infinity');
  return { name, image: input.image, user: input.user, workdir: TRIAL_WORKDIR, mounts, env, labels, runArgs };
}

/** Mount targets and variable names that a trial container must never have. The tests and the runner check them. */
export const FORBIDDEN_TARGETS = ['/.config/gh', '/.ssh', '/.sf', '/.sfdx', '/acc-bitbucket', '/.git-credentials', '/.docker'];
export const FORBIDDEN_ENV = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|SSH_AUTH_SOCK|SF_ACCESS_TOKEN|SFDX_ACCESS_TOKEN|BITBUCKET_.*|GIT_ASKPASS|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/;

/** Throws when a plan breaks spec section 6.20, item 23a. */
export function assertTrialIsolation(plan: { mounts: PlannedMount[]; env: Record<string, string> }, sessionEnv: Record<string, string>): void {
  if (plan.mounts.length !== 3) throw new Error('A trial container must mount exactly the scratch checkout, claude-code-config, and gcloud-config.');
  for (const m of plan.mounts) {
    if (FORBIDDEN_TARGETS.some((t) => m.target.includes(t))) throw new Error(`A trial container must not mount ${m.target}.`);
  }
  for (const k of [...Object.keys(plan.env), ...Object.keys(sessionEnv)]) {
    if (FORBIDDEN_ENV.test(k)) throw new Error(`A trial run must not get the variable ${k}.`);
  }
}
