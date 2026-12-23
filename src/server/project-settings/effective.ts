// Reads a running runtime's effective Claude setup and compares it with the
// project's files (spec section 6.12, item 4, and milestone M17).
//
// Safety rules:
//   1. The read never starts a container. With no running runtime, it answers
//      with a message and does nothing else.
//   2. It runs two fixed `sh -c` scripts through M2's Docker wrapper, which
//      always passes `docker exec -i` and keeps stdin open. Every value that
//      varies, such as the project folder or a plugin path, passes as a
//      positional argument. No value is spliced into the script text.
//   3. The scripts only read: they run `cat`, `wc`, and a folder listing.
//   4. A random marker per read frames each file, so a file's own text can't
//      fake another file's section.
//   5. No value of an environment variable, an MCP server's command, its
//      arguments, its URL, or its headers leaves the server. The result holds
//      names and counts only.
import { isVolumeProject, volumeWhere } from '../volume-project.js';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ProjectSettingsView } from '../../shared/creation.js';
import type {
  EffectiveSetup,
  EffectiveSetupResult,
  RuntimeSettingsFile,
  RuntimeSource,
  SettingsScope,
  SetupDifference,
  SetupItemKind,
  SetupRow,
} from '../../shared/effective-setup.js';
import type { RuntimeHandle } from '../../shared/runtime.js';
import type { Project } from '../../shared/types.js';
import { NotFoundError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import type { CommandResult } from '../runtime/command.js';

/** The largest file that the read returns. A larger file is reported as skipped. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_PLUGINS = 100;
const SAFE_KEY = /^[A-Za-z0-9._@:+-]{1,200}$/;

// Shared shell functions. `f label path` prints a file between markers.
// `l label dir` lists the skill folders (with a SKILL.md) and the files in a
// folder. `n` is the marker and `max` the size limit, both set by the caller.
const SHELL_FUNCTIONS = [
  'f() {',
  '  if [ -f "$2" ]; then',
  '    s=$(wc -c < "$2" 2>/dev/null | tr -d " ")',
  '    if [ "${s:-0}" -gt "$max" ]; then printf "%s TOOBIG %s %s\\n" "$n" "$1" "$s"; return 0; fi',
  '    printf "%s FILE %s\\n" "$n" "$1"',
  '    cat "$2" 2>/dev/null',
  '    printf "\\n%s END\\n" "$n"',
  '  else',
  '    printf "%s MISSING %s\\n" "$n" "$1"',
  '  fi',
  '}',
  'l() {',
  '  printf "%s LIST %s\\n" "$n" "$1"',
  '  if [ -d "$2" ]; then',
  '    for e in "$2"/*; do',
  '      [ -e "$e" ] || continue',
  '      b=${e##*/}',
  '      if [ -d "$e" ]; then',
  '        if [ -f "$e/SKILL.md" ]; then printf "dir %s\\n" "$b"; fi',
  '      else',
  '        printf "file %s\\n" "$b"',
  '      fi',
  '    done',
  '  fi',
  '  printf "%s END\\n" "$n"',
  '}',
].join('\n');

/**
 * The first read. Its arguments are the marker, the project folder in the
 * container, and the size limit. It reads the settings files that Claude
 * Code reads, the installed plugin list, the user config with its MCP servers,
 * and the user and project skill and agent folders.
 */
export const READ_SCRIPT = [
  'n="$1"; proj="$2"; max="$3"',
  'cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"',
  'if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then uj="$CLAUDE_CONFIG_DIR/.claude.json"; else uj="$HOME/.claude.json"; fi',
  SHELL_FUNCTIONS,
  'printf "%s META config %s\\n" "$n" "$cfg"',
  'f user-settings "$cfg/settings.json"',
  'f project-settings "$proj/.claude/settings.json"',
  'f local-settings "$proj/.claude/settings.local.json"',
  'f project-mcp "$proj/.mcp.json"',
  'f installed-plugins "$cfg/plugins/installed_plugins.json"',
  'f user-config "$uj"',
  'l user-skills "$cfg/skills"',
  'l user-agents "$cfg/agents"',
  'l project-skills "$proj/.claude/skills"',
  'l project-agents "$proj/.claude/agents"',
  'printf "%s DONE\\n" "$n"',
].join('\n');

/**
 * The second read. Its arguments are the marker, the size limit, and then
 * pairs of a plugin key and its install folder. It lists each plugin's skills
 * and agents and reads its MCP config.
 */
export const PLUGIN_SCRIPT = [
  'n="$1"; max="$2"; shift 2',
  SHELL_FUNCTIONS,
  'while [ "$#" -ge 2 ]; do',
  '  printf "%s PLUGIN %s\\n" "$n" "$1"',
  '  if [ -d "$2" ]; then printf "%s FOUND\\n" "$n"; fi',
  '  l skills "$2/skills"',
  '  l agents "$2/agents"',
  '  f mcp "$2/.mcp.json"',
  '  f manifest "$2/.claude-plugin/plugin.json"',
  '  shift 2',
  'done',
  'printf "%s DONE\\n" "$n"',
].join('\n');

/** The sections of one read's output. */
export interface ReadSection {
  files: Map<string, string>;
  missing: Set<string>;
  tooBig: Map<string, number>;
  lists: Map<string, { dirs: string[]; files: string[] }>;
  found: boolean;
}

export interface ParsedRead {
  meta: Map<string, string>;
  top: ReadSection;
  plugins: Map<string, ReadSection>;
  done: boolean;
}

function emptySection(): ReadSection {
  return { files: new Map(), missing: new Set(), tooBig: new Map(), lists: new Map(), found: false };
}

/** Parses the output of READ_SCRIPT or PLUGIN_SCRIPT. It is pure, so tests feed it text. */
export function parseRead(out: string, marker: string): ParsedRead {
  const result: ParsedRead = { meta: new Map(), top: emptySection(), plugins: new Map(), done: false };
  let current = result.top;
  const prefix = `${marker} `;
  const end = `\n${marker} END\n`;
  let pos = 0;
  while (pos < out.length) {
    const nl = out.indexOf('\n', pos);
    const line = out.slice(pos, nl === -1 ? out.length : nl);
    pos = nl === -1 ? out.length : nl + 1;
    if (line === `${marker} DONE`) {
      result.done = true;
      continue;
    }
    if (line === `${marker} FOUND`) {
      current.found = true;
      continue;
    }
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    const space = rest.indexOf(' ');
    const type = space === -1 ? rest : rest.slice(0, space);
    const arg = space === -1 ? '' : rest.slice(space + 1);
    if (type === 'META') {
      const s = arg.indexOf(' ');
      if (s > 0) result.meta.set(arg.slice(0, s), arg.slice(s + 1));
    } else if (type === 'PLUGIN') {
      current = emptySection();
      result.plugins.set(arg, current);
    } else if (type === 'MISSING') {
      current.missing.add(arg);
    } else if (type === 'TOOBIG') {
      const [label, size] = arg.split(' ');
      current.tooBig.set(label ?? '', Number(size) || 0);
    } else if (type === 'FILE' || type === 'LIST') {
      // A FILE body ends with the newline that the script adds before END. A
      // LIST body ends with its last entry's newline, so the search starts one
      // character back to find an END that follows the header at once.
      const idx = out.indexOf(end, pos - 1);
      const stop = idx === -1 ? out.length : idx;
      const body = out.slice(pos, Math.max(pos, stop));
      pos = idx === -1 ? out.length : idx + end.length;
      if (type === 'FILE') {
        current.files.set(arg, body);
      } else {
        const dirs: string[] = [];
        const files: string[] = [];
        for (const entry of body.split('\n')) {
          if (entry.startsWith('dir ')) dirs.push(entry.slice(4));
          else if (entry.startsWith('file ')) files.push(entry.slice(5));
        }
        current.lists.set(arg, { dirs: dirs.sort(), files: files.sort() });
      }
    }
  }
  return result;
}

// ---- Interpreting the files ---------------------------------------------------

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string | undefined): { value: Json | null; error: boolean } {
  if (text === undefined) return { value: null, error: false };
  try {
    const v: unknown = JSON.parse(text);
    return { value: isObject(v) ? v : null, error: !isObject(v) };
  } catch {
    return { value: null, error: true };
  }
}

function count(v: unknown): number {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string').length : 0;
}

/** Summarizes one settings file. It keeps names and counts and drops every value. */
export function summarizeSettings(scope: SettingsScope, filePath: string, section: ReadSection, label: string): RuntimeSettingsFile {
  const base: RuntimeSettingsFile = {
    scope,
    path: filePath,
    exists: false,
    error: null,
    enabledPlugins: [],
    disabledPlugins: [],
    permissions: { allow: 0, deny: 0, ask: 0, defaultMode: null },
    envNames: [],
    hookEvents: [],
    model: null,
  };
  if (section.tooBig.has(label)) return { ...base, exists: true, error: `${filePath} is larger than 4 MiB, so ACC did not read it.` };
  const text = section.files.get(label);
  if (text === undefined) return base;
  const { value, error } = parseJson(text);
  if (error || !value) return { ...base, exists: true, error: `ACC can't parse ${filePath} as JSON.` };
  const enabled = isObject(value.enabledPlugins) ? value.enabledPlugins : {};
  const perms = isObject(value.permissions) ? value.permissions : {};
  return {
    ...base,
    exists: true,
    enabledPlugins: Object.keys(enabled).filter((k) => enabled[k] === true).sort(),
    disabledPlugins: Object.keys(enabled).filter((k) => enabled[k] === false).sort(),
    permissions: {
      allow: count(perms.allow),
      deny: count(perms.deny),
      ask: count(perms.ask),
      defaultMode: typeof perms.defaultMode === 'string' ? perms.defaultMode : null,
    },
    envNames: isObject(value.env) ? Object.keys(value.env).sort() : [],
    hookEvents: isObject(value.hooks) ? Object.keys(value.hooks).sort() : [],
    model: typeof value.model === 'string' ? value.model : null,
  };
}

function serverNames(v: unknown): string[] {
  if (!isObject(v)) return [];
  const servers = isObject(v.mcpServers) ? v.mcpServers : null;
  return servers ? Object.keys(servers).filter((k) => isObject(servers[k])) : [];
}

/** The installed plugins from installed_plugins.json: key, install folders, and version. */
export function installedPlugins(text: string | undefined): Map<string, { paths: string[]; version: string | null }> {
  const out = new Map<string, { paths: string[]; version: string | null }>();
  const { value } = parseJson(text);
  if (!value || !isObject(value.plugins)) return out;
  for (const [key, entry] of Object.entries(value.plugins)) {
    const installs = Array.isArray(entry) ? entry : isObject(entry) ? [entry] : [];
    const info = { paths: [] as string[], version: null as string | null };
    for (const inst of installs) {
      if (!isObject(inst)) continue;
      if (typeof inst.installPath === 'string') info.paths.push(inst.installPath);
      if (info.version === null && typeof inst.version === 'string') info.version = inst.version;
    }
    out.set(key, info);
  }
  return out;
}

const SCOPE_PATHS: { scope: SettingsScope; label: string; rel: (cfg: string, proj: string) => string }[] = [
  { scope: 'user', label: 'user-settings', rel: (cfg) => path.posix.join(cfg, 'settings.json') },
  { scope: 'project', label: 'project-settings', rel: (_c, proj) => path.posix.join(proj, '.claude/settings.json') },
  { scope: 'local', label: 'local-settings', rel: (_c, proj) => path.posix.join(proj, '.claude/settings.local.json') },
];

/** The project files that both ACC's view and the runtime read. */
const COMPARED_FILES: { label: string; rel: string }[] = [
  { label: 'project-settings', rel: '.claude/settings.json' },
  { label: 'local-settings', rel: '.claude/settings.local.json' },
  { label: 'project-mcp', rel: '.mcp.json' },
];

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

interface RowDraft {
  kind: SetupItemKind;
  name: string;
  plugin: string | null;
  inFiles: boolean;
  runtimeSource: RuntimeSource | null;
  note: string | null;
}

function rowKey(kind: SetupItemKind, name: string, plugin: string | null): string {
  return `${kind}\u0000${plugin ?? ''}\u0000${name}`;
}

/**
 * Builds the effective setup and its differences from the two reads, ACC's
 * view of the files, and the project files on disk. It is pure apart from its
 * inputs, so tests call it directly.
 */
export function buildEffectiveSetup(input: {
  first: ParsedRead;
  pluginsRead: ParsedRead | null;
  projectFolder: string;
  view: ProjectSettingsView;
  /** The project's files as ACC reads them, by relative path. Null means missing. */
  hostFiles: Record<string, string | null>;
  /** False for a volume project, whose files ACC can't read from outside (milestone M19). */
  compareFiles?: boolean;
}): { setup: EffectiveSetup; differences: SetupDifference[] } {
  const { first, view } = input;
  const top = first.top;
  const cfg = first.meta.get('config') ?? '~/.claude';
  const proj = input.projectFolder;
  const skipped: string[] = [];
  for (const [label, size] of top.tooBig) skipped.push(`ACC skipped ${label} in the runtime, because it holds ${size} bytes.`);

  const settingsFiles = SCOPE_PATHS.map((s) => summarizeSettings(s.scope, s.rel(cfg, proj), top, s.label));

  // Claude Code merges enabledPlugins from user, then project, then local settings. The last one wins.
  const enabled = new Map<string, { on: boolean; by: SettingsScope }>();
  for (const f of settingsFiles) {
    for (const k of f.enabledPlugins) enabled.set(k, { on: true, by: f.scope });
    for (const k of f.disabledPlugins) enabled.set(k, { on: false, by: f.scope });
  }
  const installed = installedPlugins(top.files.get('installed-plugins'));
  const pluginSections = input.pluginsRead?.plugins ?? new Map<string, ReadSection>();
  const plugins = [...enabled.entries()]
    .map(([key, e]) => ({ key, installed: installed.has(key), enabled: e.on, enabledBy: e.by, version: installed.get(key)?.version ?? null }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const visible = new Set(plugins.filter((p) => p.enabled && p.installed && pluginSections.get(p.key)?.found === true).map((p) => p.key));

  const rows = new Map<string, RowDraft>();
  const add = (kind: SetupItemKind, name: string, plugin: string | null, side: 'files' | RuntimeSource) => {
    const key = rowKey(kind, name, plugin);
    const row = rows.get(key) ?? { kind, name, plugin, inFiles: false, runtimeSource: null, note: null };
    if (side === 'files') row.inFiles = true;
    else row.runtimeSource ??= side;
    rows.set(key, row);
  };

  // What the files say, as ACC's settings view reads them.
  for (const p of view.plugins.filter((x) => x.enabled)) {
    add('plugin', p.key, null, 'files');
    for (const s of p.skills) add('skill', s, p.key, 'files');
    for (const a of p.agents) add('agent', a, p.key, 'files');
  }
  for (const s of view.projectSkills) add('skill', s, null, 'files');
  for (const a of view.projectAgents) add('agent', a, null, 'files');
  for (const m of view.mcpServers) add('mcp', m.name, m.source === 'plugin' ? m.plugin : null, 'files');

  // What the runtime sees.
  for (const p of plugins) if (visible.has(p.key)) add('plugin', p.key, null, p.enabledBy);
  const agentNames = (list: { files: string[] } | undefined) => (list?.files ?? []).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
  for (const s of top.lists.get('user-skills')?.dirs ?? []) add('skill', s, null, 'user');
  for (const s of top.lists.get('project-skills')?.dirs ?? []) add('skill', s, null, 'project');
  for (const a of agentNames(top.lists.get('user-agents'))) add('agent', a, null, 'user');
  for (const a of agentNames(top.lists.get('project-agents'))) add('agent', a, null, 'project');
  for (const key of visible) {
    const sec = pluginSections.get(key)!;
    for (const s of sec.lists.get('skills')?.dirs ?? []) add('skill', s, key, 'plugin');
    for (const a of agentNames(sec.lists.get('agents'))) add('agent', a, key, 'plugin');
    const names = new Set([...serverNames(parseJson(sec.files.get('mcp')).value), ...serverNames(parseJson(sec.files.get('manifest')).value)]);
    for (const m of names) add('mcp', m, key, 'plugin');
  }
  const userConfig = parseJson(top.files.get('user-config')).value;
  for (const m of serverNames(userConfig)) add('mcp', m, null, 'user config');
  const projectsConfig = userConfig && isObject(userConfig.projects) ? userConfig.projects : {};
  for (const m of serverNames(projectsConfig[proj])) add('mcp', m, null, 'project config');
  for (const m of serverNames(parseJson(top.files.get('project-mcp')).value)) add('mcp', m, null, '.mcp.json');

  // Notes and differences.
  const differences: SetupDifference[] = [];
  const pluginByKey = new Map(plugins.map((p) => [p.key, p]));
  const finalRows: SetupRow[] = [];
  for (const r of rows.values()) {
    const inRuntime = r.runtimeSource !== null;
    let note: string | null = null;
    if (r.inFiles && !inRuntime) {
      if (r.kind === 'plugin') {
        const p = pluginByKey.get(r.name);
        if (!p || !p.installed) note = `The files turn on the plugin ${r.name}, but the runtime has not installed it.`;
        else if (!p.enabled) note = `The files turn on the plugin ${r.name}, but the runtime's ${p.enabledBy} settings turn it off.`;
        else note = `The runtime lists the plugin ${r.name} as installed, but its folder is missing.`;
      } else {
        const what = r.kind === 'mcp' ? 'MCP server' : r.kind;
        const from = r.plugin ? ` from the plugin ${r.plugin}` : '';
        note = `The files set up the ${what} ${r.name}${from}, but the runtime does not see it.`;
      }
      differences.push({ kind: r.kind, name: r.name, status: 'missing', sentence: note });
    } else if (!r.inFiles && inRuntime) {
      note =
        r.runtimeSource === 'user' || r.runtimeSource === 'user config'
          ? "The runtime gets it from the user settings in its Claude folder. The project's files don't mention it."
          : r.runtimeSource === 'local'
            ? 'The runtime gets it from .claude/settings.local.json.'
            : null;
    }
    finalRows.push({ kind: r.kind, name: r.name, plugin: r.plugin, inFiles: r.inFiles, inRuntime, runtimeSource: r.runtimeSource, note });
  }
  const order: SetupItemKind[] = ['plugin', 'skill', 'agent', 'mcp'];
  finalRows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.plugin ?? '').localeCompare(b.plugin ?? '') || a.name.localeCompare(b.name));

  for (const f of input.compareFiles === false ? [] : COMPARED_FILES) {
    const host = input.hostFiles[f.rel] ?? null;
    if (top.tooBig.has(f.label)) continue;
    const runtime = top.files.get(f.label);
    if (host !== null && runtime === undefined) {
      differences.push({ kind: 'file', name: f.rel, status: 'missing', sentence: `The project folder has ${f.rel}, but the runtime can't see it.` });
    } else if (host === null && runtime !== undefined) {
      differences.push({ kind: 'file', name: f.rel, status: 'changed', sentence: `The runtime reads ${f.rel}, but the project folder has no such file.` });
    } else if (host !== null && runtime !== undefined && normalize(host) !== normalize(runtime)) {
      differences.push({ kind: 'file', name: f.rel, status: 'changed', sentence: `The runtime reads a different ${f.rel} than the project folder holds.` });
    }
  }

  return {
    setup: { configDir: cfg, projectFolder: proj, settingsFiles, plugins, rows: finalRows, skipped },
    differences,
  };
}

// ---- The service ------------------------------------------------------------

export interface EffectiveSetupDeps {
  store: ProjectsStore;
  /** ACC's view of the project's files. */
  view: (projectId: number) => ProjectSettingsView;
  /** Returns a handle only when the runtime already runs. It must never start one. */
  getHandle: (projectId: number) => Promise<RuntimeHandle | null>;
  /** Runs a command in the runtime as its remote user, in its project folder. */
  exec: (handle: RuntimeHandle, argv: string[], opts: { timeoutMs: number }) => Promise<CommandResult>;
  now?: () => Date;
  /** The marker for one read. Tests may fix it. */
  marker?: () => string;
}

export class EffectiveSetupService {
  constructor(private readonly deps: EffectiveSetupDeps) {}

  private project(projectId: number): Project {
    const p = this.deps.store.get(projectId);
    if (!p) throw new NotFoundError('Project not found.');
    return p;
  }

  private hostFiles(project: Project): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const f of COMPARED_FILES) {
      const abs = path.join(project.containerPath, ...f.rel.split('/'));
      try {
        out[f.rel] = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
      } catch {
        out[f.rel] = null;
      }
    }
    return out;
  }

  /** Reads what the running runtime sees. It never starts a runtime. */
  async read(projectId: number): Promise<EffectiveSetupResult> {
    const project = this.project(projectId);
    const readAt = (this.deps.now ? this.deps.now() : new Date()).toISOString();
    const base: EffectiveSetupResult = { projectId, running: false, message: null, error: null, container: null, readAt, setup: null, differences: [] };
    let handle: RuntimeHandle | null;
    try {
      handle = await this.deps.getHandle(projectId);
    } catch (err) {
      return { ...base, message: `ACC could not ask Docker whether the runtime runs: ${(err as Error).message}` };
    }
    if (!handle) {
      return {
        ...base,
        message:
          "The project's runtime is not running, so ACC can't read what it sees. Start it on the project page and read again. ACC does not start it from here.",
      };
    }
    const container = { name: handle.containerName, kind: handle.kind, remoteUser: handle.remoteUser };
    const marker = this.deps.marker ? this.deps.marker() : `ACC-${randomBytes(12).toString('hex')}`;
    try {
      const r1 = await this.deps.exec(handle, ['sh', '-c', READ_SCRIPT, 'acc-setup', marker, handle.projectFolder, String(MAX_READ_BYTES)], { timeoutMs: 30_000 });
      const first = parseRead(r1.stdout, marker);
      if (!first.done) {
        return { ...base, running: true, container, error: `The read in ${handle.containerName} did not finish: ${r1.stderr.trim() || `exit code ${r1.code}`}.` };
      }
      const pluginArgs: string[] = [];
      const installed = installedPlugins(first.top.files.get('installed-plugins'));
      for (const [key, info] of installed) {
        const dir = info.paths.find((p) => p.startsWith('/') && !p.includes('\n'));
        if (!SAFE_KEY.test(key) || !dir || pluginArgs.length / 2 >= MAX_PLUGINS) continue;
        pluginArgs.push(key, dir);
      }
      let pluginsRead: ParsedRead | null = null;
      if (pluginArgs.length > 0) {
        const r2 = await this.deps.exec(handle, ['sh', '-c', PLUGIN_SCRIPT, 'acc-plugins', marker, String(MAX_READ_BYTES), ...pluginArgs], { timeoutMs: 30_000 });
        pluginsRead = parseRead(r2.stdout, marker);
      }
      const { setup, differences } = buildEffectiveSetup({
        first,
        pluginsRead,
        projectFolder: handle.projectFolder,
        view: this.deps.view(projectId),
        hostFiles: isVolumeProject(project) ? {} : this.hostFiles(project),
        compareFiles: !isVolumeProject(project),
      });
      const message = isVolumeProject(project)
        ? `This is what the runtime sees. ${volumeWhere(project)} ACC can't read its files from outside, so it compares nothing with them.`
        : base.message;
      return { ...base, running: true, container, setup, differences, message };
    } catch (err) {
      return { ...base, running: true, container, error: `ACC could not read the runtime ${handle.containerName}: ${(err as Error).message}` };
    }
  }
}
