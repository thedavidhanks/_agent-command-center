// End-to-end test of the outside-session hook with a real Claude Code CLI
// (spec section 6.7, items 6 to 15). It is opt-in, because it calls Vertex
// once or twice with the cheapest model:
//
//   ACC_HOOK_E2E=1 npx vitest run test/hook-e2e.test.ts
//
// The CLI runs with a temp CLAUDE_CONFIG_DIR and a temp HOME. ACC's own
// install code writes the hook and its settings entry into that temp folder.
// Nothing touches Dave's Claude settings. ACC_E2E_CLAUDE_BIN names another
// CLI binary, and ACC_E2E_MODEL another model.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { until } from './helpers/hook.js';

const enabled = process.env.ACC_HOOK_E2E === '1';
const ADC = path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json');

function claudeBin(): string | null {
  if (process.env.ACC_E2E_CLAUDE_BIN) return process.env.ACC_E2E_CLAUDE_BIN;
  const r = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

describe.skipIf(!enabled)('hook end to end with Claude Code', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let port: number;
  let root: string;

  beforeEach(async () => {
    f = makeFixture();
    root = mkdtempSync(path.join(os.tmpdir(), 'acc-hook-e2e-'));
    ctx = createContext(f.config, { describer: new FakeDescriber(), hook: { configDir: path.join(root, 'claude-config') } });
    app = await buildApp(ctx);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    rmSync(root, { recursive: true, force: true });
    f.cleanup();
  });

  it('brings a permission prompt to the app and returns Dave\'s answer to the CLI', async () => {
    const bin = claudeBin();
    expect(bin, 'claude CLI on PATH').toBeTruthy();
    expect(existsSync(ADC), 'gcloud application default credentials').toBe(true);

    // Install through ACC's own preview-then-confirm code.
    const preview = ctx.hook.previewContainer('install', `http://127.0.0.1:${port}`);
    ctx.hook.applyContainer('install', preview.token, `http://127.0.0.1:${port}`);
    const configDir = path.join(root, 'claude-config');
    expect(readFileSync(path.join(configDir, 'settings.json'), 'utf8')).toContain('acc-hook/permission-hook.cjs');

    const project = path.join(root, 'project');
    const home = path.join(root, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: process.env.ANTHROPIC_VERTEX_PROJECT_ID || 'your-gcp-project',
      CLOUD_ML_REGION: process.env.CLOUD_ML_REGION || 'global',
      GOOGLE_APPLICATION_CREDENTIALS: ADC,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    const model = process.env.ACC_E2E_MODEL || 'claude-haiku-4-5';
    const child = spawn(
      bin!,
      ['-p', 'Use the Bash tool to run exactly this command and nothing else: touch e2e-ok.txt', '--model', model, '--permission-mode', 'default', '--max-turns', '3'],
      { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));

    try {
      await until(() => ctx.broker.list({ status: 'open' }).some((p) => p.source === 'outside'), 120_000);
    } catch (err) {
      child.kill('SIGTERM');
      throw new Error(`No outside prompt arrived. stdout: ${stdout} stderr: ${stderr} (${String(err)})`);
    }
    const prompt = ctx.broker.list({ status: 'open' }).find((p) => p.source === 'outside')!;
    expect(prompt.toolName).toBe('Bash');
    expect(String(prompt.input.command)).toContain('touch e2e-ok.txt');
    expect(prompt.outside).toMatchObject({ location: 'container', cwd: project });

    const res = await fetch(`http://127.0.0.1:${port}/api/prompts/${prompt.id}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    expect(res.status).toBe(200);
    const code = await exited;
    expect(existsSync(path.join(project, 'e2e-ok.txt')), `stdout: ${stdout} stderr: ${stderr}`).toBe(true);
    expect(code).toBe(0);
    expect(ctx.broker.get(prompt.id)!.status).toBe('allowed');
  }, 240_000);
});
