// Reads and writes the projects table and keeps the FTS5 index in sync
// (spec sections 6.3 and 6.18). Since milestone M19, a row appears only when
// Dave adds a project or ACC creates one. ACC never scans for projects.
import {
  DEFAULT_PROJECT_PHONE_ALERTS,
  VOLUME_REL_PREFIX,
  type Project,
  type ProjectKind,
  type ProjectStorage,
  type RuntimeChoice,
  type SearchResult,
} from '../shared/types.js';
import { accountProblem } from './accounts/remote.js';
import { AccountsStore, type StoredAccount } from './accounts/store.js';
import type { Db } from './db/index.js';
import type { ProjectFacts } from './project-folder.js';

interface ProjectRow {
  id: number;
  slug: string;
  name: string;
  rel_path: string;
  kind: ProjectKind;
  container_path: string;
  host_path: string | null;
  parent_id: number | null;
  has_devcontainer: number;
  has_git: number;
  git_remote: string | null;
  vc_account_id: string | null;
  asana_account_id: string | null;
  runtime: RuntimeChoice | null;
  container_choice_pending: number;
  description: string | null;
  keywords_json: string;
  description_locked: number;
  indexed_at: string | null;
  index_error: string | null;
  missing: number;
  storage: ProjectStorage;
  volume_name: string | null;
  removed_at: string | null;
  phone_alerts_enabled: number;
}

function parseKeywords(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function toProject(row: ProjectRow, problem: string | null): Project {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    relPath: row.rel_path,
    kind: row.kind,
    containerPath: row.container_path,
    hostPath: row.host_path,
    parentId: row.parent_id,
    hasDevcontainer: row.has_devcontainer === 1,
    hasGit: row.has_git === 1,
    gitRemote: row.git_remote,
    vcAccountId: row.vc_account_id,
    accountProblem: problem,
    asanaAccountId: row.asana_account_id,
    runtime: row.runtime,
    containerChoicePending: row.container_choice_pending === 1,
    description: row.description,
    keywords: parseKeywords(row.keywords_json),
    descriptionLocked: row.description_locked === 1,
    indexedAt: row.indexed_at,
    indexError: row.index_error,
    storage: row.storage ?? 'workspace',
    volumeName: row.volume_name ?? null,
    phoneAlertsEnabled: row.phone_alerts_enabled === undefined || row.phone_alerts_enabled === null ? DEFAULT_PROJECT_PHONE_ALERTS : row.phone_alerts_enabled === 1,
  };
}

/** The folder where a volume project's ACC container mounts its volume. */
export function volumeWorkFolder(slug: string): string {
  return `/workspaces/${slug}`;
}

/** Turns a workspace-relative path into a slug for container names. */
export function slugify(relPath: string): string {
  const slug = relPath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/**
 * Builds an FTS5 query from free text. Each word matches as itself, which the
 * porter stemmer widens to its other forms, or as the start of a longer word.
 */
export function buildFtsQuery(q: string, mode: 'and' | 'or'): string | null {
  const tokens = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length === 0) return null;
  return tokens.map((t) => `("${t}" OR "${t}"*)`).join(mode === 'and' ? ' AND ' : ' OR ');
}

export interface ProjectPatch {
  description?: string;
  keywords?: string[];
  descriptionLocked?: boolean;
}

/** The accounts of a project. Null means none (Phase 8 spec section 5.4). */
export interface ProjectAccounts {
  vcAccountId: string | null;
  asanaAccountId: string | null;
}

export class ProjectsStore {
  constructor(private readonly db: Db) {}

  /** Turns rows into projects. It reads the accounts once, and only when a row needs them. */
  private reader(): (row: ProjectRow) => Project {
    let accounts: StoredAccount[] | null = null;
    return (row) => {
      if (!row.vc_account_id || !row.git_remote) return toProject(row, null);
      accounts ??= new AccountsStore(this.db).list();
      return toProject(row, accountProblem({ vcAccountId: row.vc_account_id, gitRemote: row.git_remote }, accounts));
    };
  }

  list(opts: { includeMissing?: boolean } = {}): Project[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects WHERE removed_at IS NULL ${opts.includeMissing ? '' : 'AND missing = 0'} ORDER BY rel_path COLLATE NOCASE`)
      .all() as ProjectRow[];
    return rows.map(this.reader());
  }

  get(id: number): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? this.reader()(row) : null;
  }

  getByRelPath(relPath: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE rel_path = ?').get(relPath) as ProjectRow | undefined;
    return row ? this.reader()(row) : null;
  }

  /** A slug made from the text that no project uses yet. */
  uniqueSlug(relPath: string): string {
    const base = slugify(relPath);
    const taken = this.db.prepare('SELECT 1 FROM projects WHERE slug = ?');
    let slug = base;
    for (let n = 2; taken.get(slug); n++) slug = `${base}-${n}`;
    return slug;
  }

  /** A project's stored `provider_json` column, or null when it has no row yet. Used to preview a re-add that would overwrite it (spec section 6.14, item 1). */
  providerJsonOf(relPath: string): string | null {
    const row = this.db.prepare('SELECT provider_json FROM projects WHERE rel_path = ?').get(relPath) as { provider_json: string | null } | undefined;
    return row?.provider_json ?? null;
  }

  /**
   * Adds a project that Dave added or that ACC created (milestone M19). A row
   * that went missing earlier comes back with fresh facts. Its description,
   * tasks, and settings stay. The nearest added project above the folder
   * becomes its parent, and added projects below it take it as their parent.
   * `providerJson` is the project's stored provider choice (spec section
   * 6.14, item 1). A re-add overwrites whatever provider choice the row had
   * before.
   */
  addProject(facts: ProjectFacts, accounts: ProjectAccounts, opts: { providerJson?: string | null; now?: string } = {}): Project {
    const now = opts.now ?? new Date().toISOString();
    const providerJson = opts.providerJson ?? null;
    const existing = this.db.prepare('SELECT * FROM projects WHERE rel_path = ?').get(facts.relPath) as ProjectRow | undefined;
    if (existing && existing.missing === 0 && existing.removed_at === null) throw new Error(`The project ${facts.relPath} is already added.`);
    let id: number;
    const tx = this.db.transaction(() => {
      if (existing) {
        id = existing.id;
        this.db.prepare('UPDATE projects SET removed_at = NULL WHERE id = ?').run(id);
        this.refreshFacts(id, facts, now);
        this.db.prepare('UPDATE projects SET vc_account_id = ?, asana_account_id = ?, provider_json = ?, updated_at = ? WHERE id = ?').run(accounts.vcAccountId, accounts.asanaAccountId, providerJson, now, id);
      } else {
        const runtime: RuntimeChoice = facts.kind !== 'created' && facts.hasDevcontainer ? 'devcontainer' : 'acc';
        const info = this.db
          .prepare(`INSERT INTO projects (
              slug, name, rel_path, kind, container_path, host_path, has_devcontainer, has_git, git_remote,
              vc_account_id, asana_account_id, runtime, provider_json, discovered_at, last_seen_at, created_at, updated_at
            ) VALUES (
              @slug, @name, @relPath, @kind, @containerPath, @hostPath, @hasDevcontainer, @hasGit, @gitRemote,
              @vcAccountId, @asanaAccountId, @runtime, @providerJson, @now, @now, @now, @now
            )`)
          .run({
            // A created project keeps its folder name as its slug, so projects/<slug>/
            // and containers/<slug>/ match (spec sections 6.4 and 6.11).
            slug: this.uniqueSlug(facts.kind === 'created' ? facts.name : facts.relPath),
            name: facts.name,
            relPath: facts.relPath,
            kind: facts.kind,
            containerPath: facts.containerPath,
            hostPath: facts.hostPath,
            hasDevcontainer: facts.hasDevcontainer ? 1 : 0,
            hasGit: facts.hasGit ? 1 : 0,
            gitRemote: facts.gitRemote,
            ...accounts,
            runtime,
            providerJson,
            now,
          });
        id = Number(info.lastInsertRowid);
      }
      this.linkParents(id, facts.relPath);
      this.syncFts(id);
    });
    tx();
    return this.get(id!)!;
  }

  /**
   * Adds a project that lives in its own Docker volume (milestone M19). Its
   * relPath is ":volume/<volume name>", which no workspace folder can have.
   * Its containerPath is the folder where its ACC container mounts the volume.
   */
  addVolumeProject(
    input: { slug: string; name: string; volumeName: string; facts: Pick<ProjectFacts, 'kind' | 'hasDevcontainer' | 'hasGit' | 'gitRemote'> },
    accounts: ProjectAccounts,
    opts: { providerJson?: string | null; now?: string } = {},
  ): Project {
    const now = opts.now ?? new Date().toISOString();
    const providerJson = opts.providerJson ?? null;
    const relPath = `${VOLUME_REL_PREFIX}${input.volumeName}`;
    if (this.getByRelPath(relPath) || this.db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(input.slug)) {
      throw new Error(`ACC already has a project with the slug "${input.slug}".`);
    }
    const info = this.db
      .prepare(`INSERT INTO projects (
          slug, name, rel_path, kind, container_path, host_path, has_devcontainer, has_git, git_remote,
          vc_account_id, asana_account_id, runtime, provider_json, storage, volume_name, discovered_at, last_seen_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'acc', ?, 'volume', ?, ?, ?, ?, ?)`)
      .run(
        input.slug,
        input.name,
        relPath,
        input.facts.kind,
        volumeWorkFolder(input.slug),
        input.facts.hasDevcontainer ? 1 : 0,
        input.facts.hasGit ? 1 : 0,
        input.facts.gitRemote,
        accounts.vcAccountId,
        accounts.asanaAccountId,
        providerJson,
        input.volumeName,
        now,
        now,
        now,
        now,
      );
    const id = Number(info.lastInsertRowid);
    this.syncFts(id);
    return this.get(id)!;
  }

  /** Deletes a row that ACC added a moment ago, when the clone behind it failed. */
  discardNew(id: number): void {
    this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  /** Whether a slug is free for a new project. */
  slugFree(slug: string): boolean {
    return !this.db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug);
  }

  /** Removes a project from ACC's lists (milestone M19). The row stays, so its tasks and history stay. */
  markRemoved(id: number, now: string = new Date().toISOString()): void {
    const parent = (this.db.prepare('SELECT parent_id FROM projects WHERE id = ?').get(id) as { parent_id: number | null } | undefined)?.parent_id ?? null;
    // Projects inside the removed one move up to its own parent.
    this.db.prepare('UPDATE projects SET parent_id = ? WHERE parent_id = ?').run(parent, id);
    this.db.prepare('UPDATE projects SET removed_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
    this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
  }

  /** The slug that addProject would give a folder. */
  proposeSlug(facts: Pick<ProjectFacts, 'kind' | 'name' | 'relPath'>): string {
    const existing = this.getByRelPath(facts.relPath);
    if (existing) return existing.slug;
    return this.uniqueSlug(facts.kind === 'created' ? facts.name : facts.relPath);
  }

  /** Sets the parent of a project and adopts the added projects inside its folder. */
  private linkParents(id: number, relPath: string): void {
    const rows = this.db.prepare('SELECT id, rel_path, parent_id FROM projects WHERE missing = 0 AND removed_at IS NULL AND id <> ?').all(id) as {
      id: number;
      rel_path: string;
      parent_id: number | null;
    }[];
    const isInside = (child: string, parent: string) => child.startsWith(`${parent}/`);
    const parent = rows.filter((r) => isInside(relPath, r.rel_path)).sort((a, b) => b.rel_path.length - a.rel_path.length)[0];
    this.db.prepare('UPDATE projects SET parent_id = ? WHERE id = ?').run(parent?.id ?? null, id);
    const relOf = new Map(rows.map((r) => [r.id, r.rel_path]));
    const setParent = this.db.prepare('UPDATE projects SET parent_id = ? WHERE id = ?');
    for (const r of rows) {
      if (!isInside(r.rel_path, relPath)) continue;
      const current = r.parent_id === null ? null : (relOf.get(r.parent_id) ?? null);
      // The new project sits between the child and its current parent, or the child had none.
      if (current === null || isInside(relPath, current)) setParent.run(id, r.id);
    }
  }

  /**
   * Writes the facts that the indexer read again from an added project's
   * folder. A project that gains its own dev container while it uses an ACC
   * container needs Dave's choice (spec section 6.4). A project that loses
   * its dev container again has nothing left to choose, so the flag clears
   * (milestone M17).
   */
  refreshFacts(id: number, facts: ProjectFacts, now: string = new Date().toISOString()): void {
    const existing = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!existing) return;
    const gainedDevcontainer = existing.has_devcontainer === 0 && facts.hasDevcontainer;
    const pending =
      facts.hasDevcontainer &&
      facts.kind !== 'created' &&
      existing.storage !== 'volume' &&
      (existing.container_choice_pending === 1 || (gainedDevcontainer && existing.runtime === 'acc'));
    this.db
      .prepare(`UPDATE projects SET
          name = @name, kind = @kind, container_path = @containerPath, host_path = @hostPath,
          has_devcontainer = @hasDevcontainer, has_git = @hasGit, git_remote = @gitRemote,
          container_choice_pending = @pending, missing = 0, last_seen_at = @now,
          updated_at = CASE WHEN missing = 1 OR kind <> @kind OR has_devcontainer <> @hasDevcontainer
            OR IFNULL(git_remote, '') <> IFNULL(@gitRemote, '') OR IFNULL(host_path, '') <> IFNULL(@hostPath, '')
            THEN @now ELSE updated_at END
        WHERE id = @id`)
      .run({
        id,
        name: facts.name,
        kind: facts.kind,
        containerPath: facts.containerPath,
        hostPath: facts.hostPath,
        hasDevcontainer: facts.hasDevcontainer ? 1 : 0,
        hasGit: facts.hasGit ? 1 : 0,
        gitRemote: facts.gitRemote,
        pending: pending ? 1 : 0,
        now,
      });
    if (existing.name !== facts.name || existing.missing === 1) this.syncFts(id);
  }

  /** Marks an added project whose folder is gone. The row stays, so its history stays. */
  markMissing(id: number, now: string = new Date().toISOString()): void {
    this.db.prepare('UPDATE projects SET missing = 1, updated_at = ? WHERE id = ? AND missing = 0').run(now, id);
    this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
  }

  /** Stores the indexer's description and keywords, unless Dave locked them. */
  saveIndexResult(id: number, r: { description: string; keywords: string[]; indexedAt: string }): void {
    this.db
      .prepare(`UPDATE projects SET description = ?, keywords_json = ?, indexed_at = ?, index_error = NULL, updated_at = ?
        WHERE id = ? AND description_locked = 0`)
      .run(r.description, JSON.stringify(r.keywords), r.indexedAt, r.indexedAt, id);
    this.syncFts(id);
  }

  saveIndexError(id: number, error: string): void {
    this.db.prepare('UPDATE projects SET index_error = ? WHERE id = ?').run(error.slice(0, 1000), id);
  }

  /** Applies Dave's edit. An edit to the description or keywords locks them (spec 6.3, item 5). */
  patch(id: number, p: ProjectPatch): Project | null {
    const current = this.get(id);
    if (!current) return null;
    const now = new Date().toISOString();
    const editsText = p.description !== undefined || p.keywords !== undefined;
    const locked = p.descriptionLocked ?? (editsText ? true : current.descriptionLocked);
    this.db
      .prepare(`UPDATE projects SET description = ?, keywords_json = ?, description_locked = ?, updated_at = ?
        WHERE id = ?`)
      .run(
        p.description ?? current.description,
        JSON.stringify(p.keywords ?? current.keywords),
        locked ? 1 : 0,
        now,
        id,
      );
    this.syncFts(id);
    return this.get(id);
  }

  /** Sets the project's accounts. The accounts service checks them first. */
  setAccounts(id: number, accounts: ProjectAccounts): Project | null {
    this.db
      .prepare('UPDATE projects SET vc_account_id = ?, asana_account_id = ?, updated_at = ? WHERE id = ?')
      .run(accounts.vcAccountId, accounts.asanaAccountId, new Date().toISOString(), id);
    return this.get(id);
  }

  /** Sets whether phone push goes out for this project's alerts (Phase 7, milestone M25, GitHub issue #1). It changes no project file. */
  setPhoneAlerts(id: number, enabled: boolean): Project | null {
    const info = this.db.prepare('UPDATE projects SET phone_alerts_enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, new Date().toISOString(), id);
    if (info.changes === 0) return null;
    return this.get(id);
  }

  /** Rewrites one project's row in the FTS5 index. */
  syncFts(id: number): void {
    const row = this.db.prepare('SELECT name, rel_path, description, keywords_json, missing, removed_at, storage FROM projects WHERE id = ?').get(id) as
      | Pick<ProjectRow, 'name' | 'rel_path' | 'description' | 'keywords_json' | 'missing' | 'removed_at' | 'storage'>
      | undefined;
    this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
    if (!row || row.missing === 1 || row.removed_at !== null) return;
    // A volume project's relPath names its volume, which is not a useful search word.
    const where = row.storage === 'volume' ? '' : ` ${row.rel_path}`;
    this.db
      .prepare('INSERT INTO project_index (rowid, name, description, keywords) VALUES (?, ?, ?, ?)')
      .run(id, `${row.name}${where}`, row.description ?? '', parseKeywords(row.keywords_json).join(' '));
  }

  /**
   * Full-text search ranked by bm25. Every word must match first. When no
   * project matches every word, any word may match.
   */
  search(q: string, limit = 50): SearchResult[] {
    for (const mode of ['and', 'or'] as const) {
      const query = buildFtsQuery(q, mode);
      if (!query) return [];
      const rows = this.db
        .prepare(`SELECT p.*, bm25(project_index, 10.0, 2.0, 5.0) AS rank
          FROM project_index JOIN projects p ON p.id = project_index.rowid
          WHERE project_index MATCH ? AND p.missing = 0 AND p.removed_at IS NULL
          ORDER BY rank LIMIT ?`)
        .all(query, limit) as (ProjectRow & { rank: number })[];
      if (rows.length > 0 || mode === 'or') {
        const read = this.reader();
        return rows.map((r) => ({ project: read(r), rank: r.rank }));
      }
    }
    return [];
  }
}
