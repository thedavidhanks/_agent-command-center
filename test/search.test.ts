import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, type Db } from '../src/server/db/index.js';
import type { ProjectFacts } from '../src/server/project-folder.js';
import { buildFtsQuery, inferAccount, ProjectsStore, remoteOwner, slugify } from '../src/server/projects-store.js';
import { DEFAULT_SETTINGS } from '../src/server/settings.js';

function facts(relPath: string, extra: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    relPath,
    name: path.posix.basename(relPath),
    kind: 'repo',
    containerPath: `/workspace/${relPath}`,
    hostPath: null,
    hasClaudeFiles: true,
    hasDevcontainer: false,
    hasGit: false,
    gitRemote: null,
    recordFolders: [],
    ...extra,
  };
}

describe('ProjectsStore search', () => {
  let dir: string;
  let db: Db;
  let store: ProjectsStore;
  const owners = DEFAULT_SETTINGS['accounts.ownerMap'];

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'acc-search-'));
    db = openDatabase(path.join(dir, 'x.db'));
    store = new ProjectsStore(db);
    for (const f of [
      facts('sample-notes/trip-assistant', { kind: 'topic' }),
      facts('sample-notes/chore-planner'),
      facts('acme-link-shortener'),
      facts('acme-rentals'),
    ]) {
      store.addProject(f, inferAccount(f.gitRemote, owners));
    }
    const at = new Date().toISOString();
    const id = (rel: string) => store.getByRelPath(rel)!.id;
    store.saveIndexResult(id('sample-notes/trip-assistant'), {
      description: 'Plans trips, compares flights and hotels, and keeps itineraries.',
      keywords: ['travel', 'booking', 'flights', 'hotels', 'itinerary', 'trip planning'],
      indexedAt: at,
    });
    store.saveIndexResult(id('sample-notes/chore-planner'), {
      description: 'Plans weekly meals and grocery lists.',
      keywords: ['recipes', 'groceries', 'meal prep', 'cooking'],
      indexedAt: at,
    });
    store.saveIndexResult(id('acme-link-shortener'), {
      description: 'A URL shortener for Example University, with booking of vanity links.',
      keywords: ['url', 'links', 'redirect', 'shortener'],
      indexedAt: at,
    });
    store.saveIndexResult(id('acme-rentals'), {
      description: 'Rental listings and reservations for a property.',
      keywords: ['rentals', 'property', 'reservations', 'booking calendar'],
      indexedAt: at,
    });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds trip-assistant first for "booking assistant"', () => {
    const results = store.search('booking assistant');
    expect(results[0]!.project.relPath).toBe('sample-notes/trip-assistant');
  });

  it('matches partial words by prefix', () => {
    expect(store.search('itin')[0]!.project.relPath).toBe('sample-notes/trip-assistant');
    expect(store.search('groc')[0]!.project.relPath).toBe('sample-notes/chore-planner');
    expect(store.search('short').map((r) => r.project.relPath)).toContain('acme-link-shortener');
  });

  it('matches word stems', () => {
    expect(store.search('booked').map((r) => r.project.relPath)).toContain('sample-notes/trip-assistant');
    expect(store.search('flight')[0]!.project.relPath).toBe('sample-notes/trip-assistant');
  });

  it('ranks a keyword match above a description-only match', () => {
    const ranked = store.search('booking').map((r) => r.project.relPath);
    expect(ranked.indexOf('sample-notes/trip-assistant')).toBeLessThan(ranked.indexOf('acme-link-shortener'));
    for (let i = 1; i < ranked.length; i++) {
      // bm25 scores are negative, and lower is better.
      expect(store.search('booking')[i]!.rank).toBeGreaterThanOrEqual(store.search('booking')[i - 1]!.rank);
    }
  });

  it('falls back to any word when no project matches every word', () => {
    const results = store.search('flights groceries');
    expect(results.map((r) => r.project.relPath).sort()).toEqual(['sample-notes/chore-planner', 'sample-notes/trip-assistant']);
  });

  it('finds projects by folder name', () => {
    expect(store.search('rentals')[0]!.project.relPath).toBe('acme-rentals');
    expect(store.search('sample-notes').length).toBe(2);
  });

  it('survives FTS syntax in the query', () => {
    expect(() => store.search('"unbalanced AND OR NEAR( *')).not.toThrow();
    expect(store.search('   ')).toEqual([]);
    expect(store.search('***')).toEqual([]);
  });

  it('drops a missing project from search and restores it when its folder returns', () => {
    const travel = store.getByRelPath('sample-notes/trip-assistant')!;
    store.markMissing(travel.id);
    expect(store.search('flights')).toEqual([]);
    expect(store.list().map((p) => p.relPath)).not.toContain('sample-notes/trip-assistant');
    expect(store.list({ includeMissing: true }).map((p) => p.relPath)).toContain('sample-notes/trip-assistant');
    store.refreshFacts(travel.id, facts('sample-notes/trip-assistant', { kind: 'topic' }));
    expect(store.list().map((p) => p.relPath)).toContain('sample-notes/trip-assistant');
    expect(store.search('flights')[0]!.project.relPath).toBe('sample-notes/trip-assistant');
  });

  it('restores a missing project when Dave adds its folder again', () => {
    const meal = store.getByRelPath('sample-notes/chore-planner')!;
    store.markMissing(meal.id);
    expect(store.search('groceries')).toEqual([]);
    const back = store.addProject(facts('sample-notes/chore-planner'), 'none');
    expect(back.id).toBe(meal.id);
    expect(back.description).toBe('Plans weekly meals and grocery lists.');
    expect(store.search('groceries')[0]!.project.relPath).toBe('sample-notes/chore-planner');
  });

  it('refuses to add a folder that is already listed', () => {
    expect(() => store.addProject(facts('acme-rentals'), 'none')).toThrow(/already added/);
  });

  it('hides a removed project from the list and search until Dave adds it again', () => {
    const rentals = store.getByRelPath('acme-rentals')!;
    store.markRemoved(rentals.id);
    expect(store.list().map((p) => p.relPath)).not.toContain('acme-rentals');
    expect(store.list({ includeMissing: true }).map((p) => p.relPath)).not.toContain('acme-rentals');
    expect(store.search('rentals').map((r) => r.project.relPath)).not.toContain('acme-rentals');
    const back = store.addProject(facts('acme-rentals'), 'work');
    expect(back.id).toBe(rentals.id);
    expect(back.account).toBe('work');
    expect(store.list().map((p) => p.relPath)).toContain('acme-rentals');
    expect(store.search('rentals')[0]!.project.relPath).toBe('acme-rentals');
  });

  it('locks an edited description against the indexer', () => {
    const id = store.getByRelPath('acme-rentals')!.id;
    store.patch(id, { description: 'Dave wrote this.', keywords: ['cabins'] });
    store.saveIndexResult(id, { description: 'Model text', keywords: ['x'], indexedAt: new Date().toISOString() });
    const p = store.get(id)!;
    expect(p.description).toBe('Dave wrote this.');
    expect(p.descriptionLocked).toBe(true);
    expect(store.search('cabins')[0]!.project.relPath).toBe('acme-rentals');
  });
});

describe('store helpers', () => {
  it('builds FTS queries from words only', () => {
    expect(buildFtsQuery('booking assistant', 'and')).toBe('("booking" OR "booking"*) AND ("assistant" OR "assistant"*)');
    expect(buildFtsQuery('a-b', 'or')).toBe('("a" OR "a"*) OR ("b" OR "b"*)');
    expect(buildFtsQuery('"*()', 'and')).toBeNull();
  });

  it('makes slugs', () => {
    expect(slugify('sample-notes/trip-assistant')).toBe('sample-notes-trip-assistant');
    expect(slugify('_agent-command-center/projects/My App')).toBe('agent-command-center-projects-my-app');
  });

  it('infers the account from the remote owner', () => {
    const owners: Record<string, 'personal' | 'work'> = { 'octo-personal': 'personal', 'octo-work': 'work', octoworks: 'work' };
    expect(remoteOwner('git@github.com:octo-personal/x.git')).toBe('octo-personal');
    expect(inferAccount('https://github.com/octo-work/x.git', owners)).toBe('work');
    expect(inferAccount('https://bitbucket.org/octoworks/x.git', owners)).toBe('work');
    expect(inferAccount('https://github.com/octo-personal/x', owners)).toBe('personal');
    expect(inferAccount('ssh://octo-nas@192.0.2.10/volume1/x.git', owners)).toBe('none');
    expect(inferAccount(null, owners)).toBe('none');
  });

  it('flags a container choice when an ACC-runtime project gains a dev container', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-store-'));
    const db = openDatabase(path.join(dir, 'y.db'));
    const store = new ProjectsStore(db);
    const owners = DEFAULT_SETTINGS['accounts.ownerMap'];
    const added = store.addProject(facts('demo-app'), inferAccount(null, owners));
    expect(added.runtime).toBe('acc');
    store.refreshFacts(added.id, facts('demo-app', { hasDevcontainer: true }));
    const p = store.getByRelPath('demo-app')!;
    expect(p.containerChoicePending).toBe(true);
    expect(p.runtime).toBe('acc');
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
