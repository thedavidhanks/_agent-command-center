// The catalog service: scans the Claude config folder, records review states,
// and owns the permission bundles (spec section 5, items 7 and 8, and section
// 6.12, items 1 to 3).
import '../../shared/catalog.js';
import type { CatalogFilter, CatalogItem, CatalogScanResult, ReviewState } from '../../shared/catalog.js';
import type { EventBus } from '../../shared/events.js';
import type { Db } from '../db/index.js';
import { NotFoundError } from '../git/errors.js';
import { BundleStore } from './bundles.js';
import { scanClaudeConfig } from './scanner.js';
import { CatalogStore } from './store.js';

/** Plugin names that the first scan approves (spec section 6.12, item 2). */
export const SEEDED_PLUGIN_NAMES: ReadonlySet<string> = new Set(['github-workflow', 'impeccable']);
export const SEED_NOTE = 'Approved by the first-scan seed (spec section 6.12, item 2).';

export interface CatalogServiceOptions {
  db: Db;
  bus: EventBus;
  /** The Claude config folder, such as /home/vscode/.claude. */
  claudeConfigDir: string;
  /** The user-level config file with `mcpServers`. Null skips user MCP servers. */
  userConfigFile?: string | null;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class CatalogService {
  readonly store: CatalogStore;
  readonly bundles: BundleStore;
  private last: CatalogScanResult | null = null;

  constructor(private readonly opts: CatalogServiceOptions) {
    this.store = new CatalogStore(opts.db);
    this.bundles = new BundleStore(opts.db, {
      onChange: (bundleId, change) => opts.bus.publish('bundle.changed', { bundleId, change }),
    });
  }

  /** Scans the config folder now and records what it found. */
  scan(): CatalogScanResult {
    const scannedAt = new Date().toISOString();
    const out = scanClaudeConfig({ claudeConfigDir: this.opts.claudeConfigDir, userConfigFile: this.opts.userConfigFile ?? null });
    const applied = this.store.applyScan(out.items, scannedAt, { markMissing: out.configDirFound });

    // Only a first insert gets the seed, so a later rejection by Dave sticks.
    const seededApproved: string[] = [];
    const inserted = new Set(applied.insertedKeys);
    for (const item of out.items) {
      if (item.kind !== 'plugin' || !inserted.has(item.key)) continue;
      if (!SEEDED_PLUGIN_NAMES.has(item.key.slice(0, item.key.lastIndexOf('@')))) continue;
      const row = this.store.getByKey(item.key);
      if (!row) continue;
      this.store.setReview(row.id, 'approved', SEED_NOTE, scannedAt);
      seededApproved.push(item.key);
    }

    const result: CatalogScanResult = {
      scannedAt,
      added: applied.added,
      updated: applied.updated,
      missing: applied.missing,
      seededApproved,
      warnings: out.warnings,
    };
    this.last = result;
    this.opts.log?.('Catalog scan finished.', {
      added: result.added,
      updated: result.updated,
      missing: result.missing,
      warnings: result.warnings.length,
    });
    this.opts.bus.publish('catalog.scanned', result);
    return result;
  }

  /** Scans once when the table is empty and no scan has run in this process. */
  ensureScanned(): CatalogScanResult | null {
    if (this.last === null && this.store.count() === 0) return this.scan();
    return this.last;
  }

  lastScan(): CatalogScanResult | null {
    return this.last;
  }

  list(filter: CatalogFilter = {}): CatalogItem[] {
    return this.store.list(filter);
  }

  /** Returns one item or throws NotFoundError. */
  get(id: number): CatalogItem {
    const item = this.store.get(id);
    if (!item) throw new NotFoundError(`The catalog item with id ${id} doesn't exist.`);
    return item;
  }

  getByKeys(keys: string[]): Map<string, CatalogItem> {
    return this.store.getByKeys(keys);
  }

  /** Sets Dave's review. A note of undefined keeps the current note. */
  setReview(id: number, state: ReviewState, note?: string | null): CatalogItem {
    const cleaned = note === undefined || note === null ? note : note.trim() || null;
    const item = this.store.setReview(id, state, cleaned);
    if (!item) throw new NotFoundError(`The catalog item with id ${id} doesn't exist.`);
    this.opts.bus.publish('catalog.reviewed', { itemId: item.id, key: item.key, reviewState: item.reviewState });
    return item;
  }
}
