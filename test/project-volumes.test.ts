// Tests for the project volumes of milestone M19. A cloned project lives in
// its own Docker volume. The fake Docker keeps each volume as a temp folder,
// runs a real git clone from a local bare repo, and runs ACC's real read
// script. No test runs docker.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLONE_SCRIPT,
  PROJECT_MOUNT,
  ProjectVolumes,
  parseReadOutput,
  projectVolumeName,
} from '../src/server/add-project/volumes.js';
import { planAccContainer } from '../src/server/runtime/acc-container.js';
import { DEFAULT_VOLUMES } from '../src/server/runtime/constants.js';
import { Docker } from '../src/server/runtime/docker.js';
import { createFakeVolumeDocker, type FakeVolumeDocker } from './helpers/fake-volume-docker.mjs';
import { makeGitFixture } from './helpers/git-fixture.js';

const URL = 'https://github.com/octo-home/demo.git';
const TOKEN = 'gho_fakeTOKENforVolumeTests0001';

let root: string;
let fake: FakeVolumeDocker;
let volumes: ProjectVolumes;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'acc-volumes-'));
  const g = makeGitFixture(root);
  const work = path.join(root, 'src-repo');
  g.initRepo(work, {
    'CLAUDE.md': '# Demo\nA demo project for the volume tests.\n',
    'README.md': '# Demo readme\n',
    '.devcontainer/devcontainer.json': '{}\n',
    'package.json': '{ "name": "demo" }\n',
  });
  const bare = path.join(root, 'bare', 'demo.git');
  g.addBareOrigin(work, bare);
  fake = createFakeVolumeDocker({ root: path.join(root, 'volumes'), sources: { [URL]: bare }, gitEnv: g.env });
  volumes = new ProjectVolumes({ docker: new Docker(fake), instance: 'dev', image: () => 'acc-runner:test', extraLabels: { 'acc.test': 'true' } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('projectVolumeName', () => {
  it('names the volume by instance and slug', () => {
    expect(projectVolumeName('daily', 'demo')).toBe('acc-project-demo');
    expect(projectVolumeName('dev', 'demo')).toBe('acc-dev-project-demo');
  });
});

describe('ProjectVolumes', () => {
  it('creates a volume with ACC labels', async () => {
    await volumes.create('acc-dev-project-demo', 7);
    expect(fake.volumes.get('acc-dev-project-demo')!.labels).toEqual({
      'acc.kind': 'project-volume',
      'acc.instance': 'dev',
      'acc.project-id': '7',
      'acc.test': 'true',
    });
    expect(await volumes.exists('acc-dev-project-demo')).toBe(true);
    expect(await volumes.exists('acc-dev-project-other')).toBe(false);
  });

  it('builds clone arguments with -- before the URL and no secret', () => {
    const args = volumes.cloneArgs('acc-dev-project-demo', 7, URL, 'token');
    expect(args).toContain('--rm');
    expect(args).toContain(`type=volume,source=acc-dev-project-demo,target=${PROJECT_MOUNT}`);
    expect(args.filter((a) => a.startsWith('type=')).length).toBe(1);
    expect(args.slice(-4)).toEqual(['acc-clone', PROJECT_MOUNT, URL, 'token']);
    expect(CLONE_SCRIPT).toContain('clone --no-recurse-submodules -- "$URL" "$P"');
    expect(CLONE_SCRIPT).toContain('GIT_ALLOW_PROTOCOL=https:ssh');
    expect(CLONE_SCRIPT).toContain('core.hooksPath=/dev/null');
    expect(args.join(' ')).not.toContain(TOKEN);
  });

  it('clones with the token on stdin only and reads the facts back', async () => {
    await volumes.create('acc-dev-project-demo', 7);
    await volumes.clone('acc-dev-project-demo', 7, URL, { kind: 'token', username: 'x-access-token', token: TOKEN });
    const clone = fake.calls.find((c) => c.args.includes('acc.kind=project-clone'))!;
    expect(clone.stdin).toBe(`x-access-token\n${TOKEN}\n`);
    for (const c of fake.calls) expect(c.args.join('\u0000')).not.toContain(TOKEN);
    expect(fake.list('acc-dev-project-demo')).toEqual(expect.arrayContaining(['CLAUDE.md', 'README.md', '.devcontainer', '.git']));

    const facts = (await volumes.read('acc-dev-project-demo', 7, 200))!;
    expect(facts).toMatchObject({ hasClaudeFiles: true, hasGit: true, hasDevcontainer: true });
    expect(facts.gitRemote).toContain('demo.git');
    expect(facts.files.map((f) => f.name)).toEqual(['CLAUDE.md', 'README.md', 'package.json']);
    expect(facts.files[0]!.text).toContain('A demo project for the volume tests.');
    const read = fake.calls.find((c) => c.args.includes('acc.kind=project-read'))!;
    expect(read.args).toContain('none');
    expect(read.args).toContain(`type=volume,source=acc-dev-project-demo,target=${PROJECT_MOUNT},readonly`);
  });

  it('passes an SSH key on stdin and sends nothing for a public clone', async () => {
    await volumes.create('acc-dev-project-demo', 7);
    await volumes.clone('acc-dev-project-demo', 7, URL, { kind: 'none' });
    expect(fake.calls.find((c) => c.args.includes('acc.kind=project-clone'))!.stdin).toBe('');
    await volumes.create('acc-dev-project-two', 8);
    await volumes.clone('acc-dev-project-two', 8, URL, {
      kind: 'ssh-key',
      privateKey: '-----BEGIN FAKE KEY-----\nabc\n-----END FAKE KEY-----',
      knownHostsLine: 'example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAFAKEKEY',
    });
    const second = fake.calls.filter((c) => c.args.includes('acc.kind=project-clone'))[1]!;
    expect(second.stdin).toBe('example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAFAKEKEY\n-----BEGIN FAKE KEY-----\nabc\n-----END FAKE KEY-----\n');
    expect(second.args[second.args.length - 1]).toBe('ssh-key');
  });

  it('reports a failed clone in a sentence', async () => {
    await volumes.create('acc-dev-project-demo', 7);
    await expect(volumes.clone('acc-dev-project-demo', 7, 'https://github.com/octo-home/missing.git', { kind: 'none' })).rejects.toThrow(/git clone failed.*not found/);
  });

  it('reads null for a missing volume', async () => {
    expect(await volumes.read('acc-dev-project-none', 7)).toBeNull();
  });

  it('removes only a volume with its own labels', async () => {
    await volumes.create('acc-dev-project-demo', 7);
    await expect(volumes.remove('acc-dev-project-demo', 8)).rejects.toThrow(/leaves it alone/);
    expect(fake.volumes.has('acc-dev-project-demo')).toBe(true);
    fake.addForeignVolume('acc-dev-project-foreign', { 'com.example': 'x' });
    await expect(volumes.remove('acc-dev-project-foreign', 9)).rejects.toThrow(/leaves it alone/);
    expect(fake.volumes.has('acc-dev-project-foreign')).toBe(true);
    await volumes.remove('acc-dev-project-demo', 7);
    expect(fake.volumes.has('acc-dev-project-demo')).toBe(false);
    // A volume that is already gone is fine.
    await volumes.remove('acc-dev-project-demo', 7);
  });
});

describe('parseReadOutput', () => {
  it('parses facts and files', () => {
    const out = [
      '@@ACC-FACTS@@',
      'claude=1',
      'git=1',
      'remote=https://user:tok@github.com/octo-home/demo.git',
      '@@ACC-FILE@@ CLAUDE.md',
      '# Demo',
      'line two',
      '@@ACC-FILE@@ package.json',
      '{}',
      '@@ACC-END@@',
      '',
    ].join('\n');
    expect(parseReadOutput(out)).toEqual({
      hasClaudeFiles: true,
      hasGit: true,
      hasDevcontainer: false,
      gitRemote: 'https://github.com/octo-home/demo.git',
      files: [
        { name: 'CLAUDE.md', text: '# Demo\nline two' },
        { name: 'package.json', text: '{}' },
      ],
    });
  });

  it('returns null for an empty or missing folder', () => {
    expect(parseReadOutput('@@ACC-NO-FOLDER@@\n')).toBeNull();
    expect(parseReadOutput('')).toBeNull();
  });
});

describe('planAccContainer for a volume project', () => {
  it('mounts only the project volume and the account login volume', () => {
    const plan = planAccContainer({
      instance: 'dev',
      project: { id: 3, slug: 'demo', hostPath: null, volumeName: 'acc-dev-project-demo', account: 'personal' },
      nestedRelPaths: [],
      hostUserProfile: null,
      hostFiles: { claudeMd: false, styleExamples: false },
      volumes: DEFAULT_VOLUMES,
      identities: { personal: { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.com' }, work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.example' } },
      definition: { template: null, addons: [], mounts: [], env: {} },
      providerEnv: {},
      image: 'acc-runner:test',
    });
    expect(plan.workspaceFolder).toBe('/workspaces/demo');
    expect(plan.mounts.filter((m) => m.type === 'bind')).toEqual([]);
    expect(plan.mounts[0]).toMatchObject({ type: 'volume', source: 'acc-dev-project-demo', target: '/workspaces/demo', purpose: 'project volume' });
    const sources = plan.mounts.map((m) => m.source);
    expect(sources).toContain(DEFAULT_VOLUMES.ghPersonal);
    expect(sources).not.toContain(DEFAULT_VOLUMES.ghWork);
    expect(sources).not.toContain(DEFAULT_VOLUMES.ghShared);
    expect(sources.filter((s) => s?.includes('project-'))).toEqual(['acc-dev-project-demo']);
  });

  it('refuses a project with neither a folder nor a volume', () => {
    expect(() =>
      planAccContainer({
        instance: 'dev',
        project: { id: 3, slug: 'demo', hostPath: null, volumeName: null, account: 'none' },
        nestedRelPaths: [],
        hostUserProfile: null,
        hostFiles: { claudeMd: false, styleExamples: false },
        volumes: DEFAULT_VOLUMES,
        identities: { personal: { login: 'octo-personal', name: 'Jane Example', email: 'jane@example.com' }, work: { login: 'octo-work', name: 'Jane Example', email: 'jane@work.example' } },
        definition: { template: null, addons: [], mounts: [], env: {} },
        providerEnv: {},
        image: 'acc-runner:test',
      }),
    ).toThrow(/neither/);
  });
});
