// Builds the "Model provider" choice and preview for Add project's folder tab
// and git origin tab (spec section 6.14, item 1). Dave asked on 2026-12-24
// that Add project offer the same three-way choice that milestone M36a
// already put on a project's own settings page: a folder or repo's own
// setup, ACC's default provider, or a specific Vertex setup.
//
// Detection only reads files. It never starts a container and never runs
// docker exec or docker inspect, because a folder is not a project yet and a
// repo can't be read before ACC clones it (spec section 6.14, item 3, and the
// "Rules that code must enforce" section).
import type { DetectedProvider, ProviderKind, ProviderSetting } from '../../shared/providers.js';
import type { ProviderChoice, ProviderPreview } from '../../shared/add-project.js';
import { devcontainerProviderNames, readDevcontainerConfigText, readOwnProvider, type DevcontainerProviderNames } from '../providers/detect.js';
import { parseProviderJson, providerJsonFor } from '../providers/store.js';
import { isPlaceholderVertexProject } from '../settings.js';

export interface DefaultProvider {
  projectId: string;
  region: string;
}

/** A placeholder preview for when ACC never reached detection, such as a path problem that stops the plan early. */
export const EMPTY_PROVIDER_PREVIEW: ProviderPreview = {
  kind: 'own',
  provider: { kind: 'own', env: {}, model: null },
  detected: null,
  detectedUnknown: false,
  defaultProjectId: 'your-gcp-project',
  defaultRegion: 'global',
  sentence: '',
  hints: { own: '', default: '', vertex: '' },
};

const EMPTY_DEV_NAMES: DevcontainerProviderNames = { names: {}, unknown: false, reason: null };

function namesOf(detected: DetectedProvider): string {
  return Object.keys(detected.env).join(', ');
}

/** True when a folder's own setup, as far as ACC detected it, names any provider at all, Vertex or otherwise. */
function namesAProvider(detected: DetectedProvider, devNames: DevcontainerProviderNames): boolean {
  return detected.named || Object.keys(devNames.names).length > 0;
}

/**
 * Reads a folder's `.devcontainer` config and its own Claude settings files,
 * before any project row or container exists for it (spec section 6.14, item
 * 3). `rootPath` is the folder a symlink must not leave. Add project passes
 * the whole workspace mount, because the folder is not its own project yet.
 */
export function detectFolderProvider(containerPath: string, rootPath: string, hasDevcontainer: boolean): { own: DetectedProvider; devNames: DevcontainerProviderNames } {
  const own = readOwnProvider(containerPath, rootPath);
  if (!hasDevcontainer) return { own, devNames: EMPTY_DEV_NAMES };
  const read = readDevcontainerConfigText(containerPath, rootPath);
  if (read.text !== null) return { own, devNames: devcontainerProviderNames(read.text) };
  if (read.unknown) return { own, devNames: { names: {}, unknown: true, reason: "ACC could not read the folder's dev container config." } };
  return { own, devNames: EMPTY_DEV_NAMES };
}

/** The folder tab's default choice: "own" when the folder names a provider, and "default" otherwise (spec section 6.14, item 1). */
export function defaultFolderChoice(own: DetectedProvider, devNames: DevcontainerProviderNames): ProviderChoice {
  return { kind: namesAProvider(own, devNames) ? 'own' : 'default' };
}

function resolveChoice(choice: ProviderChoice): { json: string | null; problems: string[] } {
  try {
    return { json: providerJsonFor(choice), problems: [] };
  } catch (err) {
    return { json: null, problems: [(err as Error).message] };
  }
}

/** True when ACC is confident the folder's own setup names nothing at all, Vertex or otherwise. */
function confidentlyNamesNothing(detected: DetectedProvider, devNames: DevcontainerProviderNames): boolean {
  return !namesAProvider(detected, devNames) && !devNames.unknown;
}

/** "folder" for the Folder tab, "repo" for the Git origin tab. Only the wording differs; the logic is the same. */
type Subject = 'folder' | 'repo';

function sentenceFor(
  kind: ProviderKind,
  resolved: ProviderSetting,
  defaultProvider: DefaultProvider,
  detected: DetectedProvider | null,
  devNames: DevcontainerProviderNames,
  subject: Subject,
): string {
  if (kind === 'default') return `Sessions use the default provider (Vertex project ${defaultProvider.projectId}).`;
  if (kind === 'vertex') {
    const projectId = resolved.env.ANTHROPIC_VERTEX_PROJECT_ID ?? defaultProvider.projectId;
    return `Sessions use another Vertex setup (Vertex project ${projectId}).`;
  }
  // kind === 'own'
  if (!detected) return "Sessions use the project's own setup, once ACC can read it.";
  if (detected.named && Object.keys(detected.env).length === 0 && detected.nonVertex) {
    return "Sessions use the project's own setup, which names a provider ACC does not build yet.";
  }
  if (namesAProvider(detected, devNames)) return "Sessions use the project's own Vertex setup.";
  if (confidentlyNamesNothing(detected, devNames)) {
    return `Sessions use the default provider (Vertex project ${defaultProvider.projectId}). The ${subject}'s own setup names none.`;
  }
  return "Sessions use the project's own setup, once ACC can read its dev container.";
}

function hintFor(
  kind: ProviderKind,
  defaultProvider: DefaultProvider,
  detected: DetectedProvider | null,
  devNames: DevcontainerProviderNames,
  subject: Subject,
): string {
  if (kind === 'default') {
    return `ACC uses Vertex project ${defaultProvider.projectId} in region ${defaultProvider.region}. This choice wins over the ${subject}'s own files.`;
  }
  if (kind === 'vertex') {
    return `ACC uses the Vertex project, region, and model below. This choice wins over the ${subject}'s own files.`;
  }
  const base = `ACC uses the provider that the ${subject}'s dev container or Claude settings name. A ${subject} that names none uses the default provider.`;
  if (!detected) return `${base} ACC can't detect this until after it clones the repo.`;
  if (detected.named) {
    const names = namesOf(detected);
    return names
      ? `${base} ACC found ${names} named in this ${subject}'s own Claude settings.`
      : `${base} ACC found a provider it does not build yet named in this ${subject}'s own Claude settings.`;
  }
  const devKeys = Object.keys(devNames.names);
  if (devKeys.length > 0) return `${base} ACC found ${devKeys.join(', ')} named in this ${subject}'s dev container config.`;
  if (devNames.unknown) return `${base} ${devNames.reason ?? `ACC could not read the ${subject}'s dev container config.`}`;
  return `${base} ACC found no provider named in this ${subject}'s own setup.`;
}

/** All three choices' hints at once, so the shared ProviderField control can switch between them without another round trip. */
function hintsFor(
  defaultProvider: DefaultProvider,
  detected: DetectedProvider | null,
  devNames: DevcontainerProviderNames,
  subject: Subject,
): { own: string; default: string; vertex: string } {
  return {
    own: hintFor('own', defaultProvider, detected, devNames, subject),
    default: hintFor('default', defaultProvider, detected, devNames, subject),
    vertex: hintFor('vertex', defaultProvider, detected, devNames, subject),
  };
}

/** True when the effective choice falls through to ACC's default provider and that default is still the placeholder. */
function warnsPlaceholder(kind: ProviderKind, detected: DetectedProvider | null, devNames: DevcontainerProviderNames, defaultProvider: DefaultProvider): boolean {
  if (!isPlaceholderVertexProject(defaultProvider.projectId)) return false;
  if (kind === 'default') return true;
  if (kind === 'own' && detected && confidentlyNamesNothing(detected, devNames)) return true;
  return false;
}

export interface ProviderPreviewResult {
  preview: ProviderPreview;
  problems: string[];
  warnings: string[];
  /** What to store in the project's `provider_json` column, or null for "own". */
  json: string | null;
}

/** Builds the folder tab's provider preview, including detection (spec section 6.14, items 1 and 3). */
export function buildFolderProviderPreview(
  input: ProviderChoice | undefined,
  containerPath: string,
  rootPath: string,
  hasDevcontainer: boolean,
  defaultProvider: DefaultProvider,
): ProviderPreviewResult & { detection: { own: DetectedProvider; devNames: DevcontainerProviderNames } } {
  const detection = detectFolderProvider(containerPath, rootPath, hasDevcontainer);
  const choice = input ?? defaultFolderChoice(detection.own, detection.devNames);
  const { json, problems } = resolveChoice(choice);
  const resolved = parseProviderJson(json);
  const warnings: string[] = [];
  if (warnsPlaceholder(choice.kind, detection.own, detection.devNames, defaultProvider)) {
    warnings.push(`ACC's default Vertex project ID is still the placeholder ${defaultProvider.projectId}. Set it on the Settings page, under Model provider.`);
  }
  const preview: ProviderPreview = {
    kind: choice.kind,
    provider: resolved,
    detected: detection.own,
    detectedUnknown: detection.devNames.unknown,
    defaultProjectId: defaultProvider.projectId,
    defaultRegion: defaultProvider.region,
    sentence: sentenceFor(choice.kind, resolved, defaultProvider, detection.own, detection.devNames, 'folder'),
    hints: hintsFor(defaultProvider, detection.own, detection.devNames, 'folder'),
  };
  return { preview, problems, warnings, json, detection };
}

/**
 * Builds the git origin tab's provider preview. ACC can't read a repo before
 * it clones it. The folder's own setup is therefore never detected here
 * (spec section 6.14, item 3's security guard).
 */
export function buildCloneProviderPreview(input: ProviderChoice | undefined, defaultProvider: DefaultProvider): ProviderPreviewResult {
  const choice = input ?? { kind: 'own' as const };
  const { json, problems } = resolveChoice(choice);
  const resolved = parseProviderJson(json);
  const warnings: string[] = [];
  if (choice.kind === 'default' && isPlaceholderVertexProject(defaultProvider.projectId)) {
    warnings.push(`ACC's default Vertex project ID is still the placeholder ${defaultProvider.projectId}. Set it on the Settings page, under Model provider.`);
  }
  const preview: ProviderPreview = {
    kind: choice.kind,
    provider: resolved,
    detected: null,
    detectedUnknown: false,
    defaultProjectId: defaultProvider.projectId,
    defaultRegion: defaultProvider.region,
    sentence: sentenceFor(choice.kind, resolved, defaultProvider, null, EMPTY_DEV_NAMES, 'repo'),
    hints: hintsFor(defaultProvider, null, EMPTY_DEV_NAMES, 'repo'),
  };
  return { preview, problems, warnings, json };
}
