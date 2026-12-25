import { describe, expect, it } from 'vitest';
import { evaluateCapability, findExposedProjects, type CapabilityFacts } from '../src/server/runtime/capability.js';
import { DEFAULT_VOLUMES, gitSupportsRelativeWorktrees } from '../src/server/runtime/constants.js';
import { renderDefinition } from '../src/server/runtime/definitions.js';
import type { MountInfo } from '../src/server/runtime/docker.js';
import { archFromMachine, parseProbe, type ProbeFacts } from '../src/server/runtime/probe.js';
import type { CapabilityItemId } from '../src/shared/runtime.js';
import { BITBUCKET_VOLUME, GH_VOLUMES, WORK } from './helpers/accounts.js';

const vol = (name: string, destination: string): MountInfo => ({ type: 'volume', source: `/var/lib/docker/volumes/${name}/_data`, name, destination, rw: true });
const bind = (source: string, destination: string): MountInfo => ({ type: 'bind', source, name: null, destination, rw: true });

const goodProbe: ProbeFacts = {
  machine: 'x86_64',
  arch: 'x64',
  libc: 'glibc',
  home: '/home/vscode',
  gitVersion: '2.56.1',
  tools: { git: true, gh: true, node: true, python3: true, sf: false, gcloud: true, npx: true },
  pythonFull: false,
  playwrightBrowser: false,
  ghLogins: { 'octo-work': true, 'octo-personal': false },
};

function facts(p: Partial<CapabilityFacts> = {}): CapabilityFacts {
  return {
    containerName: 'c',
    remoteUser: 'vscode',
    probe: goodProbe,
    mounts: [
      bind('c:\\Users\\example\\workspace\\proj', '/workspaces/proj'),
      vol('claude-code-config', '/home/vscode/.claude'),
      vol('gcloud-config', '/home/vscode/.config/gcloud'),
      vol(GH_VOLUMES.work, '/home/vscode/.config/gh'),
    ],
    env: {},
    account: WORK,
    volumes: DEFAULT_VOLUMES,
    loginVolumes: [GH_VOLUMES.personal, GH_VOLUMES.work, BITBUCKET_VOLUME],
    accDefinition: null,
    containerClaudeMd: '# rules\n',
    hostClaudeMd: '# rules\r\n',
    exposedProjects: [],
    checkedAt: '2026-12-23T00:00:00Z',
    ...p,
  };
}

const status = (f: CapabilityFacts, id: CapabilityItemId) => evaluateCapability(f).items.find((i) => i.id === id)!;

describe('capability check (spec 6.4, five items plus two warnings)', () => {
  it('passes a container that has everything', () => {
    const r = evaluateCapability(facts());
    expect(r.overall).toBe('pass');
    expect(r.items.map((i) => i.id)).toEqual(['platform', 'claude-config', 'gcloud', 'github', 'acc-tools', 'global-claude-md', 'nested-projects']);
    for (const i of r.items) expect(i.reason).toMatch(/\.$/);
  });

  it('item 1 fails an unknown architecture', () => {
    expect(status(facts({ probe: { ...goodProbe, machine: 'riscv64', arch: null } }), 'platform').status).toBe('fail');
  });

  it('item 2 fails a home other than /home/vscode, a missing mount, and a different volume', () => {
    const node = facts({ remoteUser: 'node', probe: { ...goodProbe, home: '/home/node' } });
    expect(status(node, 'claude-config')).toMatchObject({ status: 'fail' });
    expect(status(node, 'claude-config').reason).toMatch(/\/home\/node/);
    const missing = facts({ mounts: [vol('gcloud-config', '/home/vscode/.config/gcloud')] });
    expect(status(missing, 'claude-config').status).toBe('fail');
    const other = facts({ mounts: [vol('platform-claude-config', '/home/vscode/.claude')] });
    expect(status(other, 'claude-config').reason).toMatch(/platform-claude-config/);
  });

  it('item 3 passes gcloud-config, warns on another volume, and fails without one', () => {
    expect(status(facts(), 'gcloud').status).toBe('pass');
    expect(status(facts({ mounts: [vol('gcloud-config-abc', '/home/vscode/.config/gcloud')] }), 'gcloud').status).toBe('warn');
    expect(status(facts({ mounts: [] }), 'gcloud').status).toBe('fail');
    expect(status(facts({ env: { CLOUDSDK_CONFIG: '/g' }, mounts: [vol('gcloud-config', '/g')] }), 'gcloud').status).toBe('pass');
  });

  it('item 4 checks the GitHub CLI, the login, and warns when another login is present', () => {
    expect(status(facts(), 'github').status).toBe('pass');
    expect(status(facts({ probe: { ...goodProbe, tools: { ...goodProbe.tools, gh: false } } }), 'github').status).toBe('fail');
    expect(status(facts({ probe: { ...goodProbe, ghLogins: {} } }), 'github').status).toBe('fail');
    const both = facts({ probe: { ...goodProbe, ghLogins: { 'octo-work': true, 'octo-personal': true } } });
    expect(status(both, 'github')).toMatchObject({ status: 'warn' });
    expect(status(both, 'github').reason).toMatch(/the GitHub login octo-personal besides octo-work/);
    const shared = facts({ mounts: [vol('gh-config', '/home/vscode/.config/gh')] });
    expect(status(shared, 'github').status).toBe('warn');
    const clean = facts().mounts.filter((m) => m.name !== GH_VOLUMES.work);
    expect(status(facts({ account: null, mounts: clean, probe: { ...goodProbe, ghLogins: {} } }), 'github').status).toBe('pass');
    // The volume of another account counts even when gh reads no login from it.
    expect(status(facts({ account: null, probe: { ...goodProbe, ghLogins: {} } }), 'github').status).toBe('warn');
    expect(status(facts({ account: null }), 'github').status).toBe('warn');
    const foreign = facts({ mounts: [...facts().mounts, vol(BITBUCKET_VOLUME, '/home/vscode/.config/acc-bitbucket')] });
    expect(status(foreign, 'github')).toMatchObject({ status: 'warn' });
    expect(status(foreign, 'github').reason).toContain(BITBUCKET_VOLUME);
  });

  it("item 5 requires the ACC container's tools and login volumes", () => {
    const sf = renderDefinition({ slug: 's', template: 'salesforce', addons: ['playwright'], baseImage: 'b', volumes: DEFAULT_VOLUMES });
    const r = status(facts({ accDefinition: sf }), 'acc-tools');
    expect(r.status).toBe('fail');
    expect(r.reason).toMatch(/sf CLI/);
    expect(r.reason).toMatch(/Playwright/);
    expect(r.reason).toMatch(/sf-config/);
    const ok = facts({
      accDefinition: sf,
      probe: { ...goodProbe, tools: { ...goodProbe.tools, sf: true }, playwrightBrowser: true },
      mounts: [...facts().mounts, vol('sf-config', '/home/vscode/.sf')],
    });
    expect(status(ok, 'acc-tools').status).toBe('pass');
  });

  it('warns when the global CLAUDE.md differs or is missing (spec 6.4, item 8)', () => {
    expect(status(facts(), 'global-claude-md').status).toBe('pass');
    expect(status(facts({ containerClaudeMd: 'old' }), 'global-claude-md').status).toBe('warn');
    expect(status(facts({ containerClaudeMd: null }), 'global-claude-md').status).toBe('warn');
    expect(status(facts({ hostClaudeMd: null }), 'global-claude-md').status).toBe('warn');
  });

  it('warns and names exposed project folders', () => {
    const r = status(facts({ exposedProjects: ['sample-notes/chore-planner'] }), 'nested-projects');
    expect(r.status).toBe('warn');
    expect(r.reason).toContain('sample-notes/chore-planner');
    expect(evaluateCapability(facts({ exposedProjects: ['x'] })).overall).toBe('warn');
  });
});

describe('exposed projects', () => {
  const others = [
    { relPath: 'sample-notes/chore-planner', hostPath: 'c:\\w\\sample-notes\\chore-planner' },
    { relPath: 'sample-notes/diet', hostPath: 'c:\\w\\sample-notes\\diet' },
    { relPath: 'sample-notes', hostPath: 'c:\\w\\sample-notes' },
    { relPath: 'other', hostPath: 'c:\\w\\other' },
  ];

  it('lists nested projects that no deeper mount hides', () => {
    const mounts = [bind('C:/w/sample-notes', '/workspaces/sample-notes'), vol('anon', '/workspaces/sample-notes/diet')];
    expect(findExposedProjects(mounts, 'c:\\w\\sample-notes', others)).toEqual(['sample-notes/chore-planner']);
  });

  it('lists siblings when a parent folder is mounted, but never the project or its parents', () => {
    const mounts = [bind('c:\\w', '/workspace')];
    expect(findExposedProjects(mounts, 'c:\\w\\sample-notes\\diet', others)).toEqual(['other', 'sample-notes/chore-planner']);
  });
});

describe('probe output', () => {
  it('parses the facts', () => {
    const p = parseProbe(
      ['arch=aarch64', 'libc=musl', 'home=/home/vscode', 'git=git version 2.39.5', 'tool.gh=1', 'tool.sf=0', 'python.full=1', 'playwright=0', 'ghlogin.octo-work=1', 'probe=done'].join('\n'),
    );
    expect(p).toMatchObject({ arch: 'arm64', libc: 'musl', gitVersion: '2.39.5', pythonFull: true, playwrightBrowser: false });
    expect(p.tools).toEqual({ gh: true, sf: false });
    expect(p.ghLogins).toEqual({ 'octo-work': true });
    expect(() => parseProbe('arch=x86_64')).toThrow();
    expect(archFromMachine('x86_64')).toBe('x64');
    expect(archFromMachine('armv7l')).toBeNull();
  });

  it('knows which git versions support relative worktrees (spec 6.13)', () => {
    expect(gitSupportsRelativeWorktrees('2.48.0')).toBe(true);
    expect(gitSupportsRelativeWorktrees('2.56.1')).toBe(true);
    expect(gitSupportsRelativeWorktrees('2.39.5')).toBe(false);
    expect(gitSupportsRelativeWorktrees(null)).toBe(false);
  });
});
