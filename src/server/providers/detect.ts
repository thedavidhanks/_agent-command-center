// Detects a project's own model provider from its dev container and Claude
// settings files (spec section 6.14, item 3). Every function here only reads
// files that already exist; it starts no container and runs no command, so
// it is safe to call before a project's own runtime exists.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ALL_PROVIDER_MARKERS, PROVIDER_VARS, SECRET_PROVIDER_VARS, type DetectedProvider, type ProviderVar } from '../../shared/providers.js';
import { parseJsonc } from '../runtime/devcontainer-build.js';

/** ACC refuses to read a file larger than this, so a huge file can't stall a preview or a session start. */
export const MAX_PROVIDER_FILE_BYTES = 256 * 1024;

function isProviderVar(k: string): k is ProviderVar {
  return (PROVIDER_VARS as readonly string[]).includes(k);
}

/** Only the recognized provider variables, filtered from an arbitrary env-like object. */
function pickProviderVars(env: Record<string, string> | undefined): Partial<Record<ProviderVar, string>> {
  const out: Partial<Record<ProviderVar, string>> = {};
  if (!env) return out;
  for (const [k, v] of Object.entries(env)) {
    if (isProviderVar(k) && typeof v === 'string') out[k] = v;
  }
  return out;
}

function namesAProvider(env: Record<string, string> | undefined): boolean {
  if (!env) return false;
  return Object.keys(env).some((k) => ALL_PROVIDER_MARKERS.includes(k));
}

function namesNonVertex(env: Record<string, string> | undefined): boolean {
  if (!env) return false;
  return Object.keys(env).some((k) => !isProviderVar(k) && ALL_PROVIDER_MARKERS.includes(k));
}

/** Reads `env` and `model` off a parsed Claude settings JSON object. Anything else in the file is ignored. */
function envAndModel(parsed: unknown): { env: Record<string, string>; model: string | null } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { env: {}, model: null };
  const v = parsed as Record<string, unknown>;
  const env: Record<string, string> = {};
  if (v.env && typeof v.env === 'object' && !Array.isArray(v.env)) {
    for (const [k, val] of Object.entries(v.env as Record<string, unknown>)) {
      if (typeof val === 'string') env[k] = val;
    }
  }
  return { env, model: typeof v.model === 'string' ? v.model : null };
}

/** A settings file's text, parsed with the JSONC parser. A parse failure counts as "names nothing", like a missing file. */
function fileEnvAndModel(text: string | null | undefined): { env: Record<string, string>; model: string | null } {
  if (!text) return { env: {}, model: null };
  try {
    return envAndModel(parseJsonc(text));
  } catch {
    return { env: {}, model: null };
  }
}

export interface ProviderSources {
  /** The dev container's resolved containerEnv, as Docker reports it. */
  containerEnv?: Record<string, string>;
  /** The dev container's remoteEnv, which docker exec does not inherit on its own. */
  remoteEnv?: Record<string, string>;
  /** Raw text of .claude/settings.json, or null/undefined when the project has none. */
  settingsText?: string | null;
  /** Raw text of .claude/settings.local.json, or null/undefined when the project has none. */
  localSettingsText?: string | null;
}

/**
 * Combines already-read sources into one detected provider (spec section
 * 6.14, item 3). This function does no file I/O, so a test can check the
 * precedence directly. The lead model's precedence, highest first: local
 * settings' ANTHROPIC_MODEL, project settings' ANTHROPIC_MODEL, the
 * container's ANTHROPIC_MODEL, local settings' `model` key, project
 * settings' `model` key.
 */
export function detectOwnProvider(sources: ProviderSources): DetectedProvider {
  const container = pickProviderVars(sources.containerEnv);
  const remote = pickProviderVars(sources.remoteEnv);
  const project = fileEnvAndModel(sources.settingsText);
  const local = fileEnvAndModel(sources.localSettingsText);
  const projectVars = pickProviderVars(project.env);
  const localVars = pickProviderVars(local.env);

  const env: Partial<Record<ProviderVar, string>> = { ...container, ...remote, ...projectVars, ...localVars };
  const model =
    localVars.ANTHROPIC_MODEL ?? projectVars.ANTHROPIC_MODEL ?? container.ANTHROPIC_MODEL ?? remote.ANTHROPIC_MODEL ?? local.model ?? project.model ?? null;

  const named =
    namesAProvider(sources.containerEnv) || namesAProvider(sources.remoteEnv) || namesAProvider(project.env) || namesAProvider(local.env);
  const nonVertex =
    namesNonVertex(sources.containerEnv) || namesNonVertex(sources.remoteEnv) || namesNonVertex(project.env) || namesNonVertex(local.env);

  return { named, nonVertex, env, model };
}

type GuardedRead = { text: string | null; unknown: boolean };

/**
 * Reads one file inside a project folder, refusing a file larger than
 * MAX_PROVIDER_FILE_BYTES and any path whose real location leaves
 * `rootPath` (spec section 6.14, item 3, and 10, item 1: one project must
 * not read another project's files). `realpathSync` resolves every symlink
 * in the whole path, not just a symlink at the leaf, so this also catches a
 * symlinked `.claude` directory or any other symlinked ancestor between
 * `containerPath` and the file. The real-path check runs whether or not
 * `lstat` reports the leaf itself as a symlink. The comparison appends
 * `path.posix.sep` to the resolved root before testing a prefix, so a
 * sibling folder that merely starts with the same characters (such as
 * `root` and `root-other`) cannot pass as "inside". A symlink that stays
 * inside `rootPath` is allowed to resolve there: ACC only refuses a path
 * that resolves outside the project's own folder, not every symlink. A
 * missing or dangling target, a resolution failure, and an escaping real
 * path all fail closed the same way, as a missing file, not as `unknown`
 * reported differently from absent: `readOwnProvider` already treats both
 * alike, since it only threads `.text` through.
 */
function guardedRead(containerPath: string, rootPath: string, rel: string): GuardedRead {
  const abs = path.posix.join(containerPath, ...rel.split('/'));
  if (!existsSync(abs)) return { text: null, unknown: false };
  try {
    const root = realpathSync(rootPath);
    const real = realpathSync(abs);
    if (real !== root && !real.startsWith(root + path.posix.sep)) return { text: null, unknown: true };
    const size = statSync(abs).size;
    if (size > MAX_PROVIDER_FILE_BYTES) return { text: null, unknown: true };
    return { text: readFileSync(abs, 'utf8'), unknown: false };
  } catch {
    return { text: null, unknown: true };
  }
}

/**
 * Reads a project's `.devcontainer/devcontainer.json` or `.devcontainer.json`
 * with the same guards as `guardedRead`, for a caller that wants its text
 * before running `devcontainerProviderNames` on it. Add project's folder
 * preview uses this, because no container exists yet to ask for its
 * `containerEnv` and `remoteEnv` directly (spec section 6.14, item 3).
 */
export function readDevcontainerConfigText(containerPath: string, rootPath: string): GuardedRead {
  for (const rel of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
    const r = guardedRead(containerPath, rootPath, rel);
    if (r.text !== null || r.unknown) return r;
  }
  return { text: null, unknown: false };
}

/**
 * Reads a project's own `.claude/settings.json` and `.claude/settings.local.json`
 * from disk and detects its provider, with the guards in `guardedRead`.
 * `containerEnv` and `remoteEnv`, when given, come from an already-running
 * dev container (spec section 6.14, item 3); this function reads no
 * container and no `devcontainer.json` itself. `rootPath` is the folder a
 * symlink must not leave; callers pass the project's own folder for a
 * session, and the whole workspace for an add-project preview.
 */
export function readOwnProvider(
  containerPath: string,
  rootPath: string,
  extra: { containerEnv?: Record<string, string>; remoteEnv?: Record<string, string> } = {},
): DetectedProvider {
  const settings = guardedRead(containerPath, rootPath, '.claude/settings.json');
  const local = guardedRead(containerPath, rootPath, '.claude/settings.local.json');
  return detectOwnProvider({
    containerEnv: extra.containerEnv,
    remoteEnv: extra.remoteEnv,
    settingsText: settings.text,
    localSettingsText: local.text,
  });
}

export interface DevcontainerProviderNames {
  /** Provider variable and non-Vertex marker names, each as a display string (never a secret's real value). */
  names: Record<string, string>;
  /** True when ACC could not read the config's env at all. */
  unknown: boolean;
  /** Why ACC could not read it, when `unknown` is true. */
  reason: string | null;
}

/** How ACC shows a value it won't resolve itself, such as `${localEnv:NAME:default}` (spec section 6.14, item 3). */
function describeValue(raw: string): string {
  const m = /^\$\{(?:localEnv|env):([^:}]+)(?::([^}]*))?\}$/.exec(raw.trim());
  if (!m) return raw;
  const name = m[1]!;
  const dflt = m[2];
  return dflt !== undefined && dflt !== '' ? `the host's ${name}, or ${dflt}` : `the host's ${name}`;
}

/**
 * Reads the provider variable and non-Vertex marker names out of a dev
 * container config's `containerEnv` and `remoteEnv`, for a preview before any
 * container exists (spec section 6.14, item 3). It never starts a container,
 * never runs `docker inspect`, and never resolves `${localEnv:...}` to a
 * real value; it only describes what the config names. A Docker Compose
 * config or a parse failure is reported as "ACC could not read it." This
 * function takes the config's already-read text, not a path, so it does no
 * file I/O of its own and has no symlink-escape surface; a caller that reads
 * the file from disk is the one that must apply `guardedRead`'s guards.
 */
export function devcontainerProviderNames(configText: string): DevcontainerProviderNames {
  let raw: unknown;
  try {
    raw = parseJsonc(configText);
  } catch {
    return { names: {}, unknown: true, reason: 'ACC could not parse the dev container config.' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { names: {}, unknown: true, reason: 'ACC could not parse the dev container config.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.dockerComposeFile) {
    return { names: {}, unknown: true, reason: 'ACC could not read it, because the dev container uses Docker Compose.' };
  }
  const names: Record<string, string> = {};
  for (const key of ['containerEnv', 'remoteEnv'] as const) {
    const env = obj[key];
    if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      if (typeof v !== 'string' || !ALL_PROVIDER_MARKERS.includes(k)) continue;
      names[k] = SECRET_PROVIDER_VARS.has(k) ? 'a secret value, which ACC will not show' : describeValue(v);
    }
  }
  return { names, unknown: false, reason: null };
}
