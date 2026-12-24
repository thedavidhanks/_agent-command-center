// Tests for provider detection (spec section 6.14, item 3): what ACC finds
// in a project's own dev container and Claude settings files.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { detectOwnProvider, devcontainerProviderNames, MAX_PROVIDER_FILE_BYTES, readOwnProvider } from '../src/server/providers/detect.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';

const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

function fx(): Fixture {
  const f = makeFixture();
  fixtures.push(f);
  return f;
}

describe('detectOwnProvider', () => {
  it('finds nothing when every source is empty', () => {
    expect(detectOwnProvider({})).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('merges containerEnv, remoteEnv, project settings, and local settings, local winning', () => {
    const r = detectOwnProvider({
      containerEnv: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' },
      remoteEnv: { CLOUD_ML_REGION: 'us-east5' },
      settingsText: JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'project-file-value' }, model: 'claude-project' }),
      localSettingsText: JSON.stringify({ env: { ANTHROPIC_MODEL: 'claude-local' } }),
    });
    expect(r.named).toBe(true);
    expect(r.env.CLAUDE_CODE_USE_VERTEX).toBe('1');
    expect(r.env.CLOUD_ML_REGION).toBe('us-east5');
    // Local settings' value for a key wins over the project's own file.
    expect(r.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('project-file-value');
    expect(r.env.ANTHROPIC_MODEL).toBe('claude-local');
  });

  it('picks the lead model by precedence: local ANTHROPIC_MODEL, project ANTHROPIC_MODEL, container ANTHROPIC_MODEL, local model, project model', () => {
    expect(detectOwnProvider({ settingsText: JSON.stringify({ model: 'from-project-model-key' }) }).model).toBe('from-project-model-key');
    expect(
      detectOwnProvider({ localSettingsText: JSON.stringify({ model: 'from-local-model-key' }), settingsText: JSON.stringify({ model: 'from-project-model-key' }) })
        .model,
    ).toBe('from-local-model-key');
    // A container's ANTHROPIC_MODEL outranks a bare "model" key in either settings file.
    expect(
      detectOwnProvider({ containerEnv: { ANTHROPIC_MODEL: 'from-container' }, localSettingsText: JSON.stringify({ model: 'from-local-model-key' }) }).model,
    ).toBe('from-container');
    expect(
      detectOwnProvider({ settingsText: JSON.stringify({ env: { ANTHROPIC_MODEL: 'from-project-env' } }), containerEnv: { ANTHROPIC_MODEL: 'from-container' } })
        .model,
    ).toBe('from-project-env');
    expect(
      detectOwnProvider({
        localSettingsText: JSON.stringify({ env: { ANTHROPIC_MODEL: 'from-local-env' } }),
        settingsText: JSON.stringify({ env: { ANTHROPIC_MODEL: 'from-project-env' } }),
      }).model,
    ).toBe('from-local-env');
  });

  it('recognizes a non-Vertex provider by its variable names', () => {
    const r = detectOwnProvider({ settingsText: JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-whatever' } }) });
    expect(r.named).toBe(true);
    expect(r.nonVertex).toBe(true);
    // Part C (a non-Vertex provider) is not built, so its value never reaches env.
    expect((r.env as Record<string, string | undefined>).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('treats a parse failure as naming nothing, like a missing file', () => {
    expect(detectOwnProvider({ settingsText: '{ not json' })).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('drops a key the stored shape does not recognize', () => {
    const r = detectOwnProvider({ settingsText: JSON.stringify({ env: { 'bad key': 'x', ANTHROPIC_VERTEX_PROJECT_ID: 'ok' } }) });
    expect(r.env).toEqual({ ANTHROPIC_VERTEX_PROJECT_ID: 'ok' });
  });
});

describe('readOwnProvider', () => {
  it('reads a project\u2019s own settings.json and settings.local.json from disk', () => {
    const f = fx();
    f.write('alpha/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' } }));
    f.write('alpha/.claude/settings.local.json', JSON.stringify({ env: { CLOUD_ML_REGION: 'us-east5' } }));
    const dir = path.join(f.workspace, 'alpha');
    const r = readOwnProvider(dir, dir);
    expect(r.named).toBe(true);
    expect(r.env).toEqual({ ANTHROPIC_VERTEX_PROJECT_ID: 'example-project', CLOUD_ML_REGION: 'us-east5' });
  });

  it('finds nothing when the project has no Claude settings files', () => {
    const f = fx();
    const dir = path.join(f.workspace, 'alpha');
    mkdirSync(dir, { recursive: true });
    expect(readOwnProvider(dir, dir)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('refuses a settings.json larger than the cap', () => {
    const f = fx();
    f.write('alpha/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'x'.repeat(MAX_PROVIDER_FILE_BYTES) } }));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('refuses a settings.json that is a symlink leaving the project folder', () => {
    const f = fx();
    mkdirSync(path.join(f.workspace, 'alpha', '.claude'), { recursive: true });
    f.write('outside/secret.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'leaked' } }));
    symlinkSync(path.join(f.workspace, 'outside', 'secret.json'), path.join(f.workspace, 'alpha', '.claude', 'settings.json'));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir).env).toEqual({});
  });

  it('allows a symlink that stays inside the root path', () => {
    const f = fx();
    f.write('alpha/real-settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' } }));
    mkdirSync(path.join(f.workspace, 'alpha', '.claude'), { recursive: true });
    symlinkSync(path.join(f.workspace, 'alpha', 'real-settings.json'), path.join(f.workspace, 'alpha', '.claude', 'settings.json'));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir).env).toEqual({ ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' });
  });

  // A symlink that stays inside rootPath (the test just above) is allowed to
  // resolve there: ACC only refuses a path whose real location leaves the
  // project's own folder, not every symlink. The four tests below are the
  // ways a symlinked ancestor, not just a symlinked leaf file, could still
  // have leaked another project's content before this file's real-path fix.

  it("refuses a settings file when .claude itself is a directory symlink that points outside the root (one project must not read another's files)", () => {
    const f = fx();
    mkdirSync(path.join(f.workspace, 'alpha'), { recursive: true });
    f.write('outside/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'leaked' } }));
    symlinkSync(path.join(f.workspace, 'outside', '.claude'), path.join(f.workspace, 'alpha', '.claude'));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('refuses a settings file reached through a symlinked ancestor further up than .claude', () => {
    const f = fx();
    f.write('outside/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'leaked' } }));
    mkdirSync(path.join(f.workspace, 'alpha'), { recursive: true });
    // "alpha/nested" is a directory symlink to "outside", two levels above
    // the settings file, not the immediate parent of settings.json.
    symlinkSync(path.join(f.workspace, 'outside'), path.join(f.workspace, 'alpha', 'nested'));
    const dir = path.join(f.workspace, 'alpha', 'nested');
    const root = path.join(f.workspace, 'alpha'); // the caller's real project root, not the symlinked path
    expect(readOwnProvider(dir, root)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('treats a dangling symlink as a missing file, not as unknown', () => {
    const f = fx();
    mkdirSync(path.join(f.workspace, 'alpha', '.claude'), { recursive: true });
    symlinkSync(path.join(f.workspace, 'alpha', '.claude', 'does-not-exist.json'), path.join(f.workspace, 'alpha', '.claude', 'settings.json'));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });

  it('refuses a sibling folder whose name merely starts with the root\u2019s name (a prefix check is not a substring check)', () => {
    const f = fx();
    f.write('alpha-other/.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_VERTEX_PROJECT_ID: 'leaked' } }));
    mkdirSync(path.join(f.workspace, 'alpha'), { recursive: true });
    symlinkSync(path.join(f.workspace, 'alpha-other', '.claude'), path.join(f.workspace, 'alpha', '.claude'));
    const dir = path.join(f.workspace, 'alpha');
    expect(readOwnProvider(dir, dir)).toEqual({ named: false, nonVertex: false, env: {}, model: null });
  });
});

describe('devcontainerProviderNames', () => {
  it('reads containerEnv and remoteEnv names from JSONC, with comments and trailing commas', () => {
    const text = `{
      // a comment
      "containerEnv": { "CLAUDE_CODE_USE_VERTEX": "1", },
      "remoteEnv": { "ANTHROPIC_VERTEX_PROJECT_ID": "example-project" },
    }`;
    const r = devcontainerProviderNames(text);
    expect(r.unknown).toBe(false);
    expect(r.names).toEqual({ CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' });
  });

  it('describes an unresolved ${localEnv:...} instead of resolving it', () => {
    const text = JSON.stringify({ containerEnv: { ANTHROPIC_VERTEX_PROJECT_ID: '${localEnv:ANTHROPIC_VERTEX_PROJECT_ID:example-project}' } });
    expect(devcontainerProviderNames(text).names.ANTHROPIC_VERTEX_PROJECT_ID).toBe("the host's ANTHROPIC_VERTEX_PROJECT_ID, or example-project");
    const noDefault = JSON.stringify({ containerEnv: { ANTHROPIC_VERTEX_PROJECT_ID: '${localEnv:ANTHROPIC_VERTEX_PROJECT_ID}' } });
    expect(devcontainerProviderNames(noDefault).names.ANTHROPIC_VERTEX_PROJECT_ID).toBe("the host's ANTHROPIC_VERTEX_PROJECT_ID");
  });

  it('reports a Docker Compose config as unknown instead of reading it', () => {
    const r = devcontainerProviderNames(JSON.stringify({ dockerComposeFile: 'docker-compose.yml', containerEnv: { ANTHROPIC_VERTEX_PROJECT_ID: 'x' } }));
    expect(r.unknown).toBe(true);
    expect(r.names).toEqual({});
    expect(r.reason).toMatch(/Docker Compose/);
  });

  it('reports a parse failure as unknown', () => {
    const r = devcontainerProviderNames('{ not json');
    expect(r.unknown).toBe(true);
    expect(r.reason).toMatch(/could not parse/i);
  });

  it('never shows a secret value, only that ACC found one', () => {
    const r = devcontainerProviderNames(JSON.stringify({ containerEnv: { ANTHROPIC_API_KEY: 'sk-real-secret-value' } }));
    expect(r.names.ANTHROPIC_API_KEY).not.toContain('sk-real-secret-value');
    expect(r.names.ANTHROPIC_API_KEY).toMatch(/secret/);
  });

  it('ignores a variable name detection does not recognize', () => {
    const r = devcontainerProviderNames(JSON.stringify({ containerEnv: { SOME_OTHER_VAR: 'x' } }));
    expect(r.names).toEqual({});
  });
});
