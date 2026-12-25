// Opt-in tests of the setup checks against the real Docker daemon and Vertex
// (Phase 8 spec section 11, items 3 and 4).
//
// ACC_DOCKER_TESTS=1 runs the step 0 checks with HOST_WORKSPACE_DIR unset. The
// proof mounts the real workspace read-only in a container labeled
// acc.test=true, which removes itself.
// ACC_LIVE=1 makes one small model call.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ReadinessCheckId } from '../src/shared/setup.js';
import { loadConfig } from '../src/server/config.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { hostPathsEqual, normalizeHostWorkspaceDir } from '../src/server/paths.js';
import { FakeDescriber } from './helpers/fake-describer.js';

const LABEL = 'acc.test.setup';
const RUN = String(process.pid);

let dataDir: string;
let ctx: AppContext;
const result = async (id: ReadinessCheckId) => (await ctx.setup.run([id])).checks.find((c) => c.id === id)!;

function open(env: Record<string, string | undefined> = {}): void {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'acc-setup-live-'));
  const config = loadConfig({ ...process.env, ACC_DATA_DIR: dataDir, ACC_INSTANCE: 'dev', HOST_WORKSPACE_DIR: undefined, ...env });
  ctx = createContext(config, { describer: new FakeDescriber(), setup: {}, runtime: { extraLabels: { 'acc.test': 'true', [LABEL]: RUN } } });
}
async function shut(): Promise<void> {
  await ctx.close();
  rmSync(dataDir, { recursive: true, force: true });
}

describe.skipIf(process.env.ACC_DOCKER_TESTS !== '1')('step 0 against real Docker', () => {
  beforeEach(() => open());
  afterEach(shut);

  it('detects and proves the host path of the real workspace without HOST_WORKSPACE_DIR', async () => {
    expect(ctx.translator.host).toBeNull();
    // The runner-image check is left out, because it would build the real acc-runner image.
    const ids: ReadinessCheckId[] = ['docker', 'host-path', 'workspace', 'claude-binaries'];
    for (const c of (await ctx.setup.run(ids)).checks.filter((x) => ids.includes(x.id))) {
      expect(c.state, `${c.title}: ${c.message}`).toBe('pass');
    }
    const found = ctx.translator.host!.root;
    if (process.env.HOST_WORKSPACE_DIR) expect(hostPathsEqual(found, normalizeHostWorkspaceDir(process.env.HOST_WORKSPACE_DIR).root)).toBe(true);
    expect(execFileSync('docker', ['ps', '-aq', '--filter', `label=${LABEL}=${RUN}`], { encoding: 'utf8' }).trim()).toBe('');
  }, 60_000);

  it('refuses a real folder that is not the workspace', async () => {
    await ctx.setup.run(['host-path']);
    const parent = path.posix.dirname(ctx.translator.host!.root.replaceAll('\\', '/'));
    await shut();
    open({ HOST_WORKSPACE_DIR: parent });
    expect((await result('host-path')).message).toMatch(/is not the folder that ACC sees|could not mount/);
  }, 60_000);
});

describe.skipIf(process.env.ACC_LIVE !== '1')('step 1 against Vertex', () => {
  beforeEach(() => open());
  afterEach(shut);

  it('fails with the placeholder and passes with a real project ID', async () => {
    expect((await result('provider')).state).toBe('fail');
    const projectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID;
    expect(projectId, 'ANTHROPIC_VERTEX_PROJECT_ID must be set').toBeTruthy();
    const env = { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: projectId!, CLOUD_ML_REGION: process.env.CLOUD_ML_REGION || 'global' };
    ctx.settings.set('sessions.defaultProvider', { env, model: null });
    const c = await result('provider');
    // The message can name the project, so a failure prints only its first words.
    expect(c.state, c.message.slice(0, 60)).toBe('pass');
    expect(c.message).toContain(ctx.settings.get('models.opus'));
  }, 120_000);
});
