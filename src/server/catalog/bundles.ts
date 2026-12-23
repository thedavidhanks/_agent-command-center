// Reads and writes the permission_bundles table (spec section 5, item 8,
// section 6.12, item 3, and section 6.20, item 24).
//
// A bundle is a name with lists of allow and deny rules. The store keeps the
// rules normalized. A built-in bundle, such as "trial-safe", can't be deleted
// or renamed, but Dave can still edit its rules and description.
import type { PermissionBundle } from '../../shared/catalog.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import { normalizeRules, RuleValidationError, validateRules } from './rules.js';

interface BundleRow {
  id: number;
  name: string;
  description: string | null;
  allow_json: string;
  deny_json: string;
  built_in: number;
  created_at: string;
  updated_at: string;
}

function parseList(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

function toBundle(row: BundleRow): PermissionBundle {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    allow: parseList(row.allow_json),
    deny: parseList(row.deny_json),
    builtIn: row.built_in === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const MAX_BUNDLE_NAME = 80;
export const MAX_BUNDLE_DESCRIPTION = 2000;
export const MAX_RULES_PER_LIST = 500;
const BUNDLE_NAME = /^[A-Za-z0-9 ._-]+$/;

export interface BundleInput {
  name: string;
  description?: string | null;
  allow: string[];
  deny: string[];
}

export interface BundlePatch {
  name?: string;
  description?: string | null;
  allow?: string[];
  deny?: string[];
}

export type BundleChange = 'created' | 'updated' | 'deleted';

export interface BundleStoreOptions {
  /** Called after each change, such as to publish the bundle.changed event. */
  onChange?: (bundleId: number, change: BundleChange) => void;
}

function cleanName(raw: string): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new InvalidInputError('The bundle name is empty.');
  if (name.length > MAX_BUNDLE_NAME) throw new InvalidInputError(`The bundle name is longer than ${MAX_BUNDLE_NAME} characters.`);
  if (!BUNDLE_NAME.test(name)) {
    throw new InvalidInputError('The bundle name may use only letters, digits, spaces, hyphens, underscores, and periods.');
  }
  return name;
}

function cleanDescription(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const text = raw.trim();
  if (text.length > MAX_BUNDLE_DESCRIPTION) {
    throw new InvalidInputError(`The bundle description is longer than ${MAX_BUNDLE_DESCRIPTION} characters.`);
  }
  return text || null;
}

/** Normalizes and checks both lists. It throws a RuleValidationError that lists every bad rule. */
function cleanRules(allow: string[], deny: string[]): { allow: string[]; deny: string[] } {
  const a = normalizeRules(allow);
  const d = normalizeRules(deny);
  if (a.length > MAX_RULES_PER_LIST || d.length > MAX_RULES_PER_LIST) {
    throw new InvalidInputError(`A bundle may hold at most ${MAX_RULES_PER_LIST} allow rules and ${MAX_RULES_PER_LIST} deny rules.`);
  }
  const { problems } = validateRules(a, d);
  if (problems.length) throw new RuleValidationError(problems);
  return { allow: a, deny: d };
}

export class BundleStore {
  constructor(
    private readonly db: Db,
    private readonly opts: BundleStoreOptions = {},
  ) {}

  list(): PermissionBundle[] {
    const rows = this.db.prepare('SELECT * FROM permission_bundles ORDER BY name COLLATE NOCASE, id').all() as BundleRow[];
    return rows.map(toBundle);
  }

  get(id: number): PermissionBundle | null {
    const row = this.db.prepare('SELECT * FROM permission_bundles WHERE id = ?').get(id) as BundleRow | undefined;
    return row ? toBundle(row) : null;
  }

  /** Finds a bundle by name without regard to case. */
  getByName(name: string): PermissionBundle | null {
    const row = this.db
      .prepare('SELECT * FROM permission_bundles WHERE name = ? COLLATE NOCASE')
      .get(typeof name === 'string' ? name.trim() : '') as BundleRow | undefined;
    return row ? toBundle(row) : null;
  }

  /**
   * Returns the bundles in the given order. A number is an id and a string is
   * a name. It throws NotFoundError for the first one that doesn't exist.
   */
  getMany(idsOrNames: (number | string)[]): PermissionBundle[] {
    const out: PermissionBundle[] = [];
    const seen = new Set<number>();
    for (const ref of idsOrNames) {
      const bundle = typeof ref === 'number' ? this.get(ref) : this.getByName(ref);
      if (!bundle) {
        throw new NotFoundError(
          typeof ref === 'number'
            ? `The permission bundle with id ${ref} doesn't exist.`
            : `The permission bundle "${ref}" doesn't exist.`,
        );
      }
      if (seen.has(bundle.id)) continue;
      seen.add(bundle.id);
      out.push(bundle);
    }
    return out;
  }

  create(input: BundleInput, now: string = new Date().toISOString()): PermissionBundle {
    const name = cleanName(input.name);
    const description = cleanDescription(input.description);
    const rules = cleanRules(input.allow ?? [], input.deny ?? []);
    if (this.getByName(name)) throw new ConflictError(`A permission bundle named "${name}" already exists.`);
    const info = this.db
      .prepare(
        `INSERT INTO permission_bundles (name, description, allow_json, deny_json, built_in, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(name, description, JSON.stringify(rules.allow), JSON.stringify(rules.deny), now, now);
    const id = Number(info.lastInsertRowid);
    this.opts.onChange?.(id, 'created');
    return this.get(id)!;
  }

  update(id: number, patch: BundlePatch, now: string = new Date().toISOString()): PermissionBundle {
    const current = this.get(id);
    if (!current) throw new NotFoundError(`The permission bundle with id ${id} doesn't exist.`);
    let name = current.name;
    if (patch.name !== undefined) {
      name = cleanName(patch.name);
      if (name !== current.name) {
        if (current.builtIn) throw new ConflictError(`The bundle "${current.name}" is built in, so it can't be renamed.`);
        const other = this.getByName(name);
        if (other && other.id !== id) throw new ConflictError(`A permission bundle named "${name}" already exists.`);
      }
    }
    const description = patch.description !== undefined ? cleanDescription(patch.description) : current.description;
    const rules = cleanRules(patch.allow ?? current.allow, patch.deny ?? current.deny);
    this.db
      .prepare(
        `UPDATE permission_bundles SET name = ?, description = ?, allow_json = ?, deny_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(name, description, JSON.stringify(rules.allow), JSON.stringify(rules.deny), now, id);
    this.opts.onChange?.(id, 'updated');
    return this.get(id)!;
  }

  delete(id: number): void {
    const current = this.get(id);
    if (!current) throw new NotFoundError(`The permission bundle with id ${id} doesn't exist.`);
    if (current.builtIn) throw new ConflictError(`The bundle "${current.name}" is built in, so it can't be deleted.`);
    this.db.prepare('DELETE FROM permission_bundles WHERE id = ?').run(id);
    this.opts.onChange?.(id, 'deleted');
  }
}
