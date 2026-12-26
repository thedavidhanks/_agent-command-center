// Pure logic for the Phase 3 pages: the catalog filter, the creation form's
// account rules, button labels that name the change, and plain-English
// sentences for database-only changes (spec sections 6.11 and 6.12). Vitest
// checks these functions without a browser.
import type { AccountKind, AccountView } from '../../shared/account-model.js';
import type { CatalogItem, CatalogKind, ReviewState } from '../../shared/catalog.js';
import type { CreationForm, CreationPreview, FieldChange, PlannedCommand, SettingsFileChange } from '../../shared/creation.js';
import type { AccAddon } from '../../shared/runtime.js';

// ---- Text helpers ------------------------------------------------------------

/** "a", "a and b", or "a, b, and c". */
export function joinAnd(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** One permission rule per line. Blank lines and outer spaces are dropped. */
export function parseRules(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export function rulesText(rules: string[]): string {
  return rules.join('\n');
}

/** Quotes one word for display the way a POSIX shell would read it. */
export function shellWord(word: string): string {
  if (word !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A planned command as one line. A NAS command is already one shell string. */
export function commandLine(c: PlannedCommand): string {
  if (c.where === 'nas-ssh') return c.argv[0] ?? '';
  return c.argv.map(shellWord).join(' ');
}

// ---- Catalog -----------------------------------------------------------------

export type StateFilter = ReviewState | 'all';
export type KindFilter = CatalogKind | 'all';

export interface CatalogFilterState {
  state: StateFilter;
  kind: KindFilter;
  q: string;
}

/** A plugin with its matching children, or a loose group (plugin null) of user MCP servers and flat results. */
export interface CatalogGroup {
  plugin: CatalogItem | null;
  /** False when the plugin itself does not match and only shows as the parent of matching children. */
  pluginMatches: boolean;
  children: CatalogItem[];
}

export const KIND_LABEL: Record<CatalogKind, string> = { plugin: 'Plugin', skill: 'Skill', agent: 'Agent', mcp_server: 'MCP server' };
export const STATE_LABEL: Record<ReviewState, string> = { unreviewed: 'Unreviewed', approved: 'Approved', rejected: 'Rejected' };

function matches(item: CatalogItem, f: CatalogFilterState, checkKind: boolean): boolean {
  if (f.state !== 'all' && item.reviewState !== f.state) return false;
  if (checkKind && f.kind !== 'all' && item.kind !== f.kind) return false;
  const q = f.q.trim().toLowerCase();
  if (!q) return true;
  return [item.name, item.key, item.description ?? '', item.marketplace ?? ''].some((s) => s.toLowerCase().includes(q));
}

/**
 * Groups and filters catalog items for the catalog page.
 * 1. With every kind shown, each plugin heads a group of its matching skills, agents, and MCP servers.
 *    A plugin shows when it matches or when any child matches.
 *    User-level MCP servers and children without a known plugin form a last group without a plugin.
 * 2. With one kind chosen, the result is one flat group of that kind.
 */
export function groupCatalog(items: CatalogItem[], f: CatalogFilterState): CatalogGroup[] {
  if (f.kind !== 'all') {
    const flat = items.filter((i) => matches(i, f, true));
    return flat.length ? [{ plugin: null, pluginMatches: false, children: flat }] : [];
  }
  const plugins = items.filter((i) => i.kind === 'plugin');
  const known = new Set(plugins.map((p) => p.key));
  const groups: CatalogGroup[] = [];
  for (const p of plugins) {
    const children = items.filter((i) => i.kind !== 'plugin' && i.pluginKey === p.key && matches(i, f, false));
    const pluginMatches = matches(p, f, false);
    if (pluginMatches || children.length) groups.push({ plugin: p, pluginMatches, children });
  }
  const loose = items.filter((i) => i.kind !== 'plugin' && (i.pluginKey === null || !known.has(i.pluginKey)) && matches(i, f, false));
  if (loose.length) groups.push({ plugin: null, pluginMatches: false, children: loose });
  return groups;
}

export function countByState(items: CatalogItem[]): Record<ReviewState, number> {
  const out: Record<ReviewState, number> = { unreviewed: 0, approved: 0, rejected: 0 };
  for (const i of items) out[i.reviewState] += 1;
  return out;
}

/** The items that the creation form offers: approved plugins and approved user-level MCP servers (spec 6.12, item 2). */
export function creationChoices(items: CatalogItem[]): { plugins: CatalogItem[]; mcpServers: CatalogItem[] } {
  const ok = items.filter((i) => i.present && i.reviewState === 'approved');
  return {
    plugins: ok.filter((i) => i.kind === 'plugin'),
    mcpServers: ok.filter((i) => i.kind === 'mcp_server' && i.pluginKey === null),
  };
}

// ---- The creation form's account rules (Phase 8 spec section 5.4) ----

/** The account that a new form starts with: the only version-control account, or none so that Dave picks one. */
export function initialVcAccount(accounts: AccountView[]): string | null {
  const vc = accounts.filter((a) => a.kind !== 'asana');
  return vc.length === 1 ? vc[0]!.id : null;
}

/** The Bitbucket login add-on mounts the project's own Bitbucket account, so it needs one. */
export function addonAllowed(accountKind: AccountKind | null, addon: AccAddon): boolean {
  return addon !== 'bitbucket' || accountKind === 'bitbucket';
}

/**
 * Applies the account rules after the version-control account changes. The
 * account's kind decides the remote (Phase 8 spec section 2, item 15). It
 * returns one sentence for an add-on that it had to drop.
 */
export function fitToAccount(form: CreationForm, accounts: AccountView[]): { form: CreationForm; notes: string[] } {
  const notes: string[] = [];
  const next: CreationForm = { ...form, addons: [...(form.addons ?? [])] };
  const kind = accounts.find((a) => a.id === form.vcAccountId)?.kind ?? null;
  const kept = next.addons!.filter((a) => addonAllowed(kind, a));
  if (kept.length !== next.addons!.length) {
    notes.push('The Bitbucket login add-on was removed, because it needs a Bitbucket account.');
    next.addons = kept;
  }
  return { form: next, notes };
}

/** The sentence under the New project picker. It says where the picked account puts the remote. */
export function creationTarget(account: AccountView | null): string {
  if (!account) return 'ACC creates the remote with this account and commits as it. The account\u2019s kind decides where: GitHub, Bitbucket, or the NAS.';
  const s = account.settings as { workspace?: string; host?: string; basePath?: string } | null;
  if (account.kind === 'github') return `ACC creates a private GitHub repo under ${account.identifier} and commits as this account.`;
  if (account.kind === 'bitbucket') return `ACC creates a private Bitbucket repo in the workspace ${s?.workspace ?? account.identifier} and commits as this account.`;
  return `ACC creates a bare repo on the NAS ${s?.host ?? account.identifier}${s?.basePath ? ` in ${s.basePath}` : ''} and commits as this account.`;
}

/** The create button's label. It names the folder, the remote, and the single push (DESIGN.md, "name the change"). */
export function createLabel(p: CreationPreview): string {
  const files = `write ${p.files.length} ${p.files.length === 1 ? 'file' : 'files'}`;
  const remote =
    p.remote.kind === 'github'
      ? `create the private GitHub repo ${p.remote.githubRepo}`
      : p.remote.kind === 'bitbucket'
        ? `create the private Bitbucket repo ${p.remote.bitbucketRepo}`
        : `create the NAS repo ${p.remote.nasPath}`;
  return `Create ${p.folder}: ${files}, commit, ${remote}, and push once`;
}

/** The repo name that Dave must type before ACC creates a hosted repo, or null for a NAS remote. */
export function repoToConfirm(p: CreationPreview): string | null {
  if (p.remote.kind === 'github') return p.remote.githubRepo ?? null;
  if (p.remote.kind === 'bitbucket') return p.remote.bitbucketRepo ?? null;
  return null;
}

/** True when the typed text names the preview's GitHub or Bitbucket repo exactly. A NAS remote needs no confirmation. */
export function githubConfirmed(p: CreationPreview, typed: string): boolean {
  const repo = repoToConfirm(p);
  if (repo === null) return true;
  return typed.trim() === repo;
}

// ---- Project settings: the file change draft (spec section 6.12, item 5) ----

export type ListField = Exclude<keyof SettingsFileChange, 'claudeMd'>;

/** Adds the value to the list field, or removes it when it is there already. Empty lists are dropped. */
export function toggleInChange(change: SettingsFileChange, field: ListField, value: string | number): SettingsFileChange {
  const list = [...((change[field] as (string | number)[] | undefined) ?? [])];
  const at = list.indexOf(value);
  if (at >= 0) list.splice(at, 1);
  else list.push(value);
  const next = { ...change } as Record<string, unknown>;
  if (list.length) next[field] = list;
  else delete next[field];
  return next as SettingsFileChange;
}

export function inChange(change: SettingsFileChange, field: ListField, value: string | number): boolean {
  return ((change[field] as (string | number)[] | undefined) ?? []).includes(value);
}

/** Sets or clears the CLAUDE.md text. The draft drops it when it equals the file. */
export function withClaudeMd(change: SettingsFileChange, text: string, current: string | null): SettingsFileChange {
  const next = { ...change };
  if (text === (current ?? '')) delete next.claudeMd;
  else next.claudeMd = text;
  return next;
}

export function isEmptyChange(change: SettingsFileChange): boolean {
  return Object.values(change).every((v) => v === undefined || (Array.isArray(v) && v.length === 0));
}

/** The apply button's label, such as "Apply: write .claude/settings.json and CLAUDE.md". */
export function applyLabel(paths: string[]): string {
  if (paths.length === 0) return 'Apply: nothing to write';
  return `Apply: write ${joinAnd(paths)}`;
}

// ---- Database-only changes -----------------------------------------------------

function quote(text: unknown): string {
  const s = String(text ?? '');
  return `"${s.length > 80 ? `${s.slice(0, 77)}...` : s}"`;
}

function providerText(p: unknown): string {
  if (!p || typeof p !== 'object') return "the project's own setup";
  const o = p as { kind?: string; env?: Record<string, string>; projectId?: string | null; region?: string | null; model?: string | null };
  if (o.kind === 'own') return "the project's own setup";
  if (o.kind !== 'vertex') return 'the default provider';
  const project = o.projectId ?? o.env?.ANTHROPIC_VERTEX_PROJECT_ID ?? null;
  const region = o.region ?? o.env?.CLOUD_ML_REGION ?? null;
  const parts = ['Vertex'];
  if (project) parts.push(`project ${project}`);
  if (region) parts.push(`in ${region}`);
  if (o.model) parts.push(`with ${o.model}`);
  return parts.join(' ');
}

function targetsText(v: unknown): string {
  if (!Array.isArray(v) || v.length === 0) return 'no targets';
  return joinAnd(v.map((t: { kind?: string; value?: string }) => `${t.kind === 'salesforce-org' ? 'the Salesforce org' : 'the target'} ${t.value ?? ''}`.trim()));
}

/** One full sentence for one database-only change, so Dave sees what the save changed. */
export function describeFieldChange(c: FieldChange): string {
  const before = c.before as Record<string, unknown> | null;
  const after = c.after as Record<string, unknown> | null;
  switch (c.field) {
    case 'provider':
      return `The provider changed from ${providerText(c.before)} to ${providerText(c.after)}.`;
    case 'productionTargets':
      return `The production targets changed from ${targetsText(c.before)} to ${targetsText(c.after)}.`;
    case 'leadModel':
      return `The lead model changed from ${c.before ? String(c.before) : 'the default'} to ${c.after ? String(c.after) : 'the default'}.`;
    case 'rules':
      if (!before && after) return `ACC added the project rule ${quote(after.text)}.`;
      if (before && !after) return `ACC removed the project rule ${quote(before.text)}.`;
      if (before && after && before.enabled !== after.enabled) {
        return `ACC turned ${after.enabled ? 'on' : 'off'} the project rule ${quote(after.text)}.`;
      }
      return `ACC changed the project rule to ${quote(after?.text)}.`;
    case 'permissionRules':
      if (!before && after) return `ACC added the ${String(after.behavior)} rule ${quote(after.rule)}.`;
      if (before && !after) return `ACC removed the ${String(before.behavior)} rule ${quote(before.rule)}.`;
      return `ACC changed the permission rule ${quote(after?.rule)}.`;
    default:
      return `The field ${c.field} changed.`;
  }
}

export function describeFieldChanges(changes: FieldChange[]): string[] {
  if (changes.length === 0) return ['Nothing changed, because the saved value was already the same.'];
  return changes.map(describeFieldChange);
}
