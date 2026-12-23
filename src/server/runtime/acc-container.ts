// The `docker run` plan for an ACC container (spec section 6.4, items 6 to 7,
// and "Nested projects").
//
// This module is pure. It turns a project and its definition into a list of
// mounts, environment variables, labels, and docker arguments. Every bind
// source is a host path (spec section 6.5, item 2).
import path from 'node:path';
import type { Account } from '../../shared/types.js';
import type { Instance } from '../config.js';
import { hostFlavorOf, normalizeHostPath } from '../paths.js';
import { isPlaceholderLogin } from '../settings.js';
import { LABELS, TARGETS, VSCODE_USER, ghVolumeFor, type VolumeNames } from './constants.js';
import { hashText, requiresWorkAccount, type Definition } from './definitions.js';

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
  project: { id: number; slug: string; hostPath: string | null; volumeName?: string | null; account: Account };
  /** Folders of nested projects, relative to the project folder, with forward slashes. */
  nestedRelPaths: string[];
  /** The host's home folder (HOST_USERPROFILE), or null when unset. */
  hostUserProfile: string | null;
  /** Whether the host's ~/.claude/CLAUDE.md and style-examples.md exist. A bind with a missing source fails. */
  hostFiles: { claudeMd: boolean; styleExamples: boolean };
  volumes: VolumeNames;
  /** The GitHub login and commit identity of each account, from Settings (milestone M23). */
  identities: Record<'personal' | 'work', { login: string; name: string; email: string }>;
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
  const { project, volumes } = input;
  const notes: string[] = [];
  const name = accContainerName(input.instance, project.slug);
  const workspaceFolder = `/workspaces/${project.slug}`;

  const needsWork = requiresWorkAccount(input.definition.template, input.definition.addons);
  if (needsWork.length > 0 && project.account !== 'work') {
    throw new Error(`Only work projects can use ${needsWork.join(' or ')}. This project's account is "${project.account}".`);
  }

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

  // 4. Exactly one GitHub volume, for the project's account (spec 6.10, item 1).
  const ghVolume = ghVolumeFor(project.account, volumes);
  if (ghVolume) {
    mounts.push({ type: 'volume', source: ghVolume, target: TARGETS.gh, readonly: false, purpose: `GitHub login for the ${project.account} account` });
  } else {
    notes.push('The project uses no GitHub account, so the container gets no GitHub login.');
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
  if (project.account !== 'none') {
    const id = input.identities[project.account];
    if (isPlaceholderLogin(id.login)) {
      // ACC never bakes a commit identity it knows is fake into a container
      // (milestone M23, upgrade safety). Without these variables, git itself
      // refuses a commit with its own "Please tell me who you are" message.
      notes.push(`The ${project.account} account still has the placeholder commit name and email, so the container gets no commit identity. A commit will refuse until Dave sets the real identity on the Settings page, under Accounts, or in the private defaults file.`);
    } else {
      env.GIT_AUTHOR_NAME = id.name;
      env.GIT_AUTHOR_EMAIL = id.email;
      env.GIT_COMMITTER_NAME = id.name;
      env.GIT_COMMITTER_EMAIL = id.email;
    }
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
