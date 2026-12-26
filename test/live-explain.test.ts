// Opt-in live test of ACC's prompt explanation (Phase 9, main spec section
// 6.7, item 23, and section 8, Phase 9).
//
// It runs only when ACC_LIVE=1. It makes two small Haiku calls on Vertex with
// synthetic commands. It reads no real conversation and writes nothing.
import { describe, expect, it } from 'vitest';
import { VertexPromptExplainer } from '../src/server/prompts/explainer.js';
import { StructuredCaller } from '../src/server/review/vertex-call.js';

const live = process.env.ACC_LIVE === '1';

describe.skipIf(!live)('live prompt explanation on Vertex', () => {
  const projectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? '';
  const caller = new StructuredCaller({ projectId, region: process.env.CLOUD_ML_REGION || 'global' });
  const explainer = new VertexPromptExplainer({ caller, model: () => process.env.ACC_LIVE_HAIKU || 'claude-haiku-4-5' });

  it('names the side effect that the description leaves out, within about 10 seconds', async () => {
    expect(projectId, 'ANTHROPIC_VERTEX_PROJECT_ID must be set').toBeTruthy();
    const started = Date.now();
    const out = await explainer.explain({
      toolName: 'Bash',
      input: { command: 'ls build && rm -rf build/cache', description: 'List the build files' },
      description: 'List the build files',
      cwd: '/workspace/demo-app',
    });
    const ms = Date.now() - started;
    console.log('explanation', ms, out);
    expect(out.explanation.mismatch).toMatch(/delet|remov|rm/i);
    expect(out.explanation.risks).not.toBe('');
    expect(ms).toBeLessThan(15_000);
  }, 60_000);

  it('says that a read-only command changes nothing and leaves the mismatch empty', async () => {
    const out = await explainer.explain({
      toolName: 'Bash',
      input: { command: 'git log --oneline -5', description: 'Show the last five commits' },
      description: 'Show the last five commits',
      cwd: '/workspace/demo-app',
    });
    console.log('explanation', out);
    expect(out.explanation.changes).toMatch(/read|nothing|no change|does not change|doesn't change/i);
    expect(out.explanation.mismatch).toBe('');
  }, 60_000);
});
