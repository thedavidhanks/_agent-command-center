// Opt-in live check of how a real Claude Code CLI resolves the model
// provider across env, settings files, and flag settings (spec section
// 6.14, item 3). src/server/sessions/environment.ts assumes an order for
// these layers; this test proves a real CLI agrees, so M36a's provider
// forcing (Options.settings.env) and model rules rest on a checked fact,
// not a reading of the SDK's doc comments alone.
//
// It runs only when ACC_HOOK_E2E=1. It needs no Docker and makes no Vertex
// call that has to succeed: ANTHROPIC_BASE_URL points at a closed port, so
// Claude Code's first network request fails fast, after SessionStart hooks
// -- which fire before any request -- already ran.
//
//   ACC_HOOK_E2E=1 npx vitest run test/claude-env-precedence.test.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';

const enabled = process.env.ACC_HOOK_E2E === '1';
const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk-linux-x64', 'claude');

describe.skipIf(!enabled)('a real Claude Code CLI\'s env and settings precedence (spec section 6.14, item 3)', () => {
  it('matches the order buildSessionEnv assumes: local file env > project file env > flag settings > process env for ANTHROPIC_MODEL env, and flag settings also forces an env var over both files', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acc-env-precedence-'));
    const project = path.join(root, 'project');
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'claude-config');
    mkdirSync(path.join(project, '.claude'), { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    // The project settings file names a provider env var and an
    // ANTHROPIC_MODEL, and carries a SessionStart hook (a real shell
    // command, which inherits whatever env Claude Code resolved) that
    // writes ACC_PROBE's value to a file ACC can read back.
    writeFileSync(
      path.join(project, '.claude', 'settings.json'),
      JSON.stringify({
        env: { ACC_PROBE: 'project', ANTHROPIC_MODEL: 'model-from-project-env' },
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: 'command', command: 'env | grep -E \'^(ACC_PROBE|ANTHROPIC_MODEL)=\' > "$CLAUDE_PROJECT_DIR/probe.txt" || true' },
              ],
            },
          ],
        },
      }),
    );
    // The local settings file, which Dave's own machine would never commit,
    // should win over the project file for a key both name.
    writeFileSync(
      path.join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { ACC_PROBE: 'local', ANTHROPIC_MODEL: 'model-from-local-env' } }),
    );

    const q = query({
      prompt: 'This is an automated precedence check, not a real task. Do not call any tool. Reply with the single word done.',
      options: {
        pathToClaudeCodeExecutable: BIN,
        cwd: project,
        settingSources: ['project', 'local'],
        settingsDelivery: 'initialize',
        permissionMode: 'default',
        maxTurns: 1,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          CLAUDE_CONFIG_DIR: configDir,
          ACC_PROBE: 'process',
          // A closed local port: the first network request fails at once,
          // well after the SessionStart hooks below have already run.
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
          ANTHROPIC_API_KEY: 'sk-ant-dummy-key-for-a-precedence-check-only',
          DISABLE_AUTOUPDATER: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        // The flag-tier settings: per the SDK's own doc comment on
        // `Options.settings`, this has "the highest priority among
        // user-controlled settings." It forces ANTHROPIC_MODEL even over
        // both files, so it should win here too.
        settings: { env: { ANTHROPIC_MODEL: 'model-from-flag-settings' } },
      },
    });

    const probePath = path.join(project, 'probe.txt');
    try {
      const drain = (async () => {
        for await (const _msg of q) {
          // Drain messages until the CLI gives up on the bad base URL, or
          // ends on its own after the one allowed turn.
        }
      })();
      const waitForProbe = (async () => {
        while (!existsSync(probePath)) await new Promise((r) => setTimeout(r, 200));
      })();
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 45_000));
      await Promise.race([Promise.all([drain]), waitForProbe, timeout]);
    } finally {
      q.close();
    }

    let probe = '';
    try {
      probe = readFileSync(probePath, 'utf8');
    } catch (err) {
      throw new Error(
        `SessionStart's command hook never wrote ${probePath}. The CLI may not have started far enough to run hooks. (${String(err)})`,
      );
    }

    // (a) The local settings file's env beats the project settings file's
    // env for the same key, for a shell command hook's inherited env.
    expect(probe).toContain('ACC_PROBE=local');
    // (b) Flag settings (Options.settings.env) force ANTHROPIC_MODEL over
    // both the project and local files' own ANTHROPIC_MODEL, in the actual
    // env a command hook's subprocess inherits.
    expect(probe).toContain('ANTHROPIC_MODEL=model-from-flag-settings');

    rmSync(root, { recursive: true, force: true });
  }, 60_000);
});
