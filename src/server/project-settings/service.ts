// The project settings page (spec section 6.12, items 4 and 5).
//
// The view reads the project's files and ACC's database. A change to a
// project file is two-step, because ACC must not edit a file outside
// projects/ until Dave confirms a preview of the change (anti-goal 2 and
// CLAUDE.md rule 2). The preview returns each file's before and after text,
// a unified diff, and a plan key. The apply call must carry that key. ACC
// plans again from the files on disk and answers 409 when anything changed.
//
// ACC project rules, project permission rules, production targets, the
// account, and the provider live only in ACC's database (spec section 6.19,
// item 15). Changing them changes no project file, so they need no preview.
// Each call returns what changed. ACC never writes .claude/settings.local.json.
import { isVolumeProject, volumeWhere } from '../volume-project.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import '../../shared/creation.js';
import type {
  FieldChange,
  FileChangePreview,
  InstalledPlugin,
  ProductionTarget,
  ProjectPermissionRule,
  ProjectRule,
  ProjectSettingsView,
  ProviderSetting,
  SettingsChangePreview,
  SettingsFileChange,
  SettingsFileView,
} from '../../shared/creation.js';
import type { EventBus } from '../../shared/events.js';
import type { Account, Project } from '../../shared/types.js';
import type { CatalogService } from '../catalog/service.js';
import { mergeBundles, normalizeRules, validateRule, validateRules } from '../catalog/rules.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import { resolveSelection } from '../creation/selection.js';
import type { Settings } from '../settings.js';
import { unifiedDiff } from './diff.js';

export interface ProjectSettingsDeps {
  db: Db;
  bus: EventBus;
  store: ProjectsStore;
  catalog: CatalogService;
  settings: Settings;
}

const SETTINGS = '.claude/settings.json';
const SETTINGS_LOCAL = '.claude/settings.local.json';
const MCP = '.mcp.json';
const CLAUDE_MD = 'CLAUDE.md';
const MAX_FILE = 1024 * 1024;
const TARGET_VALUE = /^[A-Za-z0-9._@:/-]{1,100}$/;
const MODEL = /^[A-Za-z0-9._@:/[\]-]{1,100}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
const REGION = /^[a-z0-9-]{2,40}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

interface FileState {
  rel: string;
  abs: string;
  exists: boolean;
  text: string | null;
}

export class ProjectSettingsService {
  constructor(private readonly deps: ProjectSettingsDeps) {}

  private project(projectId: number): Project {
    const p = this.deps.store.get(projectId);
    if (!p) throw new NotFoundError('Project not found.');
    return p;
  }

  private read(project: Project, rel: string): FileState {
    const abs = path.join(project.containerPath, ...rel.split('/'));
    if (!existsSync(abs)) return { rel, abs, exists: false, text: null };
    const buf = readFileSync(abs);
    if (buf.length > MAX_FILE) throw new ConflictError(`${rel} is larger than 1 MiB, so ACC won't read it.`);
    return { rel, abs, exists: true, text: buf.toString('utf8') };
  }

  private jsonView(project: Project, rel: string): SettingsFileView {
    const f = this.read(project, rel);
    if (!f.exists) return { path: rel, exists: false, json: null, error: null };
    try {
      return { path: rel, exists: true, json: JSON.parse(f.text!), error: null };
    } catch {
      return { path: rel, exists: true, json: null, error: `ACC can't parse ${rel} as JSON.` };
    }
  }

  private listNames(dir: string, pick: (name: string, isDir: boolean) => string | null): string[] {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir, { withFileTypes: true })
        .map((d) => pick(d.name, d.isDirectory()))
        .filter((n): n is string => n !== null)
        .sort();
    } catch {
      return [];
    }
  }

  // ---- The view ----

  view(projectId: number): ProjectSettingsView {
    const project = this.project(projectId);
    const settings = this.jsonView(project, SETTINGS);
    const settingsLocal = this.jsonView(project, SETTINGS_LOCAL);
    const mcp = this.jsonView(project, MCP);
    const md = this.read(project, CLAUDE_MD);
    const s = isObject(settings.json) ? settings.json : {};

    const enabled = isObject(s.enabledPlugins) ? s.enabledPlugins : {};
    const pluginKeys = Object.keys(enabled);
    const catalogItems = this.deps.catalog.getByKeys(pluginKeys);
    const plugins: InstalledPlugin[] = pluginKeys.map((key) => {
      const item = catalogItems.get(key) ?? null;
      const children = item ? this.deps.catalog.list({ plugin: key }) : [];
      return {
        key,
        enabled: enabled[key] === true,
        catalogId: item?.id ?? null,
        reviewState: item?.reviewState ?? null,
        skills: children.filter((c) => c.kind === 'skill').map((c) => c.name),
        agents: children.filter((c) => c.kind === 'agent').map((c) => c.name),
      };
    });

    const mcpServers: ProjectSettingsView['mcpServers'] = [];
    const mcpJson = isObject(mcp.json) ? mcp.json : {};
    const servers = isObject(mcpJson.mcpServers) ? mcpJson.mcpServers : {};
    for (const name of Object.keys(servers)) mcpServers.push({ name, source: '.mcp.json', plugin: null });
    for (const p of plugins.filter((x) => x.enabled)) {
      for (const c of this.deps.catalog.list({ plugin: p.key, kind: 'mcp_server' })) {
        mcpServers.push({ name: c.name, source: 'plugin', plugin: p.key });
      }
    }

    const perms = isObject(s.permissions) ? s.permissions : {};
    const row = this.row(projectId);
    const claudeDir = path.join(project.containerPath, '.claude');
    return {
      projectId,
      folder: project.containerPath,
      filesUnavailable: isVolumeProject(project)
        ? `${volumeWhere(project)} ACC can't read or change its Claude files from outside yet, so this page shows only the settings that live in ACC's database.`
        : null,
      files: {
        settings,
        settingsLocal,
        mcp,
        claudeMd: { exists: md.exists, content: md.text },
      },
      plugins,
      projectSkills: this.listNames(path.join(claudeDir, 'skills'), (n, dir) => (dir ? n : null)),
      projectAgents: this.listNames(path.join(claudeDir, 'agents'), (n, dir) => (!dir && n.endsWith('.md') ? n.slice(0, -3) : null)),
      mcpServers,
      permissions: {
        allow: stringList(perms.allow),
        deny: stringList(perms.deny),
        ask: stringList(perms.ask),
        defaultMode: typeof perms.defaultMode === 'string' ? perms.defaultMode : null,
      },
      provider: parseProvider(row.provider_json),
      account: project.account,
      githubLogin: project.account === 'none' ? null : this.deps.settings.get('accounts.identities')[project.account].login,
      remote: project.gitRemote,
      runtime: { choice: project.runtime, template: row.runtime_template, addons: safeList(row.runtime_addons_json) },
      rules: this.rules(projectId),
      permissionRules: this.permissionRules(projectId),
      productionTargets: parseTargets(row.production_targets_json),
      creation: this.creation(projectId),
      leadModel: row.model_pin,
      phoneAlertsEnabled: project.phoneAlertsEnabled,
    };
  }

  private row(projectId: number): {
    provider_json: string | null;
    production_targets_json: string;
    runtime_template: string | null;
    runtime_addons_json: string;
    model_pin: string | null;
  } {
    return this.deps.db
      .prepare('SELECT provider_json, production_targets_json, runtime_template, runtime_addons_json, model_pin FROM projects WHERE id = ?')
      .get(projectId) as never;
  }

  private creation(projectId: number): ProjectSettingsView['creation'] {
    const r = this.deps.db
      .prepare('SELECT remote_kind, remote_url, status, created_at FROM project_creations WHERE project_id = ? ORDER BY id DESC LIMIT 1')
      .get(projectId) as { remote_kind: 'nas' | 'github' | 'bitbucket'; remote_url: string | null; status: string; created_at: string } | undefined;
    return r ? { remoteKind: r.remote_kind, remoteUrl: r.remote_url, status: r.status, createdAt: r.created_at } : null;
  }

  // ---- File changes: preview and apply ----

  /** Plans a change to the project's files. It writes nothing. */
  preview(projectId: number, change: SettingsFileChange): SettingsChangePreview {
    return this.plan(projectId, change).preview;
  }

  private plan(projectId: number, change: SettingsFileChange): { preview: SettingsChangePreview; writes: { abs: string; after: string }[] } {
    const project = this.project(projectId);
    const problems: string[] = [];
    const warnings: string[] = [];
    const description: string[] = [];
    const files: FileChangePreview[] = [];
    const writes: { abs: string; after: string }[] = [];
    if (isVolumeProject(project)) problems.push(`${volumeWhere(project)} ACC can't change its files from outside yet. Edit them in the project's container.`);
    else if (!existsSync(project.containerPath)) problems.push('The project folder is missing.');

    const settingsFile = this.read(project, SETTINGS);
    const mcpFile = this.read(project, MCP);
    const mdFile = this.read(project, CLAUDE_MD);

    let settings: Record<string, unknown> = {};
    if (settingsFile.exists) {
      try {
        const parsed: unknown = JSON.parse(settingsFile.text!);
        if (!isObject(parsed)) throw new Error('not an object');
        settings = parsed;
      } catch {
        problems.push(`ACC can't parse ${SETTINGS} as a JSON object, so it won't change it.`);
      }
    }
    let mcp: Record<string, unknown> = {};
    if (mcpFile.exists) {
      try {
        const parsed: unknown = JSON.parse(mcpFile.text!);
        if (!isObject(parsed)) throw new Error('not an object');
        mcp = parsed;
      } catch {
        problems.push(`ACC can't parse ${MCP} as a JSON object, so it won't change it.`);
      }
    }

    // Plugins and MCP servers from the catalog (spec section 6.12, item 2).
    const addKeys = [...(change.enablePlugins ?? []), ...(change.addMcpServers ?? [])];
    const selection = addKeys.length > 0 ? resolveSelection(this.deps.catalog, addKeys) : null;
    if (selection) {
      problems.push(...selection.problems);
      warnings.push(...selection.warnings);
      for (const a of selection.accAgents) {
        warnings.push(`The settings page does not write ACC's catalog agent "${a.name}" into the repo. Apply its suggestion on the Review page to make it an ACC project agent instead.`);
      }
    }
    const enabled: Record<string, unknown> = isObject(settings.enabledPlugins) ? { ...settings.enabledPlugins } : {};
    const markets: Record<string, unknown> = isObject(settings.extraKnownMarketplaces) ? { ...settings.extraKnownMarketplaces } : {};
    for (const key of selection?.plugins ?? []) {
      if (enabled[key] !== true) {
        enabled[key] = true;
        description.push(`ACC turns on the plugin ${key} in ${SETTINGS}.`);
      }
    }
    for (const [name, value] of Object.entries(selection?.marketplaces ?? {})) {
      if (!(name in markets)) {
        markets[name] = value;
        description.push(`ACC adds the marketplace ${name} to extraKnownMarketplaces.`);
      }
    }
    for (const key of change.disablePlugins ?? []) {
      if (key in enabled) {
        delete enabled[key];
        description.push(`ACC removes the plugin ${key} from ${SETTINGS}.`);
      } else warnings.push(`The plugin ${key} is not in ${SETTINGS}, so nothing changes for it.`);
    }

    // Permission rules and bundles.
    const perms: Record<string, unknown> = isObject(settings.permissions) ? { ...settings.permissions } : {};
    let allow = stringList(perms.allow);
    let deny = stringList(perms.deny);
    const addAllow = normalizeRules(change.addAllow ?? []);
    const addDeny = normalizeRules(change.addDeny ?? []);
    const check = validateRules(addAllow, addDeny);
    for (const p of check.problems) problems.push(`The ${p.list} rule "${p.rule}" is not valid. ${p.message}`);
    for (const w of check.warnings) warnings.push(`The ${w.list} rule "${w.rule}": ${w.message}`);
    let fromBundles = { allow: [] as string[], deny: [] as string[] };
    if ((change.addBundles ?? []).length > 0) {
      try {
        const bundles = this.deps.catalog.bundles.getMany(change.addBundles!);
        fromBundles = mergeBundles(bundles);
        description.push(`ACC merges the rules of the bundles ${bundles.map((b) => `"${b.name}"`).join(', ')}.`);
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    const beforeAllow = [...allow];
    const beforeDeny = [...deny];
    allow = normalizeRules([...allow, ...fromBundles.allow, ...addAllow]);
    deny = normalizeRules([...deny, ...fromBundles.deny, ...addDeny]);
    const removeAllow = new Set(change.removeAllow ?? []);
    const removeDeny = new Set(change.removeDeny ?? []);
    allow = allow.filter((r) => !removeAllow.has(r));
    deny = deny.filter((r) => !removeDeny.has(r));
    for (const r of allow.filter((x) => !beforeAllow.includes(x))) description.push(`ACC adds the allow rule ${r}.`);
    for (const r of deny.filter((x) => !beforeDeny.includes(x))) description.push(`ACC adds the deny rule ${r}.`);
    for (const r of beforeAllow.filter((x) => !allow.includes(x))) description.push(`ACC removes the allow rule ${r}.`);
    for (const r of beforeDeny.filter((x) => !deny.includes(x))) description.push(`ACC removes the deny rule ${r}.`);

    // Build the new settings.json, keeping every other key.
    const nextSettings: Record<string, unknown> = { ...settings };
    const permsChanged = allow.join('\n') !== beforeAllow.join('\n') || deny.join('\n') !== beforeDeny.join('\n');
    if (permsChanged) nextSettings.permissions = { ...perms, allow, deny };
    if (Object.keys(markets).length > 0 || 'extraKnownMarketplaces' in settings) nextSettings.extraKnownMarketplaces = markets;
    if (Object.keys(enabled).length > 0 || 'enabledPlugins' in settings) nextSettings.enabledPlugins = enabled;
    const settingsAfter = json(nextSettings);
    // Reformatting alone is not a change, so ACC compares the parsed values.
    const pluginsChanged = JSON.stringify(enabled) !== JSON.stringify(isObject(settings.enabledPlugins) ? settings.enabledPlugins : {});
    const marketsChanged = JSON.stringify(markets) !== JSON.stringify(isObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {});
    if (permsChanged || pluginsChanged || marketsChanged) {
      this.addFile(files, writes, settingsFile, settingsAfter);
    }

    // .mcp.json.
    const servers: Record<string, unknown> = isObject(mcp.mcpServers) ? { ...mcp.mcpServers } : {};
    let mcpChanged = false;
    for (const [name, entry] of Object.entries(selection?.mcpServers ?? {})) {
      if (name in servers) {
        warnings.push(`${MCP} already has a server named "${name}", so ACC leaves it unchanged.`);
        continue;
      }
      servers[name] = entry;
      mcpChanged = true;
      description.push(`ACC adds the MCP server ${name} to ${MCP}.`);
    }
    for (const name of change.removeMcpServers ?? []) {
      if (name in servers) {
        delete servers[name];
        mcpChanged = true;
        description.push(`ACC removes the MCP server ${name} from ${MCP}.`);
      } else warnings.push(`${MCP} has no server named "${name}".`);
    }
    if (mcpChanged) this.addFile(files, writes, mcpFile, json({ ...mcp, mcpServers: servers }));

    // CLAUDE.md.
    if (change.claudeMd !== undefined) {
      if (typeof change.claudeMd !== 'string' || change.claudeMd.length > 200_000) {
        problems.push('The new CLAUDE.md must be text of at most 200,000 characters.');
      } else {
        const after = change.claudeMd.endsWith('\n') ? change.claudeMd : change.claudeMd + '\n';
        if (after !== mdFile.text) {
          this.addFile(files, writes, mdFile, after);
          description.push(mdFile.exists ? 'ACC rewrites CLAUDE.md as shown.' : 'ACC creates CLAUDE.md as shown.');
        }
      }
    }

    if (files.length === 0 && problems.length === 0) problems.push('This change leaves every file as it is.');
    for (const f of files) {
      try {
        this.assertInside(project, f.path);
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    const planKey = createHash('sha256')
      .update(JSON.stringify([projectId, files.map((f) => [f.path, f.before, f.after])]))
      .digest('hex')
      .slice(0, 32);
    return { preview: { projectId, description, files, warnings, problems, planKey }, writes };
  }

  private addFile(files: FileChangePreview[], writes: { abs: string; after: string }[], f: FileState, after: string): void {
    files.push({ path: f.rel, existed: f.exists, before: f.text, after, diff: unifiedDiff(f.text, after, f.rel) });
    writes.push({ abs: f.abs, after });
  }

  /** Refuses a write whose real path leaves the project folder, such as through a symbolic link. */
  private assertInside(project: Project, rel: string): void {
    const root = realpathSync(project.containerPath);
    let dir = path.dirname(path.join(project.containerPath, ...rel.split('/')));
    while (!existsSync(dir)) dir = path.dirname(dir);
    const real = realpathSync(dir);
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error(`ACC won't write ${rel}, because its folder leads outside the project.`);
    }
    const abs = path.join(project.containerPath, ...rel.split('/'));
    if (existsSync(abs)) {
      const realFile = realpathSync(abs);
      if (!realFile.startsWith(root + path.sep)) throw new Error(`ACC won't write ${rel}, because it links outside the project.`);
    }
  }

  /** Writes the change. The plan key must match a fresh plan of the same change. */
  apply(projectId: number, change: SettingsFileChange, planKey: string): { preview: SettingsChangePreview; written: string[] } {
    const { preview, writes } = this.plan(projectId, change);
    if (preview.problems.length > 0) throw new ConflictError(preview.problems.join(' '), { preview });
    if (planKey !== preview.planKey) {
      throw new ConflictError('The files changed since the preview. Check the new preview and confirm again.', { preview });
    }
    for (const w of writes) {
      mkdirSync(path.dirname(w.abs), { recursive: true });
      writeFileSync(w.abs, w.after);
    }
    const written = preview.files.map((f) => f.path);
    this.deps.bus.publish('project.settings_changed', { projectId, files: written, fields: [] });
    return { preview, written };
  }

  // ---- Database-only settings ----

  rules(projectId: number): ProjectRule[] {
    const rows = this.deps.db
      .prepare('SELECT id, text, source, enabled, created_at, updated_at FROM project_rules WHERE project_id = ? ORDER BY id')
      .all(projectId) as { id: number; text: string; source: 'dave' | 'finding'; enabled: number; created_at: string; updated_at: string }[];
    return rows.map((r) => ({ id: r.id, text: r.text, source: r.source, enabled: r.enabled === 1, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  private rule(projectId: number, ruleId: number): ProjectRule {
    const r = this.rules(projectId).find((x) => x.id === ruleId);
    if (!r) throw new NotFoundError('Rule not found.');
    return r;
  }

  private cleanRuleText(text: unknown): string {
    if (typeof text !== 'string' || !text.trim()) throw new InvalidInputError('A project rule needs text.');
    if (text.length > 4000) throw new InvalidInputError('A project rule is limited to 4,000 characters.');
    return text.trim();
  }

  addRule(projectId: number, text: string): { rule: ProjectRule; changes: FieldChange[] } {
    this.project(projectId);
    const now = new Date().toISOString();
    const info = this.deps.db
      .prepare("INSERT INTO project_rules (project_id, text, source, enabled, created_at, updated_at) VALUES (?, ?, 'dave', 1, ?, ?)")
      .run(projectId, this.cleanRuleText(text), now, now);
    const rule = this.rule(projectId, Number(info.lastInsertRowid));
    this.changed(projectId, ['rules']);
    return { rule, changes: [{ field: 'rules', before: null, after: rule }] };
  }

  updateRule(projectId: number, ruleId: number, patch: { text?: string; enabled?: boolean }): { rule: ProjectRule; changes: FieldChange[] } {
    const before = this.rule(projectId, ruleId);
    const text = patch.text !== undefined ? this.cleanRuleText(patch.text) : before.text;
    const enabled = patch.enabled ?? before.enabled;
    this.deps.db
      .prepare('UPDATE project_rules SET text = ?, enabled = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(text, enabled ? 1 : 0, new Date().toISOString(), ruleId, projectId);
    const rule = this.rule(projectId, ruleId);
    this.changed(projectId, ['rules']);
    return { rule, changes: [{ field: 'rules', before, after: rule }] };
  }

  deleteRule(projectId: number, ruleId: number): { changes: FieldChange[] } {
    const before = this.rule(projectId, ruleId);
    this.deps.db.prepare('DELETE FROM project_rules WHERE id = ? AND project_id = ?').run(ruleId, projectId);
    this.changed(projectId, ['rules']);
    return { changes: [{ field: 'rules', before, after: null }] };
  }

  permissionRules(projectId: number): ProjectPermissionRule[] {
    const rows = this.deps.db
      .prepare('SELECT id, behavior, rule, source, created_at FROM project_permission_rules WHERE project_id = ? ORDER BY id')
      .all(projectId) as { id: number; behavior: 'allow' | 'deny'; rule: string; source: ProjectPermissionRule['source']; created_at: string }[];
    return rows.map((r) => ({ id: r.id, behavior: r.behavior, rule: r.rule, source: r.source, createdAt: r.created_at }));
  }

  addPermissionRule(projectId: number, behavior: 'allow' | 'deny', rule: string): { rule: ProjectPermissionRule; changes: FieldChange[] } {
    this.project(projectId);
    if (behavior !== 'allow' && behavior !== 'deny') throw new InvalidInputError('The behavior must be "allow" or "deny".');
    const trimmed = String(rule ?? '').trim();
    const check = validateRule(trimmed);
    if (check.error) throw new InvalidInputError(`The rule "${trimmed}" is not valid. ${check.error}`);
    const exists = this.permissionRules(projectId).find((r) => r.behavior === behavior && r.rule === trimmed);
    if (exists) throw new ConflictError(`The project already has the ${behavior} rule ${trimmed}.`);
    const info = this.deps.db
      .prepare("INSERT INTO project_permission_rules (project_id, behavior, rule, source, created_at) VALUES (?, ?, ?, 'dave', ?)")
      .run(projectId, behavior, trimmed, new Date().toISOString());
    const added = this.permissionRules(projectId).find((r) => r.id === Number(info.lastInsertRowid))!;
    this.changed(projectId, ['permissionRules']);
    return { rule: added, changes: [{ field: 'permissionRules', before: null, after: added }] };
  }

  deletePermissionRule(projectId: number, ruleId: number): { changes: FieldChange[] } {
    const before = this.permissionRules(projectId).find((r) => r.id === ruleId);
    if (!before) throw new NotFoundError('Permission rule not found.');
    this.deps.db.prepare('DELETE FROM project_permission_rules WHERE id = ? AND project_id = ?').run(ruleId, projectId);
    this.changed(projectId, ['permissionRules']);
    return { changes: [{ field: 'permissionRules', before, after: null }] };
  }

  setProductionTargets(projectId: number, targets: ProductionTarget[]): { productionTargets: ProductionTarget[]; changes: FieldChange[] } {
    this.project(projectId);
    if (!Array.isArray(targets) || targets.length > 50) throw new InvalidInputError('Send at most 50 production targets.');
    const clean: ProductionTarget[] = [];
    for (const t of targets) {
      if (t.kind !== 'salesforce-org' && t.kind !== 'other') throw new InvalidInputError('A production target kind must be "salesforce-org" or "other".');
      const value = String(t.value ?? '').trim();
      if (!TARGET_VALUE.test(value)) throw new InvalidInputError(`The production target "${value}" may hold only letters, digits, and . _ @ : / -.`);
      const note = typeof t.note === 'string' && t.note.trim() ? t.note.trim().slice(0, 500) : null;
      if (!clean.some((c) => c.kind === t.kind && c.value === value)) clean.push({ kind: t.kind, value, note });
    }
    const before = parseTargets(this.row(projectId).production_targets_json);
    this.deps.db
      .prepare('UPDATE projects SET production_targets_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(clean), new Date().toISOString(), projectId);
    this.changed(projectId, ['productionTargets']);
    return { productionTargets: clean, changes: JSON.stringify(before) === JSON.stringify(clean) ? [] : [{ field: 'productionTargets', before, after: clean }] };
  }

  setAccount(projectId: number, account: Account): { account: Account; changes: FieldChange[] } {
    const before = this.project(projectId).account;
    if (!['personal', 'work', 'none'].includes(account)) throw new InvalidInputError('The account must be "personal", "work", or "none".');
    this.deps.store.patch(projectId, { account });
    this.changed(projectId, ['account']);
    return { account, changes: before === account ? [] : [{ field: 'account', before, after: account }] };
  }

  /**
   * Turns phone push on or off for this project's alerts (Phase 7, milestone
   * M25, GitHub issue #1). Push for the alert still needs the global switch
   * on too. It changes no project file.
   */
  setPhoneAlerts(projectId: number, enabled: boolean): { phoneAlertsEnabled: boolean; changes: FieldChange[] } {
    const before = this.project(projectId).phoneAlertsEnabled;
    this.deps.store.setPhoneAlerts(projectId, enabled);
    this.changed(projectId, ['phoneAlertsEnabled']);
    return { phoneAlertsEnabled: enabled, changes: before === enabled ? [] : [{ field: 'phoneAlertsEnabled', before, after: enabled }] };
  }

  /** Sets the project's provider, or null for the default (spec section 6.14). Only Vertex is built now. */
  setProvider(
    projectId: number,
    provider: { kind: 'vertex'; projectId?: string | null; region?: string | null; model?: string | null } | null,
  ): { provider: ProviderSetting; changes: FieldChange[] } {
    this.project(projectId);
    const before = parseProvider(this.row(projectId).provider_json);
    let raw: string | null = null;
    if (provider !== null) {
      if (provider.kind !== 'vertex') throw new InvalidInputError('Only the Vertex provider is built now (spec section 6.14, item 4).');
      const env: Record<string, string> = { CLAUDE_CODE_USE_VERTEX: '1' };
      if (provider.projectId) {
        if (!GCP_PROJECT.test(provider.projectId)) throw new InvalidInputError('The Vertex project ID is not valid.');
        env.ANTHROPIC_VERTEX_PROJECT_ID = provider.projectId;
      }
      if (provider.region) {
        if (!REGION.test(provider.region)) throw new InvalidInputError('The Vertex region is not valid.');
        env.CLOUD_ML_REGION = provider.region;
      }
      if (provider.model && !MODEL.test(provider.model)) throw new InvalidInputError('The model name has a character that is not allowed.');
      raw = JSON.stringify({ kind: 'vertex', env, ...(provider.model ? { model: provider.model } : {}) });
    }
    this.deps.db.prepare('UPDATE projects SET provider_json = ?, updated_at = ? WHERE id = ?').run(raw, new Date().toISOString(), projectId);
    const after = parseProvider(raw);
    this.changed(projectId, ['provider']);
    return { provider: after, changes: JSON.stringify(before) === JSON.stringify(after) ? [] : [{ field: 'provider', before, after }] };
  }

  /**
   * Sets the project's lead model, or null to use the default (milestone M23).
   * A task's own model pin still wins over this when both are set
   * (`sessions/manager.ts`: `row.model ?? task?.modelPin ?? project.modelPin ?? ...`).
   */
  setLeadModel(projectId: number, model: string | null): { leadModel: string | null; changes: FieldChange[] } {
    this.project(projectId);
    const before = this.row(projectId).model_pin;
    const trimmed = typeof model === 'string' ? model.trim() : null;
    if (trimmed && !MODEL.test(trimmed)) throw new InvalidInputError('The lead model has a character that is not allowed.');
    const after = trimmed || null;
    this.deps.db.prepare('UPDATE projects SET model_pin = ?, updated_at = ? WHERE id = ?').run(after, new Date().toISOString(), projectId);
    this.changed(projectId, ['leadModel']);
    return { leadModel: after, changes: before === after ? [] : [{ field: 'leadModel', before, after }] };
  }

  private changed(projectId: number, fields: string[]): void {
    this.deps.bus.publish('project.settings_changed', { projectId, files: [], fields });
    this.deps.bus.publish('project.updated', { projectId });
  }
}

function safeList(raw: string | null): string[] {
  try {
    return stringList(JSON.parse(raw ?? '[]'));
  } catch {
    return [];
  }
}

export function parseTargets(raw: string | null): ProductionTarget[] {
  try {
    const v: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(v)) return [];
    return v.flatMap((t): ProductionTarget[] => {
      if (typeof t === 'string') return [{ kind: 'other', value: t, note: null }];
      if (isObject(t) && typeof t.value === 'string') {
        return [{ kind: t.kind === 'salesforce-org' ? 'salesforce-org' : 'other', value: t.value, note: typeof t.note === 'string' ? t.note : null }];
      }
      return [];
    });
  } catch {
    return [];
  }
}

function parseProvider(raw: string | null): ProviderSetting {
  if (!raw) return { kind: 'default', env: {}, model: null };
  try {
    const p = JSON.parse(raw) as { env?: Record<string, unknown>; model?: unknown };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.env ?? {})) if (typeof v === 'string') env[k] = v;
    return { kind: 'vertex', env, model: typeof p.model === 'string' ? p.model : null };
  } catch {
    return { kind: 'default', env: {}, model: null };
  }
}
