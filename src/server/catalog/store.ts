// Reads and writes the catalog_items table (spec section 5, item 7, and
// section 6.12, items 1 and 2).
//
// A scan upserts rows by key. A row keeps its review state across scans. A row
// that a scan no longer finds stays in the table with present = 0, so Dave's
// review survives a plugin that leaves and comes back.
import type { CatalogDetails, CatalogFilter, CatalogItem, CatalogKind, ReviewState } from '../../shared/catalog.js';
import type { Db } from '../db/index.js';
import type { ScannedItem } from './scanner.js';

interface CatalogRow {
  id: number;
  kind: CatalogKind;
  key: string;
  name: string;
  plugin_key: string | null;
  marketplace: string | null;
  description: string | null;
  version: string | null;
  source_path: string | null;
  details_json: string;
  review_state: ReviewState;
  review_note: string | null;
  reviewed_at: string | null;
  present: number;
  first_seen_at: string;
  last_seen_at: string;
  updated_at: string;
}

function parseDetails(json: string): CatalogDetails {
  try {
    const v = JSON.parse(json) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as CatalogDetails) : {};
  } catch {
    return {};
  }
}

function toItem(row: CatalogRow): CatalogItem {
  return {
    id: row.id,
    kind: row.kind,
    key: row.key,
    name: row.name,
    pluginKey: row.plugin_key,
    marketplace: row.marketplace,
    description: row.description,
    version: row.version,
    sourcePath: row.source_path,
    details: parseDetails(row.details_json),
    reviewState: row.review_state,
    reviewNote: row.review_note,
    reviewedAt: row.reviewed_at,
    present: row.present === 1,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

export interface ApplyScanResult {
  /** Rows that the scan inserted. */
  added: number;
  /** Existing rows whose fields changed or that came back after being missing. */
  updated: number;
  /** Rows that this scan marked as missing. */
  missing: number;
  /** Keys of the inserted rows, in scan order. */
  insertedKeys: string[];
}

export interface ApplyScanOptions {
  /** False keeps rows that the scan did not find as present. Use it when the config folder is missing. */
  markMissing?: boolean;
}

/** Keys of items that ACC owns. Scans leave them alone. */
export const ACC_KEY_PREFIX = 'acc/';

const KIND_ORDER = `CASE kind WHEN 'plugin' THEN 0 WHEN 'skill' THEN 1 WHEN 'agent' THEN 2 ELSE 3 END`;

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export class CatalogStore {
  constructor(private readonly db: Db) {}

  list(filter: CatalogFilter = {}): CatalogItem[] {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (!filter.includeMissing) where.push('present = 1');
    if (filter.kind) {
      where.push('kind = @kind');
      params.kind = filter.kind;
    }
    if (filter.state) {
      where.push('review_state = @state');
      params.state = filter.state;
    }
    if (filter.plugin) {
      where.push('plugin_key = @plugin');
      params.plugin = filter.plugin;
    }
    const q = filter.q?.trim();
    if (q) {
      where.push(
        "(name LIKE @q ESCAPE '\\' OR key LIKE @q ESCAPE '\\' OR COALESCE(description, '') LIKE @q ESCAPE '\\')",
      );
      params.q = likePattern(q);
    }
    const sql = `SELECT * FROM catalog_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${KIND_ORDER}, COALESCE(plugin_key, '') COLLATE NOCASE, name COLLATE NOCASE, key`;
    return (this.db.prepare(sql).all(params) as CatalogRow[]).map(toItem);
  }

  get(id: number): CatalogItem | null {
    const row = this.db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id) as CatalogRow | undefined;
    return row ? toItem(row) : null;
  }

  getByKey(key: string): CatalogItem | null {
    const row = this.db.prepare('SELECT * FROM catalog_items WHERE key = ?').get(key) as CatalogRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Returns the items that exist, keyed by their key. Unknown keys are left out. */
  getByKeys(keys: string[]): Map<string, CatalogItem> {
    const out = new Map<string, CatalogItem>();
    const unique = [...new Set(keys)];
    // SQLite limits the number of bound parameters, so the keys go in chunks.
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT * FROM catalog_items WHERE key IN (${chunk.map(() => '?').join(', ')})`)
        .all(...chunk) as CatalogRow[];
      for (const row of rows) out.set(row.key, toItem(row));
    }
    return out;
  }

  /**
   * Sets the review state. A note of undefined keeps the current note. Going
   * back to "unreviewed" clears the review time. Returns null for an unknown id.
   */
  setReview(id: number, state: ReviewState, note?: string | null, now: string = new Date().toISOString()): CatalogItem | null {
    const info = this.db
      .prepare(
        `UPDATE catalog_items SET review_state = @state,
           review_note = CASE WHEN @keepNote THEN review_note ELSE @note END,
           reviewed_at = @reviewedAt, updated_at = @now
         WHERE id = @id`,
      )
      .run({
        id,
        state,
        keepNote: note === undefined ? 1 : 0,
        note: note === undefined ? null : note,
        reviewedAt: state === 'unreviewed' ? null : now,
        now,
      });
    return info.changes ? this.get(id) : null;
  }

  /**
   * Adds or replaces an item that ACC owns, such as an agent that Dave adopted
   * from a trial (spec section 6.20, item 19). Its key starts with "acc/", so
   * a scan never marks it missing. Dave applied it, so it is approved.
   */
  putAccItem(item: { kind: CatalogKind; key: string; name: string; description: string; details: CatalogDetails }, now: string = new Date().toISOString()): CatalogItem {
    if (!item.key.startsWith(ACC_KEY_PREFIX)) throw new Error(`An ACC catalog key must start with ${ACC_KEY_PREFIX}.`);
    this.db
      .prepare(
        `INSERT INTO catalog_items (kind, key, name, plugin_key, marketplace, description, version, source_path, details_json, review_state,
           review_note, reviewed_at, present, first_seen_at, last_seen_at, updated_at)
         VALUES (@kind, @key, @name, NULL, NULL, @description, NULL, NULL, @details, 'approved', 'Adopted after an agent trial.', @now, 1, @now, @now, @now)
         ON CONFLICT (key) DO UPDATE SET name = excluded.name, description = excluded.description, details_json = excluded.details_json,
           review_state = 'approved', reviewed_at = excluded.reviewed_at, present = 1, last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
      )
      .run({ kind: item.kind, key: item.key, name: item.name, description: item.description, details: JSON.stringify(item.details), now });
    return this.getByKey(item.key)!;
  }

  /** Upserts the scanned items by key in one transaction. */
  applyScan(items: ScannedItem[], now: string = new Date().toISOString(), opts: ApplyScanOptions = {}): ApplyScanResult {
    const markMissing = opts.markMissing ?? true;
    const result: ApplyScanResult = { added: 0, updated: 0, missing: 0, insertedKeys: [] };
    const run = this.db.transaction(() => {
      const existing = new Map<string, CatalogRow>();
      for (const row of this.db.prepare('SELECT * FROM catalog_items').all() as CatalogRow[]) existing.set(row.key, row);
      const insert = this.db.prepare(
        `INSERT INTO catalog_items (kind, key, name, plugin_key, marketplace, description, version, source_path,
           details_json, present, first_seen_at, last_seen_at, updated_at)
         VALUES (@kind, @key, @name, @pluginKey, @marketplace, @description, @version, @sourcePath,
           @details, 1, @now, @now, @now)`,
      );
      const update = this.db.prepare(
        `UPDATE catalog_items SET kind = @kind, name = @name, plugin_key = @pluginKey, marketplace = @marketplace,
           description = @description, version = @version, source_path = @sourcePath, details_json = @details,
           present = 1, last_seen_at = @now, updated_at = CASE WHEN @changed THEN @now ELSE updated_at END
         WHERE id = @id`,
      );
      const seen = new Set<string>();
      for (const item of items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        const values = {
          kind: item.kind,
          key: item.key,
          name: item.name,
          pluginKey: item.pluginKey,
          marketplace: item.marketplace,
          description: item.description,
          version: item.version,
          sourcePath: item.sourcePath,
          details: JSON.stringify(item.details ?? {}),
          now,
        };
        const row = existing.get(item.key);
        if (!row) {
          insert.run(values);
          result.added++;
          result.insertedKeys.push(item.key);
          continue;
        }
        const changed =
          row.present !== 1 ||
          row.kind !== values.kind ||
          row.name !== values.name ||
          row.plugin_key !== values.pluginKey ||
          row.marketplace !== values.marketplace ||
          row.description !== values.description ||
          row.version !== values.version ||
          row.source_path !== values.sourcePath ||
          row.details_json !== values.details;
        if (changed) result.updated++;
        update.run({ ...values, id: row.id, changed: changed ? 1 : 0 });
      }
      if (markMissing) {
        const gone = this.db.prepare('UPDATE catalog_items SET present = 0, updated_at = @now WHERE id = @id');
        for (const row of existing.values()) {
          // Items that ACC wrote itself, such as an adopted agent, are not on disk (spec section 6.20, item 19).
          if (seen.has(row.key) || row.present !== 1 || row.key.startsWith(ACC_KEY_PREFIX)) continue;
          gone.run({ id: row.id, now });
          result.missing++;
        }
      }
    });
    run();
    return result;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM catalog_items').get() as { n: number }).n;
  }
}
