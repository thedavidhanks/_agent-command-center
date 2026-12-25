// The `docker run` plan for an ACC container (spec section 6.4, items 6 to 7,
// and "Nested projects").
//
// This module is pure. It turns a project and its definition into a list of
// mounts, environment variables, labels, and docker arguments. Every bind
// source is a host path (spec section 6.5, item 2).
import path from 'node:path';
import { KIND_NAMES } from '../../shared/account-model.js';
import { displayNameOf, type VcAccount } from '../accounts/store.js';
import type { Instance } from '../config.js';
import { hostFlavorOf, normalizeHostPath } from '../paths.js';
import { LABELS, TARGETS, VSCODE_USER, BITBUCKET_GIT_ENV, loginMount, type VolumeNames } from './constants.js';
import { hashText, type Definition } from './definitions.js';

export interface PlannedMount {
  type: 'bind' | 'volume';
  /** A host path for a bind, a volume name for a named volume, or null for an empty anonymous volume. */
  source: string | null;
  target: string;
  readonly: boolean;
  /** Why the mount exists, for the project page and the tests. */
  purpose: string;
}

export interface AccContainerInput {
  instance: Instance;
  /**
   * A workspace project has a host path, which ACC bind-mounts. A volume
   * project has its own Docker volume instead, which ACC mounts by name
   * (milestone M19). Exactly one of the two is set.
   */
  project: { id: number; slug: string; hostPath: string | null; volumeName?: string | null };
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  account: VcAccount | null;
  /** Folders of nested projects, relative to the project folder, with forward slashes. */
  nestedRelPaths: string[];
  /** The host's home folder (HOST_USERPROFILE), or null when unset. */
  hostUserProfile: string | null;
  /** Whether the host's ~/.claude/CLAUDE.md and style-examples.md exist. A bind with a missing source fails. */
  hostFiles: { claudeMd: boolean; styleExamples: boolean };
  volumes: VolumeNames;
  definition: Pick<Definition, 'template' | 'addons' | 'mounts' | 'env'>;
  /** Provider variables (spec section 6.14). */
  providerEnv: Record<string, string>;
  image: string;
  /** The image ID, so a rebuilt image changes the config hash. */
  imageId?: string;
  /** Extra labels, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  network?: string | null;
}

export interface AccContainerPlan {
  name: string;
  image: string;
  workspaceFolder: string;
  mounts: PlannedMount[];
  env: Record<string, string>;
  labels: Record<string, string>;
  /** Plain-English notes, such as a skipped bind. */
  notes: string[];
  configHash: string;
  /** The full `docker run` argument list. */
  runArgs: string[];
}

/** acc-<slug> for the daily instance and acc-dev-<slug> for the development instance (spec 6.4, item 6). */
export function accContainerName(instance: Instance, slug: string): string {
  return instance === 'daily' ? `acc-${slug}` : `acc-dev-${slug}`;
}

/** The image tag for a project that has a template or add-ons. */
export function accImageTag(instance: Instance, slug: string): string {
  return `${accContainerName(instance, slug)}:latest`;
}

/** Quotes one field of a --mount value, which Docker parses as CSV. */
function csvField(s: string): string {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function mountArg(m: PlannedMount): string {
  const parts = [`type=${m.type}`];
  if (m.source !== null) parts.push(csvField(`source=${m.source}`));
  parts.push(csvField(`target=${m.target}`));
  if (m.readonly) parts.push('readonly');
  return parts.join(',');
}

function hostJoin(root: string, ...segments: string[]): string {
  const normalized = normalizeHostPath(root);
  return hostFlavorOf(normalized) === 'win32' ? path.win32.join(normalized, ...segments) : path.posix.join(normalized, ...segments);
}

export function planAccContainer(input: AccContainerInput): AccContainerPlan {
  const { project, account, volumes } = input;
  const notes: string[] = [];
  const name = accContainerName(input.instance, project.slug);
  const workspaceFolder = `/workspaces/${project.slug}`;

  const mounts: PlannedMount[] = [];
  // 1. Only this project's folder (spec section 6.4, item 6), or only this
  //    project's own volume for a cloned project (milestone M19). The
  //    container never mounts the workspace or another project's volume.
  if (project.volumeName) {
    mounts.push({ type: 'volume', source: project.volumeName, target: workspaceFolder, readonly: false, purpose: 'project volume' });
  } else {
    if (!project.hostPath) throw new Error('The project has neither a host path nor a volume.');
    mounts.push({
      type: 'bind',
      source: normalizeHostPath(project.hostPath),
      target: workspaceFolder,
      readonly: false,
      purpose: 'project folder',
    });
  }

  // 2. An empty volume over each nested project (spec 6.4, "Nested projects").
  for (const rel of [...new Set(input.nestedRelPaths)].sort()) {
    const clean = rel.replace(/^\/+|\/+$/g, '');
    if (!clean || clean.split('/').includes('..')) continue;
    mounts.push({
      type: 'volume',
      source: null,
      target: path.posix.join(workspaceFolder, clean),
      readonly: false,
      purpose: `hides nested project ${clean}`,
    });
  }

  // 3. Shared volumes at the same paths as Dave's other containers (spec 6.4, item 7).
  mounts.push({ type: 'volume', source: volumes.claudeConfig, target: TARGETS.claudeConfig, readonly: false, purpose: 'Claude state' });
  mounts.push({ type: 'volume', source: volumes.gcloud, target: TARGETS.gcloud, readonly: false, purpose: 'gcloud and Vertex login' });

  // 4. At most one login volume: the one of the project's own account (Phase 8
  //    spec section 5.2, item 1). No other account ever reaches the container.
  const login = loginMount(account);
  if (account && login) {
    mounts.push({ type: 'volume', source: login.volume, target: login.target, readonly: false, purpose: `${KIND_NAMES[account.kind]} login for ${displayNameOf(account)}` });
    if (!account.loginFilled) {
      notes.push(`The login volume of the ${KIND_NAMES[account.kind]} account "${displayNameOf(account)}" is not filled yet, so git inside the container can't sign in. Fill it on the Settings page, under Accounts.`);
    }
  } else if (account) {
    notes.push('The NAS key stays in ACC, so the container gets no login for the NAS. ACC itself pushes to the NAS.');
  } else {
    notes.push('The project has no version control account, so the container gets no login and no commit identity.');
  }

  // 5. The host's global instructions, read-only (spec 6.4, item 6a).
  if (input.hostUserProfile) {
    if (input.hostFiles.claudeMd) {
      mounts.push({
        type: 'bind',
        source: hostJoin(input.hostUserProfile, '.claude', 'CLAUDE.md'),
        target: TARGETS.claudeMd,
        readonly: true,
        purpose: 'global CLAUDE.md',
      });
    } else notes.push('The host has no ~/.claude/CLAUDE.md, so the container gets none.');
    if (input.hostFiles.styleExamples) {
      mounts.push({
        type: 'bind',
        source: hostJoin(input.hostUserProfile, '.claude', 'style-examples.md'),
        target: TARGETS.styleExamples,
        readonly: true,
        purpose: 'global style-examples.md',
      });
    } else notes.push('The host has no ~/.claude/style-examples.md, so the container gets none.');
  } else {
    notes.push('HOST_USERPROFILE is unset, so the container gets no global CLAUDE.md.');
  }

  // 6. Volumes from the template and add-ons, such as sf-config.
  for (const m of input.definition.mounts) {
    mounts.push({ type: 'volume', source: m.source, target: m.target, readonly: m.readonly === true, purpose: 'template or add-on login' });
  }

  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: TARGETS.claudeConfig,
    ...input.providerEnv,
    ...input.definition.env,
  };
  // These come after the definition's own variables, so an edited definition
  // can't point git at another credential store.
  if (account?.kind === 'bitbucket') Object.assign(env, BITBUCKET_GIT_ENV);
  if (account?.commitName && account.commitEmail) {
    env.GIT_AUTHOR_NAME = account.commitName;
    env.GIT_AUTHOR_EMAIL = account.commitEmail;
    env.GIT_COMMITTER_NAME = account.commitName;
    env.GIT_COMMITTER_EMAIL = account.commitEmail;
  } else if (account) {
    // Without these variables, git itself refuses a commit with its own
    // "Please tell me who you are" message.
    notes.push(`The account "${displayNameOf(account)}" has no commit name and email, so the container gets no commit identity. A commit fails until Dave sets them on the Settings page, under Accounts.`);
  }

  const labelsBase: Record<string, string> = {
    [LABELS.instance]: input.instance,
    [LABELS.projectId]: String(project.id),
    [LABELS.projectSlug]: project.slug,
    [LABELS.kind]: 'acc',
    ...(input.extraLabels ?? {}),
  };
  const configHash = hashText(
    input.image,
    input.imageId ?? '',
    JSON.stringify(mounts.map((m) => [m.type, m.source, m.target, m.readonly])),
    JSON.stringify(Object.entries(env).sort()),
    JSON.stringify(Object.entries(labelsBase).sort()),
    input.network ?? '',
  );
  const labels = { ...labelsBase, [LABELS.configHash]: configHash };

  const runArgs = ['run', '--detach', '--init', '--name', name, '--user', VSCODE_USER, '--workdir', workspaceFolder];
  for (const [k, v] of Object.entries(labels)) runArgs.push('--label', `${k}=${v}`);
  for (const m of mounts) runArgs.push('--mount', mountArg(m));
  for (const [k, v] of Object.entries(env)) runArgs.push('--env', `${k}=${v}`);
  if (input.network) runArgs.push('--network', input.network);
  // Keep the container alive. Agents arrive through docker exec.
  runArgs.push(input.image, 'sleep', 'infinity');

  return { name, image: input.image, workspaceFolder, mounts, env, labels, notes, configHash, runArgs };
}
