// Building a repo dev container that VS Code has not built yet
// (spec section 6.5, item 3, and spike 1).
//
// The devcontainer CLI runs inside ACC's container, so it would resolve
// ${localWorkspaceFolder} and ${localEnv:...} to container values. Spike 1
// proved this fix: ACC substitutes the host values itself, writes the result
// to a temp file, and passes it with --override-config. It also passes both
// VS Code labels with --id-label, so the result matches a container that VS
// Code would have built.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostFlavorOf, normalizeHostPath } from '../paths.js';
import type { CommandRunner } from './command.js';
import { CONFIG_FILE_LABEL, LOCAL_FOLDER_LABEL } from './devcontainer.js';

/** Strips // and /* *\/ comments and trailing commas, then parses JSON. Strings stay intact. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\' && n !== undefined) {
        out += n;
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return JSON.parse(removeTrailingCommas(out));
}

/** Removes a comma that comes right before } or ], outside strings. */
function removeTrailingCommas(s: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      out += c;
      if (c === '\\') {
        out += s[i + 1] ?? '';
        i++;
      } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      if (s[j] === '}' || s[j] === ']') continue;
    }
    out += c;
  }
  return out;
}

/** Thrown when ACC can't build a dev container itself. The hint tells Dave what to do. */
export class CannotBuildError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'CannotBuildError';
  }
}

export const OPEN_IN_VSCODE_HINT =
  'Open this project once in VS Code with "Reopen in Container". VS Code builds the container, and ACC uses it from then on.';

/**
 * The host environment that the CLI would have seen on the host. Windows sets
 * USERPROFILE, HOME, and APPDATA and never sets USER. macOS sets USER and HOME
 * and never sets USERPROFILE (spike 1).
 */
export function hostEnvFor(hostUserProfile: string | null): Record<string, string> {
  if (!hostUserProfile) return {};
  const home = normalizeHostPath(hostUserProfile);
  if (hostFlavorOf(home) === 'win32') {
    return { USERPROFILE: home, HOME: home, APPDATA: path.win32.join(home, 'AppData', 'Roaming') };
  }
  return { USER: path.posix.basename(home), HOME: home };
}

export interface OverrideInput {
  /** The project folder inside ACC's container. */
  projectContainerPath: string;
  /** The project folder on the host. */
  projectHostPath: string;
  /** From hostEnvFor(). */
  hostEnv: Record<string, string>;
  /** The config file inside ACC's container. */
  configPath: string;
  configText: string;
}

export interface OverridePlan {
  config: Record<string, unknown>;
  cliArgs: (overridePath: string) => string[];
  hostConfigPath: string;
  /** Names that the CLI's own environment must not hold. */
  unsetEnv: string[];
  cliEnv: Record<string, string>;
}

/** Finds the config file of a project, or null when it has none. */
export function findDevcontainerConfig(projectContainerPath: string): string | null {
  for (const rel of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
    const p = path.posix.join(projectContainerPath, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Builds the override config and the CLI arguments. It throws a
 * CannotBuildError for configs that ACC can't build from its container:
 *   1. A Docker Compose config, because Compose resolves relative bind paths
 *      in ACC's container (spike 1, limit 1).
 *   2. A config with an initializeCommand, because that command would run in
 *      ACC's container instead of on the host (spike 1, limit 2).
 */
export function planOverride(input: OverrideInput): OverridePlan {
  const hostFolder = normalizeHostPath(input.projectHostPath);
  const flavor = hostFlavorOf(hostFolder);
  const hp = flavor === 'win32' ? path.win32 : path.posix;
  const basename = hp.basename(hostFolder);
  const relConfig = path.posix.relative(input.projectContainerPath, input.configPath);
  const hostConfigPath = hp.join(hostFolder, ...relConfig.split('/'));

  let raw: unknown;
  try {
    raw = parseJsonc(input.configText);
  } catch (err) {
    throw new CannotBuildError(`The dev container config is not valid JSON: ${(err as Error).message}`, OPEN_IN_VSCODE_HINT);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CannotBuildError('The dev container config is not a JSON object.', OPEN_IN_VSCODE_HINT);
  }
  const original = raw as Record<string, unknown>;
  if (original.dockerComposeFile) {
    throw new CannotBuildError('The dev container uses Docker Compose, which ACC can not build from its own container.', OPEN_IN_VSCODE_HINT);
  }
  if (original.initializeCommand) {
    throw new CannotBuildError(
      'The dev container has an initializeCommand, which must run on the host. ACC would run it in its own container instead.',
      OPEN_IN_VSCODE_HINT,
    );
  }

  const localEnv = (name: string, dflt: string | undefined): string => {
    const v = Object.prototype.hasOwnProperty.call(input.hostEnv, name) ? input.hostEnv[name] : undefined;
    return v ? v : (dflt ?? '');
  };
  const substitute = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(/\$\{([^}]+)\}/g, (whole, expr: string) => {
        if (expr === 'localWorkspaceFolder') return hostFolder;
        if (expr === 'localWorkspaceFolderBasename') return basename;
        const m = /^(localEnv|env):([^:]+)(?::(.*))?$/.exec(expr);
        if (m) return localEnv(m[2]!, m[3]);
        // containerEnv, containerWorkspaceFolder, and devcontainerId stay for the CLI.
        return whole;
      });
    }
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, substitute(v)]));
    }
    return value;
  };
  const config = substitute(original) as Record<string, unknown>;

  // The override lives in /tmp, and the CLI resolves relative paths from the
  // override's folder. Build paths therefore become absolute.
  const configDir = path.posix.dirname(input.configPath);
  const abs = (p: string) => (path.posix.isAbsolute(p) ? p : path.posix.resolve(configDir, p));
  const build = config.build as Record<string, unknown> | undefined;
  if (build && typeof build === 'object') {
    if (typeof build.dockerfile === 'string') build.dockerfile = abs(build.dockerfile);
    if (typeof build.context === 'string') build.context = abs(build.context);
    else if (typeof build.dockerfile === 'string') build.context = configDir;
  }
  if (typeof config.dockerFile === 'string') {
    config.dockerFile = abs(config.dockerFile);
    config.context = abs(typeof config.context === 'string' ? config.context : '.');
  }
  if (config.features && typeof config.features === 'object') {
    config.features = Object.fromEntries(
      Object.entries(config.features as Record<string, unknown>).map(([k, v]) => [
        k.startsWith('./') || k.startsWith('../') ? abs(k) : k,
        v,
      ]),
    );
  }
  if (!config.workspaceMount) {
    const folder = typeof config.workspaceFolder === 'string' ? config.workspaceFolder : `/workspaces/${basename}`;
    config.workspaceFolder = folder;
    config.workspaceMount = `source=${hostFolder},target=${folder},type=bind,consistency=cached`;
  }

  const cliEnv: Record<string, string> = {};
  const unsetEnv: string[] = [];
  if (flavor === 'win32') {
    // ${localEnv:USERPROFILE:/Users/}${localEnv:USER} would double the home
    // path if USER stayed set to the container's vscode (spike 1).
    unsetEnv.push('USER');
    if (input.hostEnv.USERPROFILE) cliEnv.USERPROFILE = input.hostEnv.USERPROFILE;
  }

  return {
    config,
    hostConfigPath,
    cliEnv,
    unsetEnv,
    cliArgs: (overridePath: string) => [
      'up',
      '--workspace-folder',
      input.projectContainerPath,
      '--override-config',
      overridePath,
      '--mount-workspace-git-root',
      'false',
      '--id-label',
      `${LOCAL_FOLDER_LABEL}=${hostFolder}`,
      '--id-label',
      `${CONFIG_FILE_LABEL}=${hostConfigPath}`,
    ],
  };
}

export interface DevcontainerUpResult {
  containerId: string;
  remoteUser: string | null;
  remoteWorkspaceFolder: string | null;
}

/** Parses the JSON line that `devcontainer up` prints last. */
export function parseUpOutput(stdout: string): DevcontainerUpResult | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i]!) as Record<string, unknown>;
      if (o.outcome === 'success' && typeof o.containerId === 'string') {
        return {
          containerId: o.containerId,
          remoteUser: typeof o.remoteUser === 'string' ? o.remoteUser : null,
          remoteWorkspaceFolder: typeof o.remoteWorkspaceFolder === 'string' ? o.remoteWorkspaceFolder : null,
        };
      }
      if (o.outcome === 'error') return null;
    } catch {
      // Not a JSON line.
    }
  }
  return null;
}

export interface BuildDevcontainerOptions {
  runner: CommandRunner;
  projectContainerPath: string;
  projectHostPath: string;
  hostUserProfile: string | null;
  binary?: string;
  timeoutMs?: number;
  onOutput?: (chunk: string) => void;
}

/** Builds and starts a repo dev container with the devcontainer CLI. */
export async function buildDevcontainer(opts: BuildDevcontainerOptions): Promise<DevcontainerUpResult> {
  const configPath = findDevcontainerConfig(opts.projectContainerPath);
  if (!configPath) throw new CannotBuildError('The project has no devcontainer.json.', OPEN_IN_VSCODE_HINT);
  const plan = planOverride({
    projectContainerPath: opts.projectContainerPath,
    projectHostPath: opts.projectHostPath,
    hostEnv: hostEnvFor(opts.hostUserProfile),
    configPath,
    configText: readFileSync(configPath, 'utf8'),
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-override-'));
  try {
    const overridePath = path.join(dir, 'devcontainer.json');
    writeFileSync(overridePath, JSON.stringify(plan.config, null, 2));
    const r = await opts.runner.run(opts.binary ?? 'devcontainer', plan.cliArgs(overridePath), {
      env: plan.cliEnv,
      unsetEnv: plan.unsetEnv,
      timeoutMs: opts.timeoutMs ?? 30 * 60_000,
      onOutput: opts.onOutput ? (c) => opts.onOutput!(c) : undefined,
    });
    const up = parseUpOutput(r.stdout);
    if (r.code !== 0 || !up) {
      const tail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ');
      throw new CannotBuildError(`The devcontainer CLI could not build the container. ${tail}`.trim(), OPEN_IN_VSCODE_HINT);
    }
    return up;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
