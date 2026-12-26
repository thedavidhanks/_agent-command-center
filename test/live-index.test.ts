// Opt-in live test of the Phase 2 search acceptance check (spec section 8):
// the search "booking assistant" finds sample-notes/trip-assistant.
//
// It runs only when ACC_LIVE=1. It indexes three invented projects in a temp
// workspace, writes only to a temp database, and calls Claude Haiku on Vertex
// once per project. It never reads Dave's folders or host records.
import { afterAll, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import { addProjects } from './helpers/add-projects.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { saveLiveProvider } from './helpers/live-provider.js';

const live = process.env.ACC_LIVE === '1';

describe.skipIf(!live)('live indexing of a fixture workspace', () => {
  // The temp folder is made inside the test, so a skipped run leaves nothing behind.
  let f: Fixture | null = null;
  let ctx: AppContext | null = null;

  afterAll(async () => {
    await ctx?.close();
    f?.cleanup();
  });

  it('finds sample-notes/trip-assistant for "booking assistant"', async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    f.write('sample-notes/chore-planner/CLAUDE.md', '# Chore planner\nPlans the weekly house chores and who does them.');
    ctx = createContext(f.config, { log: (msg, extra) => console.warn(msg, extra) });
    // The saved provider takes effect without a restart (Phase 8 spec section 4.3, step 1).
    saveLiveProvider(ctx);

    await addProjects(ctx, ['alpha', 'sample-notes/chore-planner', 'sample-notes/trip-assistant'], { index: false });
    const stats = await ctx.indexer.run('live-test');
    const usage = ctx.db
      .prepare("SELECT COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output FROM usage_records WHERE kind = 'acc_call'")
      .get() as { calls: number; input: number; output: number };
    console.log('live index stats', stats, 'usage', usage);

    const results = ctx.store.search('booking assistant');
    console.log(
      'top results for "booking assistant"',
      results.slice(0, 5).map((r) => `${r.project.relPath} (${r.rank.toFixed(3)})`),
    );
    const travel = ctx.store.getByRelPath('sample-notes/trip-assistant');
    console.log('trip-assistant keywords', travel?.keywords);

    expect(stats.failed).toBe(0);
    expect(results[0]?.project.relPath).toBe('sample-notes/trip-assistant');
  }, 600_000);
});
