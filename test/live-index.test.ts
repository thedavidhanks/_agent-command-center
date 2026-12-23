// Opt-in live test of the Phase 2 search acceptance check (spec section 8):
// the search "booking assistant" finds claude-convos/travel-assistant.
//
// It runs only when ACC_LIVE=1. It reads the real workspace and host records
// read-only, writes only to a temp database, and calls Claude Haiku on Vertex
// once per added project. ACC never scans the workspace (milestone M19), so
// the test adds the folders in ACC_LIVE_PROJECTS, a comma-separated list of
// workspace-relative paths, or a small default list.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { addProjects } from './helpers/add-projects.js';

const live = process.env.ACC_LIVE === '1';

describe.skipIf(!live)('live indexing of the real workspace', () => {
  // The temp folder is made inside the test, so a skipped run leaves nothing behind.
  let dataDir: string | null = null;
  let ctx: AppContext | null = null;

  afterAll(() => {
    ctx?.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('finds claude-convos/travel-assistant for "booking assistant"', async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'acc-live-'));
    const config = loadConfig({ ...process.env, ACC_DATA_DIR: dataDir });
    expect(config.vertexProjectId, 'ANTHROPIC_VERTEX_PROJECT_ID must be set').toBeTruthy();
    expect(config.hostWorkspaceDir, 'HOST_WORKSPACE_DIR must be set').toBeTruthy();
    ctx = createContext(config, { log: (msg, extra) => console.warn(msg, extra) });

    const rels = (process.env.ACC_LIVE_PROJECTS ?? 'claude-convos/travel-assistant,claude-convos/meal-planner')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    await addProjects(ctx, rels, { index: false });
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
    const travel = ctx.store.getByRelPath('claude-convos/travel-assistant');
    console.log('travel-assistant keywords', travel?.keywords);

    expect(stats.failed).toBe(0);
    expect(results[0]?.project.relPath).toBe('claude-convos/travel-assistant');
  }, 600_000);
});
