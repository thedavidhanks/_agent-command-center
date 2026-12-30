// Records in a dev container's own Claude volume (spec section 6.15, item 3b).
// Every record here is synthetic. A fake Docker answers `ps`, `inspect`, and
// `cp`, and `cp` copies from a temp folder that stands in for the volume.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { HistoryList } from '../src/shared/history.js';
import type { Project } from '../src/shared/types.js';
import { claudeVolumeOf, containerHoldsProject, DevcontainerRecordMirror, type MirrorDocker } from '../src/server/history/devcontainer-records.js';
import type { ContainerInfo, MountInfo } from '../src/server/runtime/docker.js';
import { RuntimeClaudeStorage } from '../src/server/history/runtime-storage.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';
import { fakeSdk } from './helpers/fake-sdk.js';
import { localShell, writeRecord } from './helpers/history-fixture.js';
import { addProjects } from './helpers/add-projects.js';

const SESSION_A = 'b1b1b1b1-1111-4111-8111-111111111111';
const SESSION_B = 'b2b2b2b2-2222-4222-8222-222222222222';
const PRIVATE = 'claude-code-config-abc123';
const HANDLE: RuntimeHandle = { container: 'acc-test-demo', remoteUser: 'node', workdir: '/workspaces/demo', arch: 'x64', libc: 'glibc', kind: 'devcontainer' };

function container(over: Partial<ContainerInfo> & { mounts?: MountInfo[] } = {}): ContainerInfo {
  return {
    id: 'c1',
    name: 'laughing_test',
    image: 'vsc-demo',
    running: true,
    status: 'running',
    startedAt: '2026-12-30T00:00:00Z',
    created: '2026-12-29T00:00:00Z',
    labels: { 'devcontainer.local_folder': 'c:\\Users\\example\\workspace\\demo' },
    mounts: [{ type: 'volume', source: '/var/lib/docker/volumes/x', name: PRIVATE, destination: '/home/node/.claude', rw: true }],
    env: {},
    user: 'node',
    ...over,
  };
}

/** A fake Docker whose `cp` copies from a folder per container. */
class FakeMirrorDocker implements MirrorDocker {
  containers: ContainerInfo[] = [];
  /** The Claude folder of each container, keyed by container ID. */
  claudeDirs = new Map<string, string>();
  cpCalls: string[][] = [];
  failCp = false;

  async listIds(filters: string[]): Promise<string[]> {
    expect(filters).toEqual(['label=devcontainer.local_folder']);
    return this.containers.map((c) => c.id);
  }

  async inspectMany(ids: string[]): Promise<ContainerInfo[]> {
    return this.containers.filter((c) => ids.includes(c.id));
  }

  async raw(args: string[]) {
    this.cpCalls.push(args);
    if (args[0] !== 'cp') return { code: 1, stdout: '', stderr: 'unexpected command' };
    if (this.failCp) return { code: 1, stdout: '', stderr: 'Error response from daemon: connection reset' };
    const [, from, to] = args as [string, string, string];
    const m = /^([^:]+):(.+)\/projects\/\.$/.exec(from);
    if (!m) return { code: 1, stdout: '', stderr: `bad source ${from}` };
    const dir = this.claudeDirs.get(m[1]!);
    const src = dir ? path.join(dir, 'projects') : null;
    if (!src || !existsSync(src)) return { code: 1, stdout: '', stderr: `Error response from daemon: Could not find the file ${m[2]}/projects in container ${m[1]}` };
    cpSync(src, to, { recursive: true, preserveTimestamps: true });
    return { code: 0, stdout: '', stderr: '' };
  }
}

const project = (hostPath: string | null): Project => ({ id: 1, hostPath }) as Project;

describe('dev container Claude volumes', () => {
  it('finds the private Claude volume and skips the shared one', () => {
    expect(claudeVolumeOf(container())).toMatchObject({ volume: PRIVATE, container: 'c1', claudeDir: '/home/node/.claude' });
    const shared = container({ mounts: [{ type: 'volume', source: '', name: 'claude-code-config', destination: '/home/vscode/.claude', rw: true }] });
    expect(claudeVolumeOf(shared)).toBeNull();
    // A bind mount is not a volume that ACC copies.
    const bind = container({ mounts: [{ type: 'bind', source: 'c:\\x', name: null, destination: '/home/node/.claude', rw: true }] });
    expect(claudeVolumeOf(bind)).toBeNull();
  });

  it('uses CLAUDE_CONFIG_DIR when the volume sits at another folder', () => {
    const c = container({ env: { CLAUDE_CONFIG_DIR: '/opt/claude/' }, mounts: [{ type: 'volume', source: '', name: 'my-claude', destination: '/opt/claude', rw: true }] });
    expect(claudeVolumeOf(c)).toMatchObject({ volume: 'my-claude', claudeDir: '/opt/claude' });
  });

  it('prefers the CLAUDE_CONFIG_DIR volume over a shared volume at .claude that comes first', () => {
    const c = container({
      env: { CLAUDE_CONFIG_DIR: '/home/node/.config/claude' },
      mounts: [
        { type: 'volume', source: '', name: 'claude-code-config', destination: '/home/node/.claude', rw: true },
        { type: 'volume', source: '', name: 'private-claude', destination: '/home/node/.config/claude', rw: true },
      ],
    });
    expect(claudeVolumeOf(c)).toMatchObject({ volume: 'private-claude', claudeDir: '/home/node/.config/claude' });
  });

  it('matches the local folder label without regard to drive letter case, and for nested projects', () => {
    const c = container();
    expect(containerHoldsProject(c, 'C:\\Users\\example\\workspace\\demo')).toBe(true);
    expect(containerHoldsProject(c, 'C:\\Users\\example\\workspace\\demo\\sub')).toBe(true);
    expect(containerHoldsProject(c, 'C:\\Users\\example\\workspace\\demo-other')).toBe(false);
    expect(containerHoldsProject(container({ labels: {} }), 'C:\\Users\\example\\workspace\\demo')).toBe(false);
  });
});

describe('dev container record mirror', () => {
  let f: Fixture;
  let docker: FakeMirrorDocker;
  let clock: number;
  let mirror: DevcontainerRecordMirror;
  let claudeDir: string;

  beforeEach(() => {
    f = makeFixture();
    docker = new FakeMirrorDocker();
    claudeDir = path.join(f.root, 'private-volume');
    mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    docker.containers = [container()];
    docker.claudeDirs.set('c1', claudeDir);
    clock = 1_000_000;
    mirror = new DevcontainerRecordMirror({ docker, cacheRoot: path.join(f.root, 'cache'), minIntervalMs: 15_000, now: () => clock });
  });
  afterEach(() => f.cleanup());

  const write = (sessionId: string, when = new Date('2026-12-29T12:00:00Z')) =>
    writeRecord(path.join(claudeDir, 'projects'), '-workspaces-demo', { sessionId, cwd: '/workspaces/demo', turns: [{ user: 'hi', assistant: 'ok' }] }, when);
  const cached = () => readdirSync(path.join(f.root, 'cache', PRIVATE, 'projects', '-workspaces-demo')).sort();
  const cps = () => docker.cpCalls.filter((a) => a[0] === 'cp').length;

  it('copies the volume into the cache and keeps modification times', async () => {
    const file = write(SESSION_A);
    const roots = await mirror.refresh(project(`${HOST_ROOT}\\demo`));
    expect(roots).toEqual([path.join(f.root, 'cache', PRIVATE, 'projects')]);
    expect(cached()).toEqual([`${SESSION_A}.jsonl`]);
    const { statSync } = await import('node:fs');
    expect(statSync(path.join(roots[0]!, '-workspaces-demo', `${SESSION_A}.jsonl`)).mtimeMs).toBe(statSync(file).mtimeMs);
    expect(docker.cpCalls[0]).toEqual(['cp', 'c1:/home/node/.claude/projects/.', expect.stringContaining('.copy-')]);
  });

  it('copies a running container at most once per interval', async () => {
    write(SESSION_A);
    const p = project(`${HOST_ROOT}\\demo`);
    await mirror.refresh(p);
    write(SESSION_B);
    clock += 5_000;
    await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(1);
    expect(cached()).toEqual([`${SESSION_A}.jsonl`]);
    clock += 15_000;
    await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(2);
    expect(cached()).toEqual([SESSION_A, SESSION_B].map((s) => `${s}.jsonl`).sort());
  });

  it('lets a caller accept an older copy', async () => {
    write(SESSION_A);
    const p = project(`${HOST_ROOT}\\demo`);
    await mirror.refresh(p);
    clock += 60_000;
    await mirror.refresh(p, { wait: true, maxAgeMs: 120_000 });
    expect(cps()).toBe(1);
    clock += 60_000;
    await mirror.refresh(p, { wait: true, maxAgeMs: 120_000 });
    expect(cps()).toBe(2);
  });

  it('waits only for the first copy and refreshes an existing copy in the background', async () => {
    write(SESSION_A);
    const p = project(`${HOST_ROOT}\\demo`);
    await mirror.refresh(p);
    write(SESSION_B);
    clock += 20_000;
    // Hold the next copy until the list has returned.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realRaw = docker.raw.bind(docker);
    docker.raw = async (args: string[]) => {
      await gate;
      return realRaw(args);
    };
    const roots = await mirror.refresh(p);
    expect(roots).toHaveLength(1);
    expect(cached()).toEqual([`${SESSION_A}.jsonl`]);
    release();
    await mirror.refresh(p, { wait: true });
    expect(cached()).toEqual([SESSION_A, SESSION_B].map((s) => `${s}.jsonl`).sort());
  });

  it('copies once more after the container stops, then keeps that copy until it starts again', async () => {
    write(SESSION_A);
    const p = project(`${HOST_ROOT}\\demo`);
    await mirror.refresh(p);
    // Work done after the last copy, before the container stops.
    write(SESSION_B);
    // The container list is looked up again after one interval.
    clock += 15_000;
    // Docker keeps StartedAt when a container stops.
    docker.containers = [container({ running: false, status: 'exited' })];
    await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(2);
    expect(cached()).toEqual([SESSION_A, SESSION_B].map((s) => `${s}.jsonl`).sort());
    clock += 3_600_000;
    await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(2);
    docker.containers = [container({ running: true, startedAt: '2026-12-30T05:00:00Z' })];
    clock += 15_000;
    await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(3);
  });

  it('keeps the last good copy when a copy fails', async () => {
    write(SESSION_A);
    const p = project(`${HOST_ROOT}\\demo`);
    await mirror.refresh(p);
    docker.failCp = true;
    clock += 20_000;
    const roots = await mirror.refresh(p, { wait: true });
    expect(cps()).toBe(2);
    expect(roots).toHaveLength(1);
    expect(cached()).toEqual([`${SESSION_A}.jsonl`]);
    expect(readdirSync(path.join(f.root, 'cache', PRIVATE)).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it('finds nothing for a project without a matching dev container or host path', async () => {
    write(SESSION_A);
    expect(await mirror.refresh(project(`${HOST_ROOT}\\other`))).toEqual([]);
    expect(await mirror.refresh(project(null))).toEqual([]);
    expect(cps()).toBe(0);
  });

  it('treats a volume without a projects folder as empty', async () => {
    docker.claudeDirs.set('c1', path.join(f.root, 'empty-volume'));
    expect(await mirror.refresh(project(`${HOST_ROOT}\\demo`))).toEqual([]);
  });

  it('finds nothing without Docker', async () => {
    const off = new DevcontainerRecordMirror({ docker: null, cacheRoot: path.join(f.root, 'cache') });
    expect(await off.refresh(project(`${HOST_ROOT}\\demo`))).toEqual([]);
  });
});

describe('history list with a dev container volume', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let docker: FakeMirrorDocker;
  let claudeDir: string;
  let demoId: number;

  beforeEach(async () => {
    f = makeFixture();
    f.write('demo/CLAUDE.md', '# Demo');
    const shared = path.join(f.root, 'volume');
    mkdirSync(path.join(shared, 'projects'), { recursive: true });
    claudeDir = path.join(f.root, 'private-volume');
    mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    docker = new FakeMirrorDocker();
    docker.containers = [container({ labels: { 'devcontainer.local_folder': 'C:\\Users\\example\\workspace\\demo' } })];
    docker.claudeDirs.set('c1', claudeDir);
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: fakeSdk().queryFn,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null }),
      },
      history: {
        volumeRoot: path.join(shared, 'projects'),
        // The runtime is the dev container, so it sees the private volume as its Claude folder.
        storageFor: () => new RuntimeClaudeStorage(localShell(claudeDir)),
        devcontainerRecords: new DevcontainerRecordMirror({ docker, cacheRoot: path.join(f.root, 'cache') }),
      },
    });
    app = await buildApp(ctx);
    await addProjects(ctx, ['demo']);
    demoId = ctx.store.getByRelPath('demo')!.id;
  });

  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  it('lists conversations from the dev container own Claude volume', async () => {
    writeRecord(path.join(claudeDir, 'projects'), '-workspaces-demo', {
      sessionId: SESSION_A,
      cwd: '/workspaces/demo',
      turns: [{ user: 'from the private volume', assistant: 'ok' }],
      entrypoint: 'claude-vscode',
    });
    const res = await app.inject({ method: 'GET', url: `/api/projects/${demoId}/history` });
    expect(res.statusCode).toBe(200);
    const l = res.json() as HistoryList;
    expect(l.conversations.map((c) => [c.source, c.sessionId, c.firstPrompt])).toEqual([['container', SESSION_A, 'from the private volume']]);
  });

  it('keeps the ACC error body for an unknown project', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/projects/9999/history' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Project not found' });
  });

  it('continues such a conversation in place in the runtime', async () => {
    writeRecord(path.join(claudeDir, 'projects'), '-workspaces-demo', {
      sessionId: SESSION_A,
      cwd: '/workspaces/demo',
      turns: [{ user: 'continue me', assistant: 'ok' }],
    });
    const res = await app.inject({ method: 'POST', url: `/api/projects/${demoId}/history/continue`, payload: { source: 'container', sessionId: SESSION_A } });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { copied: boolean; runtimeRecordPath: string };
    expect(body.copied).toBe(false);
    expect(body.runtimeRecordPath).toBe(path.join(claudeDir, 'projects', '-workspaces-demo', `${SESSION_A}.jsonl`));
  });
});
