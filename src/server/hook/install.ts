// Installs the outside-session hook (spec section 6.7, item 14).
//
// Two installs exist:
//   1. The dev container install writes the hook file, its config file, and a
//      PermissionRequest entry in settings.json of the shared
//      claude-code-config volume. ACC's own container mounts that volume at
//      CLAUDE_CONFIG_DIR. Every write first shows a preview with a unified
//      diff, and the write happens only after Dave confirms that preview.
//   2. The host install can't be written from ACC's container. The settings
//      page shows Dave the exact change to make by hand and then checks it.
//
// The preview carries a token, which is a hash of every file's current and
// planned content. The apply step plans again and refuses when the token
// differs, so ACC writes exactly what Dave saw.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hostFlavorOf } from '../paths.js';
import { unifiedDiff } from './diff.js';

export const HOOK_DIR_NAME = 'acc-hook';
export const HOOK_FILE = 'permission-hook.cjs';
export const HOOK_CONFIG_FILE = 'permission-hook.json';
/** Claude Code's timeout for the hook, in seconds (spike 7, item 4). */
export const HOOK_TIMEOUT_SECONDS = 259200;
/** Every command that ACC installs contains this text. Merge and uninstall find ACC's entries by it. */
export const HOOK_MARKER = `${HOOK_DIR_NAME}/${HOOK_FILE}`;

export class InstallError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** The hook program's path: src/hook in development and dist/node/hook in a build. */
export function hookSourcePath(): string {
  return path.resolve(import.meta.dirname, '..', '..', 'hook', HOOK_FILE);
}

export function readHookSource(file: string = hookSourcePath()): string {
  return readFileSync(file, 'utf8');
}

/** The config file that sits next to the hook (spec section 6.7, item 15). */
export interface HookFileConfig {
  url: string;
  secret: string;
  location: 'container' | 'host';
  instance: string;
}

export function configText(cfg: HookFileConfig): string {
  return `${JSON.stringify({ url: cfg.url, secret: cfg.secret, location: cfg.location, instance: cfg.instance }, null, 2)}\n`;
}

/**
 * The command for dev containers. Claude Code runs it with `sh -c` (spike 6).
 * It finds the hook in the Claude settings folder, and it ends with code 0
 * when node or the file is missing, so a broken install never changes a
 * dialog (spec section 6.7, item 12).
 */
export function containerCommand(): string {
  return `node "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/${HOOK_MARKER}" 2>/dev/null || true`;
}

/**
 * The command for the host. It has no shell syntax, so it works whichever
 * shell Claude Code uses on Windows or macOS. The path uses forward slashes,
 * which Node accepts on Windows too.
 */
export function hostCommand(hostClaudeDir: string): string {
  const lib = hostFlavorOf(hostClaudeDir) === 'win32' ? path.win32 : path.posix;
  return `node "${lib.join(hostClaudeDir, HOOK_DIR_NAME, HOOK_FILE).split('\\').join('/')}"`;
}

/** The settings entry. It never sets onFailure: 'block' (spike 7, item 7). */
export function hookEntry(command: string): Record<string, unknown> {
  return { matcher: '*', hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }] };
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isAccHook(h: unknown): boolean {
  return isObject(h) && typeof h.command === 'string' && h.command.includes(HOOK_MARKER);
}

function parseSettings(text: string | null): Json {
  if (text === null || text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InstallError(409, 'settings.json is not valid JSON. ACC will not change it. Fix the file first.');
  }
  if (!isObject(parsed)) throw new InstallError(409, 'settings.json does not hold a JSON object. ACC will not change it.');
  if (parsed.hooks !== undefined && !isObject(parsed.hooks)) throw new InstallError(409, 'The "hooks" value in settings.json is not an object.');
  const hooks = parsed.hooks as Json | undefined;
  if (hooks?.PermissionRequest !== undefined && !Array.isArray(hooks.PermissionRequest)) {
    throw new InstallError(409, 'The "hooks.PermissionRequest" value in settings.json is not a list.');
  }
  return parsed;
}

/** Removes ACC's hooks from the PermissionRequest groups. Returns true when it removed one. */
function stripAccHooks(groups: unknown[]): { groups: unknown[]; removed: boolean } {
  let removed = false;
  const out: unknown[] = [];
  for (const g of groups) {
    if (!isObject(g) || !Array.isArray(g.hooks)) {
      out.push(g);
      continue;
    }
    const kept = g.hooks.filter((h) => !isAccHook(h));
    if (kept.length === g.hooks.length) {
      out.push(g);
      continue;
    }
    removed = true;
    if (kept.length > 0) out.push({ ...g, hooks: kept });
  }
  return { groups: out, removed };
}

function stringify(settings: Json): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/**
 * Adds ACC's PermissionRequest entry to the settings text. Other hooks and
 * other settings stay as they are. An older ACC entry is replaced.
 */
export function mergeSettings(text: string | null, command: string): string {
  const settings = parseSettings(text);
  const hooks: Json = isObject(settings.hooks) ? { ...settings.hooks } : {};
  const groups = Array.isArray(hooks.PermissionRequest) ? hooks.PermissionRequest : [];
  const { groups: kept } = stripAccHooks(groups);
  hooks.PermissionRequest = [...kept, hookEntry(command)];
  return stringify({ ...settings, hooks });
}

/** Removes ACC's entry. Returns the text unchanged when it holds no ACC entry. */
export function removeFromSettings(text: string | null): string | null {
  if (text === null) return null;
  const settings = parseSettings(text);
  if (!isObject(settings.hooks) || !Array.isArray(settings.hooks.PermissionRequest)) return text;
  const { groups, removed } = stripAccHooks(settings.hooks.PermissionRequest);
  if (!removed) return text;
  const hooks: Json = { ...settings.hooks };
  if (groups.length) hooks.PermissionRequest = groups;
  else delete hooks.PermissionRequest;
  const next: Json = { ...settings };
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return stringify(next);
}

/** The ACC commands in a settings text. A file that can't be parsed has none. */
export function installedCommands(text: string | null): string[] {
  try {
    const settings = parseSettings(text);
    const groups = isObject(settings.hooks) && Array.isArray(settings.hooks.PermissionRequest) ? settings.hooks.PermissionRequest : [];
    const out: string[] = [];
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) if (isAccHook(h)) out.push((h as { command: string }).command);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Dev container install plans

export interface FileChange {
  path: string;
  action: 'create' | 'update' | 'delete' | 'unchanged';
  /** A unified diff. The secret in the config file is hidden. */
  diff: string;
}

interface PlannedFile {
  path: string;
  before: string | null;
  after: string | null;
  mode: number;
}

export interface InstallPlan {
  action: 'install' | 'uninstall';
  /** The Claude settings folder that the plan writes. */
  target: string;
  changes: FileChange[];
  token: string;
  /** The planned files. Only applyPlan reads them. */
  readonly files: PlannedFile[];
}

export interface ContainerPlanInput {
  action: 'install' | 'uninstall';
  /** The claude-code-config volume as ACC's container sees it. */
  configDir: string;
  hookSource: string;
  config: HookFileConfig;
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new InstallError(500, `ACC can't read ${file}: ${(err as Error).message}`);
  }
}

export function containerPaths(configDir: string): { settings: string; dir: string; hook: string; config: string } {
  const dir = path.join(configDir, HOOK_DIR_NAME);
  return { settings: path.join(configDir, 'settings.json'), dir, hook: path.join(dir, HOOK_FILE), config: path.join(dir, HOOK_CONFIG_FILE) };
}

export function planContainer(input: ContainerPlanInput): InstallPlan {
  const p = containerPaths(input.configDir);
  const settingsBefore = readOrNull(p.settings);
  const hookBefore = readOrNull(p.hook);
  const configBefore = readOrNull(p.config);
  const files: PlannedFile[] =
    input.action === 'install'
      ? [
          { path: p.hook, before: hookBefore, after: input.hookSource, mode: 0o644 },
          { path: p.config, before: configBefore, after: configText(input.config), mode: 0o600 },
          { path: p.settings, before: settingsBefore, after: mergeSettings(settingsBefore, containerCommand()), mode: 0o644 },
        ]
      : [
          { path: p.settings, before: settingsBefore, after: removeFromSettings(settingsBefore), mode: 0o644 },
          { path: p.hook, before: hookBefore, after: null, mode: 0o644 },
          { path: p.config, before: configBefore, after: null, mode: 0o600 },
        ];
  return finishPlan(input.action, input.configDir, files);
}

const SECRET_SHOWN = '(hidden: the secret of this ACC instance)';

function finishPlan(action: InstallPlan['action'], target: string, files: PlannedFile[]): InstallPlan {
  // The preview may end up in a screenshot, so it never shows a secret.
  const hide = (f: PlannedFile, t: string | null) =>
    t !== null && f.path.endsWith(HOOK_CONFIG_FILE) ? t.replace(/("secret"\s*:\s*")[^"]*(")/, `$1${SECRET_SHOWN}$2`) : t;
  const changes: FileChange[] = files.map((f) => {
    const shownBefore = hide(f, f.before);
    const shownAfter = hide(f, f.after);
    const action: FileChange['action'] =
      f.before === f.after ? 'unchanged' : f.before === null ? 'create' : f.after === null ? 'delete' : 'update';
    const diff = action === 'unchanged' ? '' : unifiedDiff(shownBefore, shownAfter, path.basename(f.path));
    return { path: f.path, action, diff: action !== 'unchanged' && diff === '' ? `The file's secret changes.\n` : diff };
  });
  const token = createHash('sha256')
    .update(JSON.stringify([action, target, files.map((f) => [f.path, f.before, f.after])]))
    .digest('hex');
  return { action, target, changes, token, files };
}

function writeAtomic(file: string, text: string, mode: number): void {
  let finalMode = mode;
  if (existsSync(file)) {
    // Keep the mode of a file that Dave already has, unless it must be private.
    const current = statSync(file).mode & 0o777;
    finalMode = mode === 0o600 ? 0o600 : current;
  }
  const tmp = `${file}.acc-${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: finalMode });
  chmodSync(tmp, finalMode);
  renameSync(tmp, file);
}

/** Writes the plan. Call it only after Dave confirmed the preview whose token matches. */
export function applyPlan(plan: InstallPlan): FileChange[] {
  for (const f of plan.files) {
    if (f.before === f.after) continue;
    if (f.after === null) {
      if (existsSync(f.path)) unlinkSync(f.path);
      continue;
    }
    mkdirSync(path.dirname(f.path), { recursive: true, mode: 0o700 });
    writeAtomic(f.path, f.after, f.mode);
  }
  if (plan.action === 'uninstall') {
    const dir = path.join(plan.target, HOOK_DIR_NAME);
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // A folder that can't be removed is harmless.
    }
  }
  return plan.changes;
}

// ---------------------------------------------------------------------------
// Host install instructions

export interface HostPlatformSteps {
  /** The host's ~/.claude folder. */
  claudeDir: string;
  settingsPath: string;
  hookPath: string;
  configPath: string;
  command: string;
  checkCommand: string;
}

export interface HostInstructions {
  windows: HostPlatformSteps;
  mac: HostPlatformSteps;
  /** The JSON to add under "hooks" in settings.json, for each platform. */
  settingsFragment: { windows: string; mac: string };
  configText: string;
  hookSource: string;
  steps: string[];
  /** Set when ACC can read the host's settings.json through a read-only mount. */
  readable: { path: string; platform: 'windows' | 'mac'; diff: string; installed: boolean; error?: string } | null;
}

const DEFAULT_WINDOWS_HOME = 'C:\\Users\\<your account>';
const DEFAULT_MAC_HOME = '/Users/<your account>';

function platformSteps(home: string): HostPlatformSteps {
  const lib = hostFlavorOf(home) === 'win32' ? path.win32 : path.posix;
  const claudeDir = lib.join(home, '.claude');
  const hookPath = lib.join(claudeDir, HOOK_DIR_NAME, HOOK_FILE);
  return {
    claudeDir,
    settingsPath: lib.join(claudeDir, 'settings.json'),
    hookPath,
    configPath: lib.join(claudeDir, HOOK_DIR_NAME, HOOK_CONFIG_FILE),
    command: hostCommand(claudeDir),
    checkCommand: `${hostCommand(claudeDir)} --check`,
  };
}

export function hostInstructions(opts: {
  hostUserProfile: string | null;
  hookSource: string;
  config: HookFileConfig;
  /** The host's settings.json through a read-only mount, when one exists. */
  readableSettingsPath?: string | null;
}): HostInstructions {
  const profile = opts.hostUserProfile?.trim() || null;
  const flavor = profile ? hostFlavorOf(profile) : null;
  const windows = platformSteps(flavor === 'win32' ? profile! : DEFAULT_WINDOWS_HOME);
  const mac = platformSteps(flavor === 'posix' ? profile! : DEFAULT_MAC_HOME);
  const fragment = (command: string) => JSON.stringify({ hooks: { PermissionRequest: [hookEntry(command)] } }, null, 2);

  let readable: HostInstructions['readable'] = null;
  const file = opts.readableSettingsPath;
  if (file && existsSync(file)) {
    const platform: 'windows' | 'mac' = flavor === 'posix' ? 'mac' : 'windows';
    const steps = platform === 'mac' ? mac : windows;
    try {
      const before = readFileSync(file, 'utf8');
      const installed = installedCommands(before).includes(steps.command);
      readable = { path: file, platform, installed, diff: unifiedDiff(before, mergeSettings(before, steps.command), 'settings.json') };
    } catch (err) {
      readable = { path: file, platform, installed: false, diff: '', error: (err as Error).message };
    }
  }

  return {
    windows,
    mac,
    settingsFragment: { windows: fragment(windows.command), mac: fragment(mac.command) },
    configText: configText(opts.config),
    hookSource: opts.hookSource,
    steps: [
      `Create the folder ${HOOK_DIR_NAME} inside your .claude folder.`,
      `Save the hook program there as ${HOOK_FILE}.`,
      `Save the config file there as ${HOOK_CONFIG_FILE}. It holds this instance's secret, so keep it private.`,
      'Open settings.json in your .claude folder. Add the PermissionRequest entry under "hooks", next to any hooks that are already there.',
      'Run the check command in a terminal on the host. The page shows the result when the test request arrives.',
      'Node must be on the PATH of the host. Run "node --version" first. It must print v20 or later.',
    ],
    readable,
  };
}
