import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import { collectProjectText } from '../src/server/indexing/collect.js';
import { cleanKeywords } from '../src/server/indexing/describer.js';
import { mapLimit } from '../src/server/indexing/indexer.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

describe('Indexer', () => {
  let f: Fixture;
  let ctx: AppContext;
  let fake: FakeDescriber;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    fake = new FakeDescriber();
    ctx = createContext(f.config, { describer: fake });
    // ACC never scans the workspace (milestone M19), so the test adds each folder.
    await addProjects(ctx, STANDARD_PROJECTS, { index: false });
  });
  afterEach(async () => {
    await ctx.close();
    f.cleanup();
  });

  it('describes every project on the first run and publishes events', async () => {
    const events: ServerEvent[] = [];
    ctx.bus.subscribe((e) => events.push(e));
    const stats = await ctx.indexer.run('test');
    expect(stats.checked).toBe(7);
    expect(stats.restored).toBe(0);
    expect(stats.missing).toBe(0);
    expect(stats.described).toBe(7);
    expect(fake.calls).toHaveLength(7);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('index.started');
    expect(types.at(-1)).toBe('index.finished');
    expect(types.filter((t) => t === 'project.updated')).toHaveLength(7);

    const travel = ctx.store.getByRelPath('claude-convos/travel-assistant')!;
    expect(travel.kind).toBe('topic');
    expect(travel.description).toBe('Fake description of claude-convos/travel-assistant.');
    expect(ctx.store.search('flights')[0]!.project.relPath).toBe('claude-convos/travel-assistant');

    const alpha = ctx.store.getByRelPath('alpha')!;
    expect(alpha.account).toBe('personal');
    expect(alpha.runtime).toBe('devcontainer');
    expect(alpha.gitRemote).not.toContain('secret');

    const usage = ctx.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'acc_call'").get() as { n: number };
    expect(usage.n).toBe(7);
  });

  it('sends the travel project its first prompt from the host records', async () => {
    await ctx.indexer.run('test');
    const call = fake.calls.find((c) => c.relPath === 'claude-convos/travel-assistant')!;
    expect(call.text).toContain('find me cheap flights to Chicago');
    const alpha = fake.calls.find((c) => c.relPath === 'alpha')!;
    expect(alpha.text).toContain('A tool that tracks climbing routes.');
  });

  it('re-describes only projects whose collected files changed', async () => {
    await ctx.indexer.run('test');
    fake.calls = [];
    const second = await ctx.indexer.run('test');
    expect(second.described).toBe(0);
    expect(second.skippedUnchanged).toBe(7);

    const future = new Date(Date.now() + 60_000);
    f.touch(f.write('alpha/README.md', 'Alpha now also logs bouldering.'), future);
    const third = await ctx.indexer.run('test');
    expect(third.described).toBe(1);
    expect(fake.calls.map((c) => c.relPath)).toEqual(['alpha']);

    fake.calls = [];
    const forced = await ctx.indexer.run('test', { force: true });
    expect(forced.described).toBe(7);
  });

  it('skips a locked project', async () => {
    await ctx.indexer.run('test');
    const id = ctx.store.getByRelPath('alpha')!.id;
    ctx.store.patch(id, { description: 'Mine' });
    fake.calls = [];
    const stats = await ctx.indexer.run('test', { force: true });
    expect(stats.skippedLocked).toBe(1);
    expect(fake.calls.some((c) => c.relPath === 'alpha')).toBe(false);
    expect(ctx.store.get(id)!.description).toBe('Mine');
  });

  it('records a failure and retries it on the next run', async () => {
    fake.failFor.add('alpha');
    const first = await ctx.indexer.run('test');
    expect(first.failed).toBe(1);
    expect(ctx.store.getByRelPath('alpha')!.indexError).toContain('fake failure');
    // The project still appears in the list and in name search.
    expect(ctx.store.search('alpha')[0]!.project.relPath).toBe('alpha');

    fake.failFor.clear();
    fake.calls = [];
    const second = await ctx.indexer.run('test');
    expect(fake.calls.map((c) => c.relPath)).toEqual(['alpha']);
    expect(second.described).toBe(1);
    expect(ctx.store.getByRelPath('alpha')!.indexError).toBeNull();
  });

  it('limits concurrent model calls', async () => {
    ctx.settings.set('indexer.concurrency', 2);
    fake.delayMs = 20;
    await ctx.indexer.run('test');
    expect(fake.maxInFlight).toBeLessThanOrEqual(2);
    expect(fake.maxInFlight).toBeGreaterThan(0);
  });

  it('returns the run in progress when called twice', async () => {
    const a = ctx.indexer.run('one');
    const b = ctx.indexer.run('two');
    expect(a).toBe(b);
    expect(ctx.indexer.status().running).toBe(true);
    await a;
    expect(ctx.indexer.status().running).toBe(false);
    expect(ctx.indexer.status().lastStats?.checked).toBe(7);
  });
  it('never lists the workspace, so a folder that nobody added never appears', async () => {
    f.write('stray/CLAUDE.md', '# A folder that Dave never added');
    f.write('stray/README.md', 'Stray notes.');
    const stats = await ctx.indexer.run('test');
    expect(stats.checked).toBe(7);
    expect(ctx.store.getByRelPath('stray')).toBeNull();
    expect(ctx.store.list({ includeMissing: true }).map((p) => p.relPath)).not.toContain('stray');
    expect(fake.calls.some((c) => c.relPath === 'stray')).toBe(false);
  });

  it('marks a deleted folder missing and restores it when the folder returns', async () => {
    await ctx.indexer.run('test');
    const alpha = ctx.store.getByRelPath('alpha')!;
    rmSync(path.join(f.workspace, 'alpha'), { recursive: true, force: true });

    const events: ServerEvent[] = [];
    ctx.bus.subscribe((e) => events.push(e));
    const gone = await ctx.indexer.run('test');
    expect(gone.missing).toBe(1);
    expect(gone.restored).toBe(0);
    expect(ctx.store.list().map((p) => p.relPath)).not.toContain('alpha');
    expect(ctx.store.list({ includeMissing: true }).map((p) => p.relPath)).toContain('alpha');
    expect(ctx.store.search('alpha').map((r) => r.project.relPath)).not.toContain('alpha');
    expect(events.some((e) => e.type === 'project.updated')).toBe(true);

    // A second run does not count the same missing folder again.
    const again = await ctx.indexer.run('test');
    expect(again.missing).toBe(0);

    f.write('alpha/README.md', 'Alpha is back.');
    const back = await ctx.indexer.run('test');
    expect(back.restored).toBe(1);
    expect(back.missing).toBe(0);
    const restored = ctx.store.getByRelPath('alpha')!;
    expect(restored.id).toBe(alpha.id);
    expect(ctx.store.list().map((p) => p.relPath)).toContain('alpha');
  });

  it('touches only the named projects when a run has projectIds', async () => {
    const alpha = ctx.store.getByRelPath('alpha')!;
    const stats = await ctx.indexer.run('test', { projectIds: [alpha.id] });
    expect(stats.checked).toBe(1);
    expect(stats.described).toBe(1);
    expect(fake.calls.map((c) => c.relPath)).toEqual(['alpha']);
    expect(ctx.store.get(alpha.id)!.indexedAt).not.toBeNull();
    expect(ctx.store.getByRelPath('claude-convos/meal-planner')!.indexedAt).toBeNull();
  });

  it('starts a run for named projects after the run in progress', async () => {
    const alpha = ctx.store.getByRelPath('alpha')!;
    const full = ctx.indexer.run('full');
    const named = ctx.indexer.run('named', { projectIds: [alpha.id] });
    expect(named).not.toBe(full);
    expect((await full).checked).toBe(7);
    expect((await named).checked).toBe(1);
  });
});

describe('collectProjectText', () => {
  let f: Fixture;
  afterEach(() => f.cleanup());

  it('truncates to the character limit and reports the newest mtime', () => {
    f = makeFixture();
    const readme = f.write('big/README.md', 'x'.repeat(50_000));
    f.write('big/CLAUDE.md', 'y'.repeat(50_000));
    f.write('big/package.json', JSON.stringify({ name: 'big', description: 'Big thing', dependencies: { react: '1' } }));
    const when = new Date('2030-01-01T00:00:00Z');
    f.touch(readme, when);
    const out = collectProjectText(
      { name: 'big', relPath: 'big', containerPath: path.join(f.workspace, 'big'), recordFolders: [] },
      { maxChars: 20_000, recentConversations: 5 },
    );
    expect(out.text.length).toBeLessThanOrEqual(20_000 + 20);
    expect(out.text).toContain('Big thing');
    expect(out.text).toContain('react');
    expect(out.newestMtimeMs).toBe(when.getTime());
    expect(out.files).toHaveLength(3);
  });
});

describe('helpers', () => {
  it('cleans keywords', () => {
    expect(cleanKeywords(['Travel', ' travel ', 'Trip  Planning', 3, ''])).toEqual(['travel', 'trip planning']);
    expect(cleanKeywords('nope')).toEqual([]);
  });

  it('mapLimit runs every item', async () => {
    const seen: number[] = [];
    await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      seen.push(n);
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
    await mapLimit([], 3, async () => {});
  });
});
