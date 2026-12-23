// Reads a Claude config folder and lists its plugins, skills, agents, and MCP
// servers for the catalog (spec section 5, item 7, and section 6.12, item 1).
//
// The scan only reads. It never writes a file. A bad file becomes a warning,
// so one broken plugin can't stop the scan. A relative path that leaves its
// folder is refused, and so is a path that leaves the config folder through a
// symbolic link. MCP servers keep only the names of their environment
// variables and headers, never the values (spec section 10).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CatalogDetails, CatalogKind } from '../../shared/catalog.js';

export interface ScannedItem {
  kind: CatalogKind;
  key: string;
  name: string;
  pluginKey: string | null;
  marketplace: string | null;
  description: string | null;
  version: string | null;
  sourcePath: string | null;
  details: CatalogDetails;
}

export interface ScanOptions {
  /** The Claude config folder, such as /home/vscode/.claude. */
  claudeConfigDir: string;
  /** The user-level config file that holds `mcpServers`, such as ~/.claude/.claude.json. */
  userConfigFile?: string | null;
}

export interface ScanOutput {
  items: ScannedItem[];
  warnings: string[];
  /** False when the config folder itself is missing. The caller then keeps every row as present. */
  configDirFound: boolean;
}

/** The most skills or agents that the scan reads from one plugin. */
export const MAX_ENTRIES_PER_PLUGIN = 500;
/** The most plugins that the scan reads from one marketplace. */
export const MAX_PLUGINS_PER_MARKETPLACE = 1000;
/** Descriptions longer than this are cut. */
export const MAX_DESCRIPTION = 1000;
/** Files larger than this are skipped with a warning. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function cut(text: string | null): string | null {
  if (text === null) return null;
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Parses the YAML front matter of a Markdown file. It handles "key: value",
 * quoted values, escaped "\n" in values, and simple "|" or ">" blocks. That is
 * enough for the name, description, and model fields.
 */
export function parseFrontMatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!src.startsWith('---\n')) return out;
  const end = src.indexOf('\n---', 4);
  if (end === -1) return out;
  const lines = src.slice(4, end).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!.trim();
    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith('>');
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]!) || lines[i + 1] === '')) {
        block.push(lines[++i]!.trim());
      }
      value = block.join(folded ? ' ' : '\n').trim();
    } else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value
        .slice(1, -1)
        .replace(/\\\\n|\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replace(/''/g, "'").replace(/\\n/g, '\n');
    } else {
      value = value.replace(/\s+#.*$/, '').replace(/\\n/g, '\n');
    }
    out[key] = value;
  }
  return out;
}

/** Redacts a command argument that carries a secret, such as "--api-key=abc". */
function redactArgs(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  const secretFlag = /^--?[A-Za-z0-9_-]*(token|key|secret|password|passwd|auth|credential)[A-Za-z0-9_-]*$/i;
  const out: string[] = [];
  let hideNext = false;
  for (const a of args) {
    if (typeof a !== 'string') continue;
    if (hideNext) {
      out.push('<hidden>');
      hideNext = false;
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0 && secretFlag.test(a.slice(0, eq))) {
      out.push(`${a.slice(0, eq)}=<hidden>`);
    } else {
      out.push(a);
      if (secretFlag.test(a)) hideNext = true;
    }
  }
  return out;
}

/** Drops any user name, password, query, or fragment from a URL, because they can hold tokens. */
function safeUrl(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

/** Turns one MCP server entry into catalog details with names only. */
export function mcpDetails(cfg: Json, scope: 'user' | 'plugin'): CatalogDetails {
  const type = str(cfg.type);
  const url = safeUrl(cfg.url);
  let transport: CatalogDetails['transport'] = 'unknown';
  if (type === 'http' || type === 'sse' || type === 'stdio') transport = type;
  else if (!type && str(cfg.command)) transport = 'stdio';
  else if (!type && url) transport = 'http';
  return {
    scope,
    transport,
    command: str(cfg.command),
    args: redactArgs(cfg.args),
    url,
    envNames: isObject(cfg.env) ? Object.keys(cfg.env).sort() : [],
    headerNames: isObject(cfg.headers) ? Object.keys(cfg.headers).sort() : [],
  };
}

class Scan {
  readonly items: ScannedItem[] = [];
  readonly warnings: string[] = [];
  private readonly keys = new Set<string>();
  readonly root: string;
  readonly realRoot: string;

  constructor(dir: string) {
    this.root = path.resolve(dir);
    this.realRoot = realOrResolved(this.root);
  }

  warn(message: string): void {
    if (this.warnings.length < 500) this.warnings.push(message);
  }

  add(item: ScannedItem): void {
    if (this.keys.has(item.key)) return;
    this.keys.add(item.key);
    this.items.push(item);
  }

  /** True when the path stays inside the config folder after links are followed. */
  inRoot(p: string): boolean {
    return within(path.resolve(p), this.root) && within(realOrResolved(p), this.realRoot);
  }

  /**
   * Reads a JSON file. A missing file gives null without a warning when
   * `optional` is set. A broken file gives null and a warning. The warning never
   * quotes the file, because the parser's message can contain a secret.
   */
  readJson(file: string, optional: boolean): unknown {
    if (!isFile(file)) {
      if (!optional) this.warn(`The file ${file} is missing.`);
      return null;
    }
    if (!this.inRoot(file)) {
      this.warn(`The file ${file} is outside the Claude config folder, so ACC skipped it.`);
      return null;
    }
    try {
      if (statSync(file).size > MAX_FILE_BYTES) {
        this.warn(`The file ${file} is larger than 5 MB, so ACC skipped it.`);
        return null;
      }
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      this.warn(`The file ${file} is not valid JSON, so ACC skipped it.`);
      return null;
    }
  }

  readText(file: string): string | null {
    try {
      if (statSync(file).size > MAX_FILE_BYTES) return null;
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Resolves a relative path inside a base folder. It refuses an absolute
   * path, a path that climbs out of the base with "..", and a path that leaves
   * the config folder.
   */
  resolveInside(base: string, rel: string, what: string): string | null {
    if (path.isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)) {
      this.warn(`The ${what} path "${rel}" is absolute, so ACC skipped it. Only relative paths are read.`);
      return null;
    }
    const target = path.resolve(base, rel);
    if (!within(target, path.resolve(base)) || !this.inRoot(target)) {
      this.warn(`The ${what} path "${rel}" leaves its folder, so ACC skipped it.`);
      return null;
    }
    return target;
  }

  /**
   * Maps an absolute path that another container recorded, such as
   * /home/vscode/.claude/plugins/cache/x, onto this config folder.
   */
  localPath(recorded: string | null, marker: string): string | null {
    if (!recorded) return null;
    if (path.isAbsolute(recorded) && this.inRoot(recorded) && existsSync(recorded)) return path.resolve(recorded);
    const norm = recorded.replace(/\\/g, '/');
    const at = norm.indexOf(marker);
    if (at === -1) return null;
    const rest = norm.slice(at + marker.length);
    if (rest.split('/').includes('..')) return null;
    const mapped = path.join(this.root, marker, rest);
    return this.inRoot(mapped) && existsSync(mapped) ? mapped : null;
  }
}

interface InstalledInfo {
  paths: string[];
  version: string | null;
}

function readInstalled(scan: Scan): Map<string, InstalledInfo> {
  const out = new Map<string, InstalledInfo>();
  const data = scan.readJson(path.join(scan.root, 'plugins', 'installed_plugins.json'), true);
  if (data === null) return out;
  if (!isObject(data) || !isObject(data.plugins)) {
    scan.warn('The file plugins/installed_plugins.json has an unknown format, so ACC treated every plugin as not installed.');
    return out;
  }
  for (const [key, value] of Object.entries(data.plugins)) {
    // Version 2 holds an array of installs. Version 1 held one object.
    const installs = Array.isArray(value) ? value : isObject(value) ? [value] : [];
    const info: InstalledInfo = { paths: [], version: null };
    for (const inst of installs) {
      if (!isObject(inst)) continue;
      const p = str(inst.installPath);
      if (p) info.paths.push(p);
      info.version ??= str(inst.version);
    }
    out.set(key, info);
  }
  return out;
}

function firstLocalInstall(scan: Scan, info: InstalledInfo | undefined): string | null {
  for (const p of info?.paths ?? []) {
    const local = scan.localPath(p, 'plugins/cache/') ?? scan.localPath(p, 'plugins/marketplaces/');
    if (local && isDir(local)) return local;
  }
  return null;
}

function pathList(value: unknown, fallback: string): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
  // Custom paths add to the default folder, as Claude Code does.
  return [fallback, ...list];
}

interface PluginContext {
  pluginKey: string;
  pluginName: string;
  marketplace: string;
  dir: string | null;
  entry: Json;
  marketplaceSource: Record<string, unknown> | null;
  installed: InstalledInfo | undefined;
}

function scanSkills(scan: Scan, ctx: PluginContext, dir: string, manifest: Json): string[] {
  const names: string[] = [];
  const seenDirs = new Set<string>();
  const addSkill = (skillDir: string, fallbackName: string) => {
    if (seenDirs.has(skillDir) || names.length >= MAX_ENTRIES_PER_PLUGIN) return;
    seenDirs.add(skillDir);
    const file = path.join(skillDir, 'SKILL.md');
    const text = scan.readText(file);
    if (text === null) return;
    const fm = parseFrontMatter(text);
    const name = str(fm.name) ?? fallbackName;
    if (names.includes(name)) return;
    names.push(name);
    scan.add({
      kind: 'skill',
      key: `${ctx.pluginKey}/skill/${name}`,
      name,
      pluginKey: ctx.pluginKey,
      marketplace: ctx.marketplace,
      description: cut(str(fm.description)),
      version: str(fm.version),
      sourcePath: file,
      details: {},
    });
  };
  for (const rel of pathList(manifest.skills, './skills/')) {
    const base = scan.resolveInside(dir, rel, 'skills');
    if (!base || !isDir(base)) continue;
    if (isFile(path.join(base, 'SKILL.md'))) {
      addSkill(base, path.basename(base));
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(base).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (names.length >= MAX_ENTRIES_PER_PLUGIN) {
        scan.warn(`The plugin ${ctx.pluginKey} has more than ${MAX_ENTRIES_PER_PLUGIN} skills, so ACC listed only the first ones.`);
        break;
      }
      const skillDir = path.join(base, entry);
      if (isDir(skillDir) && scan.inRoot(skillDir) && isFile(path.join(skillDir, 'SKILL.md'))) addSkill(skillDir, entry);
    }
  }
  return names;
}

function scanAgents(scan: Scan, ctx: PluginContext, dir: string, manifest: Json): string[] {
  const names: string[] = [];
  const addAgent = (file: string) => {
    if (names.length >= MAX_ENTRIES_PER_PLUGIN || !scan.inRoot(file)) return;
    const text = scan.readText(file);
    if (text === null) return;
    const fm = parseFrontMatter(text);
    const name = str(fm.name) ?? path.basename(file, '.md');
    if (names.includes(name)) return;
    names.push(name);
    scan.add({
      kind: 'agent',
      key: `${ctx.pluginKey}/agent/${name}`,
      name,
      pluginKey: ctx.pluginKey,
      marketplace: ctx.marketplace,
      description: cut(str(fm.description)),
      version: null,
      sourcePath: file,
      details: { model: str(fm.model) },
    });
  };
  for (const rel of pathList(manifest.agents, './agents/')) {
    const target = scan.resolveInside(dir, rel, 'agents');
    if (!target) continue;
    if (isFile(target) && target.endsWith('.md')) {
      addAgent(target);
      continue;
    }
    if (!isDir(target)) continue;
    let entries: string[];
    try {
      entries = readdirSync(target).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (names.length >= MAX_ENTRIES_PER_PLUGIN) {
        scan.warn(`The plugin ${ctx.pluginKey} has more than ${MAX_ENTRIES_PER_PLUGIN} agents, so ACC listed only the first ones.`);
        break;
      }
      const file = path.join(target, entry);
      if (entry.endsWith('.md') && isFile(file)) addAgent(file);
    }
  }
  return names;
}

/** Reads `{ mcpServers: {...} }` or a flat map of servers. */
function serverMap(data: unknown): Json | null {
  if (!isObject(data)) return null;
  if (isObject(data.mcpServers)) return data.mcpServers;
  if ('mcpServers' in data) return null;
  return data;
}

function scanPluginMcp(scan: Scan, ctx: PluginContext, dir: string, manifest: Json): string[] {
  const names: string[] = [];
  const addAll = (servers: Json | null, sourcePath: string) => {
    if (!servers) return;
    for (const [name, cfg] of Object.entries(servers)) {
      if (!isObject(cfg) || names.includes(name) || names.length >= MAX_ENTRIES_PER_PLUGIN) continue;
      names.push(name);
      scan.add({
        kind: 'mcp_server',
        key: `${ctx.pluginKey}/mcp/${name}`,
        name,
        pluginKey: ctx.pluginKey,
        marketplace: ctx.marketplace,
        description: null,
        version: null,
        sourcePath,
        details: mcpDetails(cfg, 'plugin'),
      });
    }
  };
  const dotMcp = path.join(dir, '.mcp.json');
  addAll(serverMap(scan.readJson(dotMcp, true)), dotMcp);
  const declared = manifest.mcpServers;
  if (typeof declared === 'string') {
    const file = scan.resolveInside(dir, declared, 'MCP config');
    if (file) addAll(serverMap(scan.readJson(file, false)), file);
  } else if (isObject(declared)) {
    addAll(serverMap(declared), path.join(dir, '.claude-plugin', 'plugin.json'));
  }
  return names;
}

function scanPlugin(scan: Scan, ctx: PluginContext): void {
  let manifest: Json = {};
  let skills: string[] = [];
  let agents: string[] = [];
  let mcpServers: string[] = [];
  const dir = ctx.dir;
  if (dir) {
    const data = scan.readJson(path.join(dir, '.claude-plugin', 'plugin.json'), true);
    if (isObject(data)) manifest = data;
    skills = scanSkills(scan, ctx, dir, manifest);
    agents = scanAgents(scan, ctx, dir, manifest);
    mcpServers = scanPluginMcp(scan, ctx, dir, manifest);
  }
  scan.add({
    kind: 'plugin',
    key: ctx.pluginKey,
    name: ctx.pluginName,
    pluginKey: null,
    marketplace: ctx.marketplace,
    description: cut(str(ctx.entry.description) ?? str(manifest.description)),
    version: str(manifest.version) ?? str(ctx.entry.version) ?? ctx.installed?.version ?? null,
    sourcePath: dir,
    details: {
      marketplaceSource: ctx.marketplaceSource,
      installed: ctx.installed !== undefined,
      skills,
      agents,
      mcpServers,
    },
  });
}

function scanMarketplace(
  scan: Scan,
  name: string,
  entry: Json,
  installed: Map<string, InstalledInfo>,
  done: Set<string>,
): void {
  const marketplaceSource = isObject(entry.source) ? entry.source : null;
  let dir = scan.localPath(str(entry.installLocation), 'plugins/marketplaces/');
  if (!dir || !isDir(dir)) dir = path.join(scan.root, 'plugins', 'marketplaces', name);
  if (!isDir(dir)) {
    scan.warn(`The marketplace ${name} has no folder in plugins/marketplaces, so ACC listed none of its plugins.`);
    return;
  }
  const data = scan.readJson(path.join(dir, '.claude-plugin', 'marketplace.json'), false);
  if (data === null) return;
  if (!isObject(data) || !Array.isArray(data.plugins)) {
    scan.warn(`The marketplace ${name} has no plugin list in its marketplace.json file.`);
    return;
  }
  let count = 0;
  for (const p of data.plugins) {
    if (!isObject(p)) continue;
    const pluginName = str(p.name);
    if (!pluginName || !SAFE_NAME.test(pluginName)) {
      scan.warn(`The marketplace ${name} lists a plugin without a usable name, so ACC skipped it.`);
      continue;
    }
    if (++count > MAX_PLUGINS_PER_MARKETPLACE) {
      scan.warn(`The marketplace ${name} lists more than ${MAX_PLUGINS_PER_MARKETPLACE} plugins, so ACC listed only the first ones.`);
      break;
    }
    const pluginKey = `${pluginName}@${name}`;
    const info = installed.get(pluginKey);
    let pluginDir = firstLocalInstall(scan, info);
    if (!pluginDir && typeof p.source === 'string') {
      const resolved = scan.resolveInside(dir, p.source, `plugin ${pluginKey} source`);
      if (resolved && isDir(resolved)) pluginDir = resolved;
    }
    // An object source points outside the marketplace, such as another GitHub
    // repo. Without an install, ACC lists the plugin with no contents.
    scanPlugin(scan, { pluginKey, pluginName, marketplace: name, dir: pluginDir, entry: p, marketplaceSource, installed: info });
    done.add(pluginKey);
  }
}

function scanUserMcp(scan: Scan, file: string): void {
  if (!isFile(file)) return;
  let data: unknown;
  try {
    if (statSync(file).size > 50 * 1024 * 1024) {
      scan.warn(`The file ${file} is larger than 50 MB, so ACC skipped its MCP servers.`);
      return;
    }
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    scan.warn(`The file ${file} is not valid JSON, so ACC skipped its MCP servers.`);
    return;
  }
  if (!isObject(data) || !isObject(data.mcpServers)) return;
  for (const [name, cfg] of Object.entries(data.mcpServers)) {
    if (!isObject(cfg)) continue;
    scan.add({
      kind: 'mcp_server',
      key: `mcp/user/${name}`,
      name,
      pluginKey: null,
      marketplace: null,
      description: null,
      version: null,
      sourcePath: file,
      details: mcpDetails(cfg, 'user'),
    });
  }
}

/** Scans the config folder. It never throws for a bad file and never writes. */
export function scanClaudeConfig(opts: ScanOptions): ScanOutput {
  const scan = new Scan(opts.claudeConfigDir);
  if (!isDir(scan.root)) {
    scan.warn(`The Claude config folder ${scan.root} does not exist, so the catalog stayed as it was.`);
    if (opts.userConfigFile) scanUserMcp(scan, opts.userConfigFile);
    return { items: scan.items, warnings: scan.warnings, configDirFound: false };
  }
  const installed = readInstalled(scan);
  const done = new Set<string>();
  const known = scan.readJson(path.join(scan.root, 'plugins', 'known_marketplaces.json'), true);
  if (known !== null && !isObject(known)) {
    scan.warn('The file plugins/known_marketplaces.json has an unknown format, so ACC listed no marketplaces.');
  } else if (known) {
    for (const [name, entry] of Object.entries(known)) {
      if (!SAFE_NAME.test(name)) {
        scan.warn(`The marketplace name "${name}" has characters that ACC does not allow in a folder name, so ACC skipped it.`);
        continue;
      }
      scanMarketplace(scan, name, isObject(entry) ? entry : {}, installed, done);
    }
  }
  // A plugin can stay installed after its marketplace is removed.
  for (const [pluginKey, info] of installed) {
    if (done.has(pluginKey)) continue;
    const at = pluginKey.lastIndexOf('@');
    if (at <= 0) continue;
    const pluginName = pluginKey.slice(0, at);
    const marketplace = pluginKey.slice(at + 1);
    if (!SAFE_NAME.test(pluginName) || !SAFE_NAME.test(marketplace)) continue;
    scanPlugin(scan, {
      pluginKey,
      pluginName,
      marketplace,
      dir: firstLocalInstall(scan, info),
      entry: {},
      marketplaceSource: null,
      installed: info,
    });
  }
  if (opts.userConfigFile) scanUserMcp(scan, opts.userConfigFile);
  return { items: scan.items, warnings: scan.warnings, configDirFound: true };
}
