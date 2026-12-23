// Reads and writes the projects table and keeps the FTS5 index in sync
// (spec sections 6.2, 6.3, and 6.18).
import type { Account, Project, ProjectKind, RuntimeChoice, SearchResult } from '../shared/types.js';
import type { Db } from './db/index.js';
import type { DiscoveredProject } from './discovery.js';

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
  account: Account;
  runtime: RuntimeChoice | null;
  container_choice_pending: number;
  description: string | null;
  keywords_json: string;
  description_locked: number;
  indexed_at: string | null;
  index_error: string | null;
  missing: number;
}

function parseKeywords(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function toProject(row: ProjectRow): Project {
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
    account: row.account,
    runtime: row.runtime,
    containerChoicePending: row.container_choice_pending === 1,
    description: row.description,
    keywords: parseKeywords(row.keywords_json),
    descriptionLocked: row.description_locked === 1,
    indexedAt: row.indexed_at,
    indexError: row.index_error,
  };
}

/** Turns a workspace-relative path into a slug for container names. */
export function slugify(relPath: string): string {
  const slug = relPath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/** The owner part of a GitHub or Bitbucket remote URL, or null. */
export function remoteOwner(remote: string | null): string | null {
  if (!remote) return null;
  const m = /(?:github\.com|bitbucket\.org)[:/]([^/]+)\//i.exec(remote);
  return m ? m[1]!.toLowerCase() : null;
}

export function inferAccount(remote: string | null, ownerMap: Record<string, 'personal' | 'work'>): Account {
  const owner = remoteOwner(remote);
  if (!owner) return 'none';
  for (const [key, account] of Object.entries(ownerMap)) {
    if (key.toLowerCase() === owner) return account;
  }
  return 'none';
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

export interface SyncResult {
  added: number;
  removed: number;
  idsByRelPath: Map<string, number>;
}

export interface ProjectPatch {
  description?: string;
  keywords?: string[];
  descriptionLocked?: boolean;
  account?: Account;
}

export class ProjectsStore {
  constructor(private readonly db: Db) {}

  list(opts: { includeMissing?: boolean } = {}): Project[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects ${opts.includeMissing ? '' : 'WHERE missing = 0'} ORDER BY rel_path COLLATE NOCASE`)
      .all() as ProjectRow[];
    return rows.map(toProject);
  }

  get(id: number): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  getByRelPath(relPath: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE rel_path = ?').get(relPath) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  private uniqueSlug(relPath: string): string {
    const base = slugify(relPath);
    const taken = this.db.prepare('SELECT 1 FROM projects WHERE slug = ?');
    let slug = base;
    for (let n = 2; taken.get(slug); n++) slug = `${base}-${n}`;
    return slug;
  }

  /** Writes discovery results. Projects that vanished are marked missing, not deleted. */
  syncDiscovered(
    discovered: DiscoveredProject[],
    ownerMap: Record<string, 'personal' | 'work'>,
    now: string = new Date().toISOString(),
  ): SyncResult {
    const result: SyncResult = { added: 0, removed: 0, idsByRelPath: new Map() };
    const selectByRel = this.db.prepare('SELECT * FROM projects WHERE rel_path = ?');
    const insert = this.db.prepare(`INSERT INTO projects (
        slug, name, rel_path, kind, container_path, host_path, has_devcontainer, has_git, git_remote,
        account, runtime, discovered_at, last_seen_at, created_at, updated_at
      ) VALUES (
        @slug, @name, @relPath, @kind, @containerPath, @hostPath, @hasDevcontainer, @hasGit, @gitRemote,
        @account, @runtime, @now, @now, @now, @now
      )`);
    const update = this.db.prepare(`UPDATE projects SET
        name = @name, kind = @kind, container_path = @containerPath, host_path = @hostPath,
        has_devcontainer = @hasDevcontainer, has_git = @hasGit, git_remote = @gitRemote,
        container_choice_pending = @containerChoicePending, missing = 0, last_seen_at = @now,
        updated_at = CASE WHEN missing = 1 OR kind <> @kind OR has_devcontainer <> @hasDevcontainer
          OR IFNULL(git_remote, '') <> IFNULL(@gitRemote, '') OR IFNULL(host_path, '') <> IFNULL(@hostPath, '')
          THEN @now ELSE updated_at END
      WHERE id = @id`);

    const tx = this.db.transaction(() => {
      for (const d of discovered) {
        const existing = selectByRel.get(d.relPath) as ProjectRow | undefined;
        const base = {
          name: d.name,
          relPath: d.relPath,
          kind: d.kind,
          containerPath: d.containerPath,
          hostPath: d.hostPath,
          hasDevcontainer: d.hasDevcontainer ? 1 : 0,
          hasGit: d.hasGit ? 1 : 0,
          gitRemote: d.gitRemote,
          now,
        };
        if (!existing) {
          const runtime: RuntimeChoice = d.kind !== 'created' && d.hasDevcontainer ? 'devcontainer' : 'acc';
          const info = insert.run({
            ...base,
            // A created project keeps its folder name as its slug, so projects/<slug>/
            // and containers/<slug>/ match (spec sections 6.4 and 6.11).
            slug: this.uniqueSlug(d.kind === 'created' ? d.relPath.slice(d.relPath.lastIndexOf('/') + 1) : d.relPath),
            account: inferAccount(d.gitRemote, ownerMap),
            runtime,
          });
          const id = Number(info.lastInsertRowid);
          result.added++;
          result.idsByRelPath.set(d.relPath, id);
          this.syncFts(id);
        } else {
          // A project that gains its own dev container while it uses an ACC
          // container needs Dave's choice (spec section 6.4). A project that
          // loses its dev container again has nothing left to choose, so the
          // flag clears (milestone M17).
          const gainedDevcontainer = existing.has_devcontainer === 0 && d.hasDevcontainer;
          const pending =
            d.hasDevcontainer &&
            d.kind !== 'created' &&
            (existing.container_choice_pending === 1 || (gainedDevcontainer && existing.runtime === 'acc'));
          update.run({ ...base, id: existing.id, containerChoicePending: pending ? 1 : 0 });
          result.idsByRelPath.set(d.relPath, existing.id);
          if (existing.name !== d.name || existing.missing === 1) this.syncFts(existing.id);
        }
      }

      const setParent = this.db.prepare('UPDATE projects SET parent_id = ? WHERE id = ?');
      for (const d of discovered) {
        const id = result.idsByRelPath.get(d.relPath)!;
        const parentId = d.parentRelPath ? (result.idsByRelPath.get(d.parentRelPath) ?? null) : null;
        setParent.run(parentId, id);
      }

      const seen = new Set(result.idsByRelPath.values());
      const present = this.db.prepare('SELECT id FROM projects WHERE missing = 0').all() as { id: number }[];
      const markMissing = this.db.prepare('UPDATE projects SET missing = 1, updated_at = ? WHERE id = ?');
      for (const { id } of present) {
        if (!seen.has(id)) {
          markMissing.run(now, id);
          this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
          result.removed++;
        }
      }
    });
    tx();
    return result;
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
      .prepare(`UPDATE projects SET description = ?, keywords_json = ?, description_locked = ?, account = ?, updated_at = ?
        WHERE id = ?`)
      .run(
        p.description ?? current.description,
        JSON.stringify(p.keywords ?? current.keywords),
        locked ? 1 : 0,
        p.account ?? current.account,
        now,
        id,
      );
    this.syncFts(id);
    return this.get(id);
  }

  /** Rewrites one project's row in the FTS5 index. */
  syncFts(id: number): void {
    const row = this.db.prepare('SELECT name, rel_path, description, keywords_json, missing FROM projects WHERE id = ?').get(id) as
      | Pick<ProjectRow, 'name' | 'rel_path' | 'description' | 'keywords_json' | 'missing'>
      | undefined;
    this.db.prepare('DELETE FROM project_index WHERE rowid = ?').run(id);
    if (!row || row.missing === 1) return;
    this.db
      .prepare('INSERT INTO project_index (rowid, name, description, keywords) VALUES (?, ?, ?, ?)')
      .run(id, `${row.name} ${row.rel_path}`, row.description ?? '', parseKeywords(row.keywords_json).join(' '));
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
          WHERE project_index MATCH ? AND p.missing = 0
          ORDER BY rank LIMIT ?`)
        .all(query, limit) as (ProjectRow & { rank: number })[];
      if (rows.length > 0 || mode === 'or') {
        return rows.map((r) => ({ project: toProject(r), rank: r.rank }));
      }
    }
    return [];
  }
}
