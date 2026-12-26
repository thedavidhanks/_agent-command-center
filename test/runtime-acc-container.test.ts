import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { accContainerName, mountArg, planAccContainer, type AccContainerInput } from '../src/server/runtime/acc-container.js';
import { BITBUCKET_GIT_ENV, DEFAULT_VOLUMES } from '../src/server/runtime/constants.js';
import { readDefinition, renderDefinition, validateChoice, writeDefinition, DefinitionError } from '../src/server/runtime/definitions.js';
import { hostFlavorOf } from '../src/server/paths.js';
import type { VcAccount } from '../src/server/accounts/store.js';
import { BITBUCKET, BITBUCKET_VOLUME, GH_VOLUMES, NAS, PERSONAL, WORK } from './helpers/accounts.js';

const HOST = 'c:\\Users\\example\\workspace';

function input(account: VcAccount | null, extra: Partial<AccContainerInput> = {}): AccContainerInput {
  return {
    instance: 'daily',
    project: { id: 7, slug: 'sample-notes', hostPath: `${HOST}\\sample-notes` },
    account,
    nestedRelPaths: [],
    hostUserProfile: 'C:\\Users\\example',
    hostFiles: { claudeMd: true, styleExamples: true },
    volumes: DEFAULT_VOLUMES,
    definition: renderDefinition({ slug: 'sample-notes', template: null, addons: [], baseImage: 'acc-runner:latest', volumes: DEFAULT_VOLUMES }),
    providerEnv: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'global', ANTHROPIC_MODEL: 'claude-opus-5-5' },
    image: 'acc-runner:latest',
    ...extra,
  };
}

const volumeNames = (plan: ReturnType<typeof planAccContainer>) => plan.mounts.filter((m) => m.type === 'volume' && m.source).map((m) => m.source);

describe('ACC container mounts (spec 6.4 and 6.10)', () => {
  it('gives a project only the volume of its own GitHub account', () => {
    const plan = planAccContainer(input(WORK));
    const names = volumeNames(plan);
    expect(names).toContain(GH_VOLUMES.work);
    expect(names).not.toContain(GH_VOLUMES.personal);
    expect(names).not.toContain('gh-config');
    const gh = plan.mounts.filter((m) => m.target === '/home/vscode/.config/gh');
    expect(gh).toHaveLength(1);
    expect(gh[0]!.source).toBe(GH_VOLUMES.work);
  });

  it('gives a project without an account no login volume and no commit identity', () => {
    const none = planAccContainer(input(null));
    expect(none.mounts.some((m) => m.target === '/home/vscode/.config/gh')).toBe(false);
    expect(volumeNames(none)).toEqual([DEFAULT_VOLUMES.claudeConfig, DEFAULT_VOLUMES.gcloud]);
    expect(none.env.GIT_AUTHOR_EMAIL).toBeUndefined();
    expect(none.notes.join(' ')).toMatch(/no version control account/);
  });

  it('mounts the shared volumes at the usual paths', () => {
    const plan = planAccContainer(input(WORK));
    const byTarget = Object.fromEntries(plan.mounts.map((m) => [m.target, m]));
    expect(byTarget['/home/vscode/.claude']!.source).toBe('claude-code-config');
    expect(byTarget['/home/vscode/.config/gcloud']!.source).toBe('gcloud-config');
  });

  it('mounts only the project folder at /workspaces/<slug>', () => {
    const plan = planAccContainer(input(WORK));
    const binds = plan.mounts.filter((m) => m.type === 'bind' && !m.readonly);
    expect(binds).toEqual([expect.objectContaining({ source: `${HOST}\\sample-notes`, target: '/workspaces/sample-notes' })]);
    expect(plan.workspaceFolder).toBe('/workspaces/sample-notes');
  });

  it('puts an empty volume over each nested project', () => {
    const plan = planAccContainer(input(null, { nestedRelPaths: ['chore-planner', 'trip-assistant', 'chore-planner', '../escape'] }));
    const empties = plan.mounts.filter((m) => m.type === 'volume' && m.source === null);
    expect(empties.map((m) => m.target)).toEqual(['/workspaces/sample-notes/chore-planner', '/workspaces/sample-notes/trip-assistant']);
    expect(mountArg(empties[0]!)).toBe('type=volume,target=/workspaces/sample-notes/chore-planner');
  });

  it('uses a host path for every bind source', () => {
    const plan = planAccContainer(input(WORK, { nestedRelPaths: ['inner'] }));
    const binds = plan.mounts.filter((m) => m.type === 'bind');
    expect(binds.length).toBeGreaterThanOrEqual(3);
    for (const b of binds) {
      expect(hostFlavorOf(b.source!)).toBe('win32');
      expect(b.source!.toLowerCase().startsWith('c:\\users\\example')).toBe(true);
    }
    for (let i = 0; i < plan.runArgs.length; i++) {
      if (plan.runArgs[i] === '--mount' && plan.runArgs[i + 1]!.startsWith('type=bind')) {
        expect(plan.runArgs[i + 1]).toMatch(/source=c:\\Users\\example/i);
      }
    }
  });

  it('binds the global CLAUDE.md and style-examples.md read-only, and skips missing ones', () => {
    const plan = planAccContainer(input(WORK));
    const md = plan.mounts.find((m) => m.target === '/home/vscode/.claude/CLAUDE.md')!;
    expect(md).toMatchObject({ type: 'bind', source: 'C:\\Users\\example\\.claude\\CLAUDE.md', readonly: true });
    expect(mountArg(md)).toMatch(/,readonly$/);
    const skipped = planAccContainer(input(WORK, { hostFiles: { claudeMd: false, styleExamples: true } }));
    expect(skipped.mounts.some((m) => m.target === '/home/vscode/.claude/CLAUDE.md')).toBe(false);
    expect(planAccContainer(input(WORK, { hostUserProfile: null })).mounts.filter((m) => m.type === 'bind')).toHaveLength(1);
  });

  it('works with a macOS host', () => {
    const plan = planAccContainer(
      input(PERSONAL, { project: { id: 1, slug: 'a', hostPath: '/Users/dave/workspace/a' }, hostUserProfile: '/Users/dave' }),
    );
    expect(plan.mounts.filter((m) => m.type === 'bind').map((m) => m.source)).toEqual([
      '/Users/dave/workspace/a',
      '/Users/dave/.claude/CLAUDE.md',
      '/Users/dave/.claude/style-examples.md',
    ]);
  });

  it('mounts a Bitbucket login only for a Bitbucket account, and never beside a GitHub login (Phase 8 spec section 5.2, item 1)', () => {
    const logins = (plan: ReturnType<typeof planAccContainer>) => plan.mounts.filter((m) => m.target === '/home/vscode/.config/gh' || m.target === '/home/vscode/.config/acc-bitbucket');
    const bb = planAccContainer(input(BITBUCKET));
    expect(logins(bb).map((m) => m.source)).toEqual([BITBUCKET_VOLUME]);
    expect(bb.env.GIT_CONFIG_KEY_0).toBe('credential.https://bitbucket.org.helper');
    // The add-on of older definitions no longer brings a login to another account's container.
    const old = renderDefinition({ slug: 'x', template: null, addons: ['bitbucket'], baseImage: 'b', volumes: DEFAULT_VOLUMES });
    const gh = planAccContainer(input(PERSONAL, { definition: old }));
    expect(logins(gh).map((m) => m.source)).toEqual([GH_VOLUMES.personal]);
    expect(Object.keys(gh.env).filter((k) => k.startsWith('GIT_CONFIG'))).toEqual([]);
    const nas = planAccContainer(input(NAS));
    expect(logins(nas)).toEqual([]);
    expect(nas.env.GIT_AUTHOR_EMAIL).toBe('jane@example.invalid');
    expect(nas.notes.join(' ')).toMatch(/NAS key stays in ACC/);
  });

  it('keeps git on the Bitbucket account even when an edited definition sets the same variables', () => {
    const def = { template: null, addons: [], mounts: [], env: { GIT_CONFIG_VALUE_0: 'store --file=/tmp/other' } };
    expect(planAccContainer(input(BITBUCKET, { definition: def })).env.GIT_CONFIG_VALUE_0).toBe('store --file=/home/vscode/.config/acc-bitbucket/credentials');
  });

  it('allows Salesforce for any project (Phase 8 spec section 5.4)', () => {
    const sf = renderDefinition({ slug: 'x', template: 'salesforce', addons: [], baseImage: 'b', volumes: DEFAULT_VOLUMES });
    for (const account of [PERSONAL, NAS, null]) {
      expect(planAccContainer(input(account, { definition: sf })).mounts.find((m) => m.source === 'sf-config')!.target).toBe('/home/vscode/.sf');
    }
    expect(() => validateChoice('salesforce', [])).not.toThrow();
    expect(() => validateChoice('cobol' as never, [])).toThrow(DefinitionError);
  });

  it('reads an older definition and drops its Bitbucket login mount', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acc-defs-'));
    try {
      mkdirSync(path.join(root, 'old'));
      writeFileSync(path.join(root, 'old', 'Dockerfile'), 'FROM x');
      writeFileSync(path.join(root, 'old', 'definition.json'), JSON.stringify({ template: null, addons: ['bitbucket'], mounts: [{ type: 'volume', source: 'bitbucket-config', target: '/home/vscode/.config/acc-bitbucket' }], env: { ...BITBUCKET_GIT_ENV, KEEP: '1' } }));
      expect(readDefinition(root, 'old', DEFAULT_VOLUMES)).toMatchObject({ mounts: [], env: { KEEP: '1' }, addons: ['bitbucket'] });
      expect(Object.keys(readDefinition(root, 'old', DEFAULT_VOLUMES)!.env)).toEqual(['KEEP']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('labels the container with the instance and names it by instance (spec 6.17, item 4)', () => {
    const daily = planAccContainer(input(WORK));
    expect(daily.name).toBe('acc-sample-notes');
    expect(daily.labels['acc.instance']).toBe('daily');
    expect(daily.labels['acc.kind']).toBe('acc');
    const dev = planAccContainer(input(WORK, { instance: 'dev' }));
    expect(dev.name).toBe('acc-dev-sample-notes');
    expect(dev.labels['acc.instance']).toBe('dev');
    expect(accContainerName('dev', 'x')).toBe('acc-dev-x');
  });

  it('sets the Vertex variables, the git identity, and a keep-alive command', () => {
    const plan = planAccContainer(input(WORK));
    expect(plan.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/home/vscode/.claude',
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project',
      CLOUD_ML_REGION: 'global',
      GIT_AUTHOR_EMAIL: 'jane@work.invalid',
    });
    expect(plan.runArgs.slice(-3)).toEqual(['acc-runner:latest', 'sleep', 'infinity']);
    expect(plan.runArgs).toContain('--init');
  });

  it('changes the config hash when the account changes', () => {
    expect(planAccContainer(input(WORK)).configHash).toBe(planAccContainer(input(WORK)).configHash);
    expect(planAccContainer(input(WORK)).configHash).not.toBe(planAccContainer(input(PERSONAL)).configHash);
  });

  it('quotes mount fields that hold a comma', () => {
    expect(mountArg({ type: 'bind', source: 'c:\\a,b', target: '/x', readonly: false, purpose: '' })).toBe('type=bind,"source=c:\\a,b",target=/x');
  });
});

describe('ACC container definitions (spec 6.4, items 1 to 5)', () => {
  it('renders Dockerfiles without architecture-specific downloads', () => {
    for (const template of [null, 'node', 'python', 'salesforce'] as const) {
      const def = renderDefinition({ slug: 's', template, addons: ['playwright', 'bitbucket'], baseImage: 'acc-runner:latest', volumes: DEFAULT_VOLUMES });
      expect(def.dockerfile).toMatch(/^# Generated/);
      expect(def.dockerfile).toContain('FROM acc-runner:latest');
      const steps = def.dockerfile.split('\n').filter((l) => !l.startsWith('#')).join('\n');
      expect(steps).not.toMatch(/amd64|x86_64|arm64|aarch64/);
      expect(def.dockerfile.trimEnd().endsWith('USER vscode')).toBe(true);
    }
    const pw = renderDefinition({ slug: 's', template: null, addons: ['playwright'], baseImage: 'b', volumes: DEFAULT_VOLUMES });
    expect(pw.dockerfile).toContain('playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium');
  });

  it('writes and reads a definition, and rejects bind mounts in the file', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acc-defs-'));
    try {
      const def = renderDefinition({ slug: 's', template: 'salesforce', addons: [], baseImage: 'b', volumes: DEFAULT_VOLUMES });
      const preview = writeDefinition(root, 's', def);
      expect(preview.files.map((f) => path.basename(f.path))).toEqual(['Dockerfile', 'definition.json']);
      const back = readDefinition(root, 's', DEFAULT_VOLUMES)!;
      expect(back.template).toBe('salesforce');
      expect(back.mounts).toEqual(def.mounts);
      expect(back.dockerfile).toBe(def.dockerfile);

      mkdirSync(path.join(root, 'bad'));
      writeFileSync(path.join(root, 'bad', 'Dockerfile'), 'FROM x');
      writeFileSync(
        path.join(root, 'bad', 'definition.json'),
        JSON.stringify({ mounts: [{ type: 'bind', source: 'c:\\Users\\example\\workspace\\other', target: '/x' }] }),
      );
      expect(() => readDefinition(root, 'bad', DEFAULT_VOLUMES)).toThrow(/does not allow/);
      writeFileSync(path.join(root, 'bad', 'definition.json'), JSON.stringify({ mounts: [{ type: 'volume', source: 'gh-config', target: '/x' }] }));
      expect(() => readDefinition(root, 'bad', DEFAULT_VOLUMES)).toThrow(/does not allow/);
      expect(readDefinition(root, 'missing', DEFAULT_VOLUMES)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
