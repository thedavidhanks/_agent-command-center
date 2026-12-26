// ACC's own Claude calls use the provider that Dave saved, from the next call
// on (main spec section 6.14, item 2, and Phase 8 spec section 4.3, step 1).
// The Vertex SDK is a fake here, so nothing leaves this machine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { made } = vi.hoisted(() => ({ made: [] as { projectId?: string; region?: string }[] }));
vi.mock('@anthropic-ai/vertex-sdk', () => ({
  AnthropicVertex: class {
    constructor(o: { projectId?: string; region?: string }) {
      made.push({ projectId: o.projectId, region: o.region });
    }
    messages = {
      create: async () => {
        throw new Error('The fake Vertex answered.');
      },
    };
  },
}));

import { createContext, type AppContext } from '../src/server/context.js';
import { reviewModels } from '../src/server/review/index.js';
import { trialModels } from '../src/server/trials/index.js';
import { vertexTarget } from '../src/server/vertex-target.js';
import { addProjects } from './helpers/add-projects.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

let f: Fixture;
let ctx: AppContext;
const save = (projectId: string, region = 'global') =>
  ctx.settings.set('sessions.defaultProvider', { env: { ANTHROPIC_VERTEX_PROJECT_ID: projectId, CLOUD_ML_REGION: region }, model: null });

beforeEach(() => {
  made.length = 0;
  f = makeFixture();
  // The environment names another project, which a saved provider must override.
  f.config.vertexProjectId = 'example-env-project';
  f.write('alpha/CLAUDE.md', '# Alpha');
  ctx = createContext(f.config, { privateDefaults: null });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await ctx.close();
  f.cleanup();
});

describe('vertexTarget', () => {
  it('follows the saved provider and treats a placeholder as not configured', () => {
    vi.stubEnv('ACC_LIVE', '1');
    expect(vertexTarget(ctx.settings)).toBeNull();
    save('example-project-1', 'us-east5');
    expect(vertexTarget(ctx.settings)).toEqual({ projectId: 'example-project-1', region: 'us-east5' });
    save('');
    expect(vertexTarget(ctx.settings)).toBeNull();
  });

  it('names no target under Vitest without ACC_LIVE=1', async () => {
    vi.stubEnv('ACC_LIVE', '');
    save('example-project-1');
    expect(vertexTarget(ctx.settings)).toBeNull();
    await addProjects(ctx, ['alpha']);
    expect(made).toEqual([]);
  });
});

it('the indexer uses the saved provider without a restart', async () => {
  vi.stubEnv('ACC_LIVE', '1');
  await addProjects(ctx, ['alpha']);
  expect(made).toEqual([]);
  expect(ctx.store.getByRelPath('alpha')!.indexError).toMatch(/No Vertex project/);
  save('example-project-1');
  await ctx.indexer.run('test');
  await ctx.indexer.run('test');
  save('example-project-2', 'us-east5');
  await ctx.indexer.run('test');
  // One client per target, and a new one after a change.
  expect(made).toEqual([
    { projectId: 'example-project-1', region: 'global' },
    { projectId: 'example-project-2', region: 'us-east5' },
  ]);
});

it('the classifier, judge, advisor, and grader use the saved provider without a restart', async () => {
  vi.stubEnv('VITEST', '');
  const review = reviewModels(ctx.settings);
  const trials = trialModels(ctx.settings);
  const calls = [
    () => review.classifier.classify({ agentText: 'a', daveText: 'b' }),
    () => review.judge.judge({ project: { id: 1, name: 'n', relPath: 'n' }, transcript: '', messageIds: [], globalClaudeMd: null, globalStyleExamples: null, projectClaudeMd: null, projectSettings: null, projectRules: [], projectPermissionRules: [], projectAgents: [], task: null, signs: [], flags: [], dismissed: [] }),
  ];
  for (const call of calls) await expect(call()).rejects.toThrow(/No Vertex project/);
  expect(made).toEqual([]);
  save('example-project-1');
  for (const call of calls) await expect(call()).rejects.toThrow('The fake Vertex answered.');
  expect(made).toEqual([{ projectId: 'example-project-1', region: 'global' }]);
  // The advisor and the grader share one caller.
  await expect(trials.caller.call({ model: 'm', system: '', user: '', maxTokens: 1, tool: { name: 't', description: '', input_schema: { type: 'object' } } })).rejects.toThrow('The fake Vertex answered.');
  expect(made).toHaveLength(2);
});
