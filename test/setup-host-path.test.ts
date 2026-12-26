// Host path detection and its proof (Phase 8 spec section 4.3, step 0, item 2).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Docker } from '../src/server/runtime/docker.js';
import { compareSnapshots, containerIdFromMountInfo, hostPathFromMountSource, HostPathFinder, localSnapshot, mountHolding, parseProof, PROOF_SCRIPT } from '../src/server/setup/host-path.js';
import { FakeDocker } from './helpers/fake-setup.js';

describe('hostPathFromMountSource', () => {
  it.each([
    ['c:\\Users\\example\\workspace\\_agent-command-center/..', 'c:\\Users\\example\\workspace'],
    ['C:\\Users\\example\\workspace', 'C:\\Users\\example\\workspace'],
    ['/run/desktop/mnt/host/c/Users/example/workspace/_acc/..', 'c:\\Users\\example\\workspace'],
    ['/host_mnt/c/Users/example/workspace', 'c:\\Users\\example\\workspace'],
    ['/host_mnt/Users/example/workspace/_acc/..', '/Users/example/workspace'],
    ['/Users/example/workspace/_acc/..', '/Users/example/workspace'],
    ['/home/example/workspace/', '/home/example/workspace'],
  ])('turns %s into %s', (source, want) => {
    expect(hostPathFromMountSource(source)).toBe(want);
  });
});

describe('mountHolding', () => {
  const m = (destination: string) => ({ type: 'bind', source: '/x', name: null, destination, rw: true });
  it('picks the closest mount and keeps the rest of the path', () => {
    const r = mountHolding([m('/'), m('/workspace'), m('/workspace-other')], '/workspace/a/b');
    expect(r?.mount.destination).toBe('/workspace');
    expect(r?.rel).toBe('a/b');
    expect(mountHolding([m('/workspace')], '/workspace')?.rel).toBe('');
    expect(mountHolding([m('/workspace')], '/data')).toBeNull();
  });
});

it('reads the container ID from the mount table', () => {
  const id = 'ab'.repeat(32);
  expect(containerIdFromMountInfo(`230 218 254:1 /docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/vda1 rw\n`)).toBe(id);
  expect(containerIdFromMountInfo('229 218 0:46 / /workspace rw')).toBeNull();
});

describe('the proof', () => {
  let root: string;
  let ws: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'acc-host-path-'));
    ws = path.join(root, 'ws');
    mkdirSync(path.join(ws, 'alpha'), { recursive: true });
    writeFileSync(path.join(ws, 'a file | with\nodd name'), 'x');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const list = (dir: string) => parseProof(execFileSync('sh', ['-c', PROOF_SCRIPT.replace('/acc-host-path-check', `'${dir}'`)], { encoding: 'utf8' }));

  it('matches the same folder, and not an exact copy of it', async () => {
    expect(compareSnapshots(localSnapshot(ws), list(ws), localSnapshot(ws))).toBe(3);
    await new Promise((r) => setTimeout(r, 1100));
    const copy = path.join(root, 'copy');
    cpSync(ws, copy, { recursive: true, preserveTimestamps: true });
    expect(compareSnapshots(localSnapshot(ws), list(copy), localSnapshot(ws))).toBeNull();
  });

  it('leaves out an entry that changed while the container ran, and refuses an unknown one', () => {
    const before = new Map([['.', 'd|1|1|'], ['a', 'f|1|1|1']]);
    const after = new Map([['.', 'd|1|1|'], ['a', 'f|2|2|2']]);
    expect(compareSnapshots(before, new Map([['.', 'd|1|1|'], ['a', 'f|9|9|9']]), after)).toBe(1);
    expect(compareSnapshots(before, new Map([['.', 'd|1|1|'], ['a', 'f|1|1|1'], ['b', 'f|1|1|1']]), after)).toBeNull();
    expect(compareSnapshots(before, new Map(), after)).toBeNull();
  });

  describe('HostPathFinder', () => {
    let docker: FakeDocker;
    const finder = (selfRefs = ['self']) =>
      new HostPathFinder({ docker: new Docker(docker), instance: 'dev', workspaceDir: ws, fallbackImage: () => 'acc-runner:latest', selfRefs: () => selfRefs, extraLabels: { 'acc.test': 'true' }, retryMs: 1 });
    beforeEach(() => {
      docker = new FakeDocker({ '/Users/example/ws': ws, 'c:\\Users\\example\\ws': ws, '/Users/example/other': root });
      docker.mount = { Type: 'bind', Source: '/host_mnt/Users/example/ws/_acc/..', Destination: ws, RW: true };
    });

    it('detects the source of the workspace mount and proves it', async () => {
      const r = await finder().find(null, null);
      expect(r).toMatchObject({ ok: true, hostPath: '/Users/example/ws', source: 'detected' });
      const run = docker.runs[0]!;
      for (const pair of ['--network none', '--pull never', '--cap-drop ALL', '--label acc.test=true']) expect(run.join(' ')).toContain(pair);
      expect(run).toContain('--rm');
      expect(run).toContain('--read-only');
      expect(run.find((a) => a.startsWith('type=bind'))).toBe('type=bind,source=/Users/example/ws,target=/acc-host-path-check,readonly');
      expect(docker.calls.at(-1)).toEqual(['rm', '-f', run[run.indexOf('--name') + 1]]);
    });

    it('detects a Windows path', async () => {
      docker.mount!.Source = 'c:\\Users\\example\\ws\\_acc/..';
      expect((await finder().find(null, null)).hostPath).toBe('c:\\Users\\example\\ws');
    });

    it('detects a workspace that lies below the mount', async () => {
      docker.mount = { Type: 'bind', Source: '/Users/example', Destination: root, RW: true };
      expect((await finder().find(null, null)).hostPath).toBe('/Users/example/ws');
    });

    it('tries the next name when Docker does not know the first', async () => {
      expect((await finder(['gone', 'self']).find(null, null)).ok).toBe(true);
    });

    it('uses the tag when the ID of its own image is gone, then the acc-runner image', async () => {
      docker.images = new Set(['acc:tag']);
      expect((await finder().find(null, null)).ok).toBe(true);
      expect(docker.runs[0]).toContain('acc:tag');
      docker.images = new Set(['acc-runner:latest']);
      await finder().find(null, null);
      expect(docker.runs[1]).toContain('acc-runner:latest');
      docker.images = new Set();
      expect(await finder().find(null, null)).toMatchObject({ ok: false, disproven: false, message: expect.stringMatching(/no image/) });
    });

    it('prefers HOST_WORKSPACE_DIR and does not fall back when it is wrong', async () => {
      expect(await finder().find('/Users/example/ws/x/..', null)).toMatchObject({ ok: true, source: 'environment', hostPath: '/Users/example/ws' });
      docker.runs.length = 0;
      const bad = await finder().find('/Users/example/other', null);
      expect(bad).toMatchObject({ ok: false, disproven: true });
      expect(bad.fix).toMatch(/HOST_WORKSPACE_DIR names the wrong folder/);
      expect(docker.runs).toHaveLength(3);
      expect(await finder().find('/nowhere', null)).toMatchObject({ ok: false, message: expect.stringMatching(/could not mount/) });
    });

    it('keeps a stored path as the last choice', async () => {
      docker.images = new Set(['acc-runner:latest']);
      expect(await finder(['gone']).find(null, '/Users/example/ws')).toMatchObject({ ok: true, source: 'stored' });
      expect(await finder(['gone']).find(null, null)).toMatchObject({ ok: false, message: expect.stringMatching(/own container/), fix: expect.stringMatching(/HOST_WORKSPACE_DIR/) });
    });

    it('says when the workspace is a volume, and when Docker fails', async () => {
      docker.mount = { Type: 'volume', Name: 'v', Source: '/var/lib/docker/volumes/v/_data', Destination: ws, RW: true };
      expect((await finder().find(null, null)).message).toMatch(/Docker volume/);
      docker.down = true;
      expect(await finder().find(null, '/Users/example/ws')).toMatchObject({ ok: false, disproven: false, message: expect.stringMatching(/Cannot connect/) });
    });

    it('quotes a path with a comma', () => {
      expect(finder().proofArgs('n', '/a,b', 'i')).toContain('type=bind,"source=/a,b",target=/acc-host-path-check,readonly');
    });
  });
});
