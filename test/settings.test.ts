// Unit tests for the private defaults file (milestone M23, spec section 12,
// item 70): the repo ships only placeholder personal details, and this file
// is how Dave's real values reach a running ACC without ever being committed.
// These tests use only invented values, never Dave's real ones.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db/index.js';
import { DEFAULT_SETTINGS, isPlaceholderVertexProject, loadPrivateDefaults, parsePrivateDefaults, privateDefaultsPath, Settings } from '../src/server/settings.js';

describe('parsePrivateDefaults', () => {
  it('accepts a full file of placeholder-shaped values', () => {
    const file = parsePrivateDefaults({
      accounts: {
        personal: { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' },
        work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' },
      },
      ownerMap: { 'octo-personal': 'personal', acmeworks: 'work' },
      nas: { host: 'nas.example.invalid', user: 'jane', port: 2222, basePath: '/volume1/git' },
      vertexProjectId: 'example-gcp-project',
    });
    expect(file).toEqual({
      accounts: {
        personal: { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.invalid' },
        work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.invalid' },
      },
      ownerMap: { 'octo-personal': 'personal', acmeworks: 'work' },
      nas: { host: 'nas.example.invalid', user: 'jane', port: 2222, basePath: '/volume1/git' },
      vertexProjectId: 'example-gcp-project',
    });
  });

  it('accepts an empty file and a file with only one field', () => {
    expect(parsePrivateDefaults({})).toEqual({});
    expect(parsePrivateDefaults({ vertexProjectId: 'example-gcp-project' })).toEqual({ vertexProjectId: 'example-gcp-project' });
  });

  it('rejects a wrong top-level type', () => {
    for (const bad of [null, 'a string', 42, ['array']]) {
      expect(() => parsePrivateDefaults(bad)).toThrow(/top level must be a JSON object/);
    }
  });

  it('ignores an unknown top-level key', () => {
    expect(parsePrivateDefaults({ somethingAccFutureAdds: 'x', vertexProjectId: 'example-gcp-project' })).toEqual({ vertexProjectId: 'example-gcp-project' });
  });

  it('strips an unknown nested key under accounts instead of keeping it', () => {
    const file = parsePrivateDefaults({ accounts: { personal: { login: 'octo-personal', extra: 'should not survive' } } });
    expect(file).toEqual({ accounts: { personal: { login: 'octo-personal' } } });
    expect((file.accounts as { personal: object }).personal).not.toHaveProperty('extra');
  });

  it('accepts the accounts list, drops unknown fields, and refuses an unknown kind (Phase 8 spec section 5.7)', () => {
    const file = parsePrivateDefaults({
      accounts: [
        { kind: 'github', label: 'Side', login: 'octo-side', commitName: 'Jane Example', commitEmail: 'jane@example.invalid', token: 'never-kept' },
        { kind: 'nas', host: 'nas.example.invalid', user: 'jane', port: 22, basePath: '/volume1/git' },
      ],
    });
    expect(file.accounts).toEqual([
      { kind: 'github', label: 'Side', fields: { login: 'octo-side', commitName: 'Jane Example', commitEmail: 'jane@example.invalid' } },
      { kind: 'nas', label: null, fields: { host: 'nas.example.invalid', user: 'jane', port: 22, basePath: '/volume1/git' } },
    ]);
    expect(JSON.stringify(file)).not.toContain('never-kept');
    expect(() => parsePrivateDefaults({ accounts: [{ kind: 'svn' }] })).toThrow(/kind/);
  });

  it('strips an unknown nested key under nas', () => {
    const file = parsePrivateDefaults({ nas: { host: 'nas.example.invalid', extra: 'should not survive' } });
    expect(file).toEqual({ nas: { host: 'nas.example.invalid', user: undefined, port: undefined, basePath: undefined } });
  });

  it('rejects wrong nested types under accounts', () => {
    expect(() => parsePrivateDefaults({ accounts: 'not an object' })).toThrow(/"accounts" must be a list or an object/);
    expect(() => parsePrivateDefaults({ accounts: { personal: 'not an object' } })).toThrow(/"accounts.personal"/);
    expect(() => parsePrivateDefaults({ accounts: { personal: { login: 42 } } })).toThrow(/"accounts.personal" "login" must be a string/);
  });

  it('rejects wrong nested types under nas and ownerMap', () => {
    expect(() => parsePrivateDefaults({ nas: 'not an object' })).toThrow(/"nas" must be an object/);
    expect(() => parsePrivateDefaults({ ownerMap: 'not an object' })).toThrow(/"ownerMap" must be an object/);
    // Any text can be a label. The accounts service ignores one that no account has.
    expect(parsePrivateDefaults({ ownerMap: { someOwner: 'Side project', other: 3 } })).toEqual({ ownerMap: { someOwner: 'Side project' } });
  });

  it('rejects a non-string vertexProjectId', () => {
    expect(() => parsePrivateDefaults({ vertexProjectId: 12345 })).toThrow(/"vertexProjectId" must be a string/);
  });
});

describe('loadPrivateDefaults', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'acc-private-defaults-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tempFile = (content: string | null): string => {
    const file = path.join(dir, 'private-defaults.json');
    if (content !== null) writeFileSync(file, content);
    return file;
  };

  it('returns null when no file exists, without logging', () => {
    const file = tempFile(null);
    const logs: string[] = [];
    expect(loadPrivateDefaults(file, (m) => logs.push(m))).toBeNull();
    expect(logs).toEqual([]);
  });

  it('returns the parsed file when it is valid', () => {
    const file = tempFile(JSON.stringify({ vertexProjectId: 'example-gcp-project' }));
    expect(loadPrivateDefaults(file)).toEqual({ vertexProjectId: 'example-gcp-project' });
  });

  it('logs one clear warning and returns null for malformed JSON, never throwing', () => {
    const file = tempFile('{ this is not valid JSON');
    const logs: string[] = [];
    expect(loadPrivateDefaults(file, (m) => logs.push(m))).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('ACC could not use the private defaults file');
  });

  it('logs one clear warning and returns null when the shape is wrong, never throwing', () => {
    const file = tempFile(JSON.stringify({ accounts: { personal: { login: 42 } } }));
    const logs: string[] = [];
    expect(loadPrivateDefaults(file, (m) => logs.push(m))).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"login" must be a string');
  });

  it('picks ACC_PRIVATE_DEFAULTS over the data dir default', () => {
    expect(privateDefaultsPath('/data', { ACC_PRIVATE_DEFAULTS: '/custom/path.json' })).toBe('/custom/path.json');
    expect(privateDefaultsPath('/data', {})).toBe(path.join('/data', 'private-defaults.json'));
  });
});

describe('Settings with a private defaults file', () => {
  const makeSettings = (file: ReturnType<typeof parsePrivateDefaults> | null) => {
    const db = openDatabase(':memory:');
    return { db, settings: new Settings(db, file) };
  };

  it("uses the file's Vertex project as the default for a setting Dave has not saved", () => {
    expect(makeSettings(null).settings.get('sessions.defaultProvider')).toEqual(DEFAULT_SETTINGS['sessions.defaultProvider']);
    const { db, settings } = makeSettings(parsePrivateDefaults({ vertexProjectId: 'example-gcp-project' }));
    expect(settings.get('sessions.defaultProvider').env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('example-gcp-project');
    settings.set('models.haiku', 'claude-other');
    // A fresh Settings instance over the same saved row still sees Dave's value.
    expect(new Settings(db, null).get('models.haiku')).toBe('claude-other');
  });

  it('holds no account values, and setup starts as not complete', () => {
    const { settings } = makeSettings(null);
    expect(Object.keys(DEFAULT_SETTINGS).filter((k) => k.startsWith('nas.') || k === 'accounts.identities')).toEqual([]);
    expect(settings.get('accounts.ownerMap')).toEqual({});
    expect(settings.get('setup.complete')).toBe(false);
  });
});

describe('isPlaceholderVertexProject', () => {
  it('rejects the placeholder and accepts anything else', () => {
    expect(isPlaceholderVertexProject('your-gcp-project')).toBe(true);
    expect(isPlaceholderVertexProject('example-project')).toBe(false);
    expect(isPlaceholderVertexProject(undefined)).toBe(false);
  });
});

describe('the default Vertex project ID fallback order (spec section 6.14, item 2)', () => {
  const makeSettings = (
    file: ReturnType<typeof parsePrivateDefaults> | null,
    envFallback: { vertexProjectId?: string | null; vertexRegion?: string | null } | null,
  ) => new Settings(openDatabase(':memory:'), file, envFallback);

  it('uses the placeholder when nothing else names a project ID', () => {
    const settings = makeSettings(null, null);
    expect(settings.get('sessions.defaultProvider').env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
    expect(settings.defaultProviderSource).toBe('placeholder');
    expect(settings.hasSaved('sessions.defaultProvider')).toBe(false);
  });

  it("falls back to ACC's own environment when there is no private defaults file", () => {
    const settings = makeSettings(null, { vertexProjectId: 'from-acc-environment', vertexRegion: 'us-east5' });
    expect(settings.get('sessions.defaultProvider').env).toMatchObject({ ANTHROPIC_VERTEX_PROJECT_ID: 'from-acc-environment', CLOUD_ML_REGION: 'us-east5' });
    expect(settings.defaultProviderSource).toBe('acc-environment');
  });

  it("lets the private defaults file win over ACC's own environment", () => {
    const settings = makeSettings(parsePrivateDefaults({ vertexProjectId: 'from-private-defaults' }), { vertexProjectId: 'from-acc-environment' });
    expect(settings.get('sessions.defaultProvider').env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('from-private-defaults');
    expect(settings.defaultProviderSource).toBe('private-defaults');
  });

  it('lets a value Dave saved win over everything else', () => {
    const settings = makeSettings(parsePrivateDefaults({ vertexProjectId: 'from-private-defaults' }), { vertexProjectId: 'from-acc-environment' });
    settings.set('sessions.defaultProvider', { env: { ANTHROPIC_VERTEX_PROJECT_ID: 'dave-picked-this-project', CLOUD_ML_REGION: 'global' }, model: null });
    expect(settings.get('sessions.defaultProvider').env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('dave-picked-this-project');
    expect(settings.hasSaved('sessions.defaultProvider')).toBe(true);
  });
});
