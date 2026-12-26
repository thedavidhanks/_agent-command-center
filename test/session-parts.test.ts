import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { spawn } from 'node:child_process';
import { BinaryDelivery, locateBinary, platformFor, readSdkManifest } from '../src/server/sessions/binary.js';
import type { DockerClient, ExecOptions, ExecResult } from '../src/server/sessions/docker.js';
import { buildSessionEnv, redactEnv, resolveModelAlias, type SessionEnvInput } from '../src/server/sessions/environment.js';
import { parseProviderJson } from '../src/server/providers/store.js';
import { AsyncQueue } from '../src/server/sessions/message-queue.js';
import { parseRepoState } from '../src/server/sessions/repo-state.js';
import { adaptRuntimeHandle, adaptRuntimeManager, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { createDockerSpawner, SDK_ADDED_ENV } from '../src/server/sessions/spawn.js';
import { runtimeCwd } from '../src/server/sessions/manager.js';
import { buildSystemPromptAppend } from '../src/server/sessions/system-prompt.js';
import { BITBUCKET, WORK } from './helpers/accounts.js';

const HANDLE: RuntimeHandle = { container: 'c1', remoteUser: 'node', workdir: '/workspaces/demo', arch: 'x64', libc: 'glibc' };

class FakeDocker implements DockerClient {
  calls: Array<{ container: string; command: string[]; opts?: ExecOptions }> = [];
  copies: Array<[string, string, string]> = [];
  constructor(private readonly answer: (command: string[]) => ExecResult = () => ({ code: 0, stdout: '', stderr: '' })) {}
  async exec(container: string, command: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ container, command, opts });
    return this.answer(command);
  }
  async cp(source: string, container: string, dest: string): Promise<void> {
    this.copies.push([source, container, dest]);
  }
}

describe('AsyncQueue', () => {
  it('delivers items in order and ends', async () => {
    const q = new AsyncQueue<number>();
    q.push(1);
    const it = q[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 1, done: false });
    const waiting = it.next();
    q.push(2);
    expect(await waiting).toEqual({ value: 2, done: false });
    const last = it.next();
    q.end();
    expect(await last).toEqual({ value: undefined, done: true });
    expect(() => q.push(3)).toThrow();
  });
});

describe('buildSessionEnv', () => {
  const base: SessionEnvInput = {
    handle: HANDLE,
    projectProvider: { kind: 'own', env: {}, model: null },
    defaultProvider: { env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project', CLOUD_ML_REGION: 'global' }, model: null },
    ownFiles: null,
    models: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5' },
    subagentModel: 'sonnet',
    account: WORK,
    ghToken: 'tok',
  };

  it('uses the default Vertex provider in an ACC container with no own setup named', () => {
    const r = buildSessionEnv(base);
    expect(r.providerSource).toBe('default');
    expect(r.forcedEnv).toEqual({});
    expect(r.env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'your-gcp-project',
      CLOUD_ML_REGION: 'global',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5-6',
      ACC_MANAGED: '1',
      GH_TOKEN: 'tok',
      GIT_COMMITTER_EMAIL: 'jane@work.invalid',
    });
  });

  it('lets a repo dev container keep its own provider but still passes the model rules', () => {
    const r = buildSessionEnv({
      ...base,
      handle: { ...HANDLE, kind: 'devcontainer', inheritedEnv: { CLOUD_ML_REGION: 'us-east5', ANTHROPIC_MODEL: 'claude-x', OTHER: 'no' } },
      ownFiles: { named: true, nonVertex: false, env: { CLOUD_ML_REGION: 'us-east5', ANTHROPIC_MODEL: 'claude-x' }, model: 'claude-x' },
    });
    expect(r.providerSource).toBe('container');
    expect(r.forcedEnv).toEqual({});
    expect(r.env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(r.env.CLOUD_ML_REGION).toBe('us-east5');
    expect(r.env.OTHER).toBeUndefined();
    expect(r.providerModel).toBe('claude-x');
    expect(r.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5');
  });

  it('falls back to the default provider when a repo dev container names no provider', () => {
    const r = buildSessionEnv({ ...base, handle: { ...HANDLE, kind: 'devcontainer' }, ownFiles: { named: false, nonVertex: false, env: {}, model: null } });
    expect(r.providerSource).toBe('default');
    expect(r.env.CLAUDE_CODE_USE_VERTEX).toBe('1');
    expect(r.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
  });

  it('uses an ACC container project\u2019s own Claude settings when they name a provider', () => {
    const r = buildSessionEnv({ ...base, ownFiles: { named: true, nonVertex: false, env: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-project' }, model: 'claude-x' } });
    expect(r.providerSource).toBe('project-files');
    expect(r.providerModel).toBe('claude-x');
    expect(r.forcedEnv).toEqual({});
    // ACC forces nothing of its own, trusting the project's own settings.json to win through settingSources.
    expect(r.env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
  });

  it('forces the default provider over the project\u2019s own files, and puts it in forcedEnv too', () => {
    const r = buildSessionEnv({
      ...base,
      handle: { ...HANDLE, kind: 'devcontainer', inheritedEnv: { ANTHROPIC_VERTEX_PROJECT_ID: 'other-project' } },
      projectProvider: { kind: 'default', env: {}, model: null },
    });
    expect(r.providerSource).toBe('default-forced');
    expect(r.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
    expect(r.forcedEnv.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
  });

  it('prefers a custom project provider, merged over the default\u2019s env for a field it leaves out', () => {
    const provider = parseProviderJson('{"kind":"vertex","env":{"CLAUDE_CODE_USE_VERTEX":"1","CLOUD_ML_REGION":"europe-west1","bad key":"x"},"model":"claude-sonnet-5-6"}');
    const r = buildSessionEnv({ ...base, handle: { ...HANDLE, kind: 'devcontainer' }, projectProvider: provider });
    expect(r.providerSource).toBe('project');
    expect(r.env.CLOUD_ML_REGION).toBe('europe-west1');
    // The custom provider leaves out the project ID, so the default's wins instead of being dropped (bug fix).
    expect(r.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
    expect(r.forcedEnv.ANTHROPIC_VERTEX_PROJECT_ID).toBe('your-gcp-project');
    expect(r.env['bad key']).toBeUndefined();
    expect(r.providerModel).toBe('claude-sonnet-5-6');
    expect(parseProviderJson('not json')).toEqual({ kind: 'own', env: {}, model: null });
  });

  it('gives a project with no account no token and no identity', () => {
    const r = buildSessionEnv({ ...base, account: null });
    expect(r.env.GH_TOKEN).toBeUndefined();
    expect(r.env.GIT_AUTHOR_NAME).toBeUndefined();
  });

  it('gives a Bitbucket project its commit identity and never a GitHub token', () => {
    const r = buildSessionEnv({ ...base, account: BITBUCKET });
    expect(r.env.GH_TOKEN).toBeUndefined();
    expect(r.env.GIT_AUTHOR_EMAIL).toBe('jane@work.invalid');
  });

  it('resolves model aliases and redacts secrets', () => {
    expect(resolveModelAlias('Haiku', base.models)).toBe('claude-haiku-4-5');
    expect(resolveModelAlias('claude-fable-5', base.models)).toBe('claude-fable-5');
    expect(redactEnv({ GH_TOKEN: 'x', ACC_MANAGED: '1', MY_API_KEY: 'y' })).toEqual({ GH_TOKEN: '<redacted>', ACC_MANAGED: '1', MY_API_KEY: '<redacted>' });
  });
});

describe('createDockerSpawner', () => {
  const fakeSpawn = () => {
    const seen: { args: string[]; env: Record<string, string> }[] = [];
    const fn = ((_cmd: string, args: string[], opts: { env: Record<string, string> }) => {
      seen.push({ args, env: opts.env });
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.killed = false;
      child.kill = () => true;
      return child;
    }) as unknown as typeof spawn;
    return { fn, seen };
  };

  it('passes only allowed variables, by name, and kills the inner process', async () => {
    const docker = new FakeDocker();
    const { fn, seen } = fakeSpawn();
    const s = createDockerSpawner({ handle: HANDLE, binPath: '/tmp/acc/claude-2.1.357', allowedEnv: ['ACC_MANAGED', 'GH_TOKEN'], processId: 'conv-1', docker, spawnFn: fn });
    const ac = new AbortController();
    const proc = s.spawn({
      command: '/local/claude',
      args: ['--output-format', 'stream-json'],
      cwd: '/workspaces/demo/sub',
      env: { ACC_MANAGED: '1', GH_TOKEN: 'secret-token', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', PATH: '/usr/bin', LEAK_ME: 'x' },
      signal: ac.signal,
    });
    const { args, env } = seen[0]!;
    expect(args.slice(0, 7)).toEqual(['exec', '-i', '-u', 'node', '-w', '/workspaces/demo/sub', '-e']);
    expect(args).toContain('GH_TOKEN');
    expect(args).toContain('CLAUDE_CODE_ENTRYPOINT');
    expect(args).not.toContain('LEAK_ME');
    expect(args).not.toContain('PATH');
    expect(args.join(' ')).not.toContain('secret-token');
    const c = args.indexOf('c1');
    expect(args.slice(c + 1, c + 3)).toEqual(['sh', '-c']);
    expect(args[c + 3]).toContain('/tmp/acc/pids/conv-1');
    expect(args.slice(c + 4)).toEqual(['/tmp/acc/claude-2.1.357', '--output-format', 'stream-json']);
    expect(env.GH_TOKEN).toBe('secret-token');
    expect(env.LEAK_ME).toBeUndefined();
    expect(SDK_ADDED_ENV).toContain('CLAUDE_CODE_ENTRYPOINT');

    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 10));
    const kill = docker.calls.find((x) => x.command.join(' ').includes('kill'))!;
    expect(kill.command).toContain('/tmp/acc/pids/conv-1');
    expect(kill.command[2]).toContain('kill -TERM');
    expect(kill.opts?.user).toBe('node');
  });
});

describe('BinaryDelivery', () => {
  const manifest = { version: '9.9.9', platforms: { 'linux-arm64': { binary: 'claude', checksum: 'abc', size: 1 } } };

  it('finds extra binaries for other architectures', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-bin-'));
    try {
      mkdirSync(path.join(dir, 'linux-arm64'));
      writeFileSync(path.join(dir, 'linux-arm64', 'claude'), 'bin');
      expect(locateBinary('linux-arm64', { extraDir: dir, resolvePackage: () => null })).toBe(path.join(dir, 'linux-arm64', 'claude'));
      expect(locateBinary('linux-x64-musl', { extraDir: dir, resolvePackage: () => null })).toBeNull();
      expect(platformFor('arm64', 'musl')).toBe('linux-arm64-musl');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('copies once, verifies, and skips when the binary is present', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-bin-'));
    try {
      mkdirSync(path.join(dir, 'linux-arm64'));
      writeFileSync(path.join(dir, 'linux-arm64', 'claude'), 'bin');
      let present = false;
      const docker = new FakeDocker((cmd) => {
        if (cmd[0] === 'test') return { code: present ? 0 : 1, stdout: '', stderr: '' };
        if (cmd[0] === 'sh') present = true;
        return { code: 0, stdout: '', stderr: '' };
      });
      const d = new BinaryDelivery({ docker, manifest, extraDir: dir, resolvePackage: () => null });
      const handle = { ...HANDLE, arch: 'arm64' as const };
      const [a, b] = await Promise.all([d.ensure(handle), d.ensure(handle)]);
      expect(a).toBe('/tmp/acc/claude-9.9.9');
      expect(b).toBe(a);
      expect(docker.copies).toHaveLength(1);
      expect(docker.copies[0]![2]).toMatch(/^\/tmp\/acc\/claude-9\.9\.9\.partial-/);
      const install = docker.calls.find((x) => x.command[0] === 'sh')!;
      expect(install.opts?.user).toBe('root');
      expect(install.command).toContain('abc');
      expect(install.command.at(-1)).toBe('/tmp/acc/claude-9.9.9');

      const checks = docker.calls.length;
      await d.ensure(handle);
      expect(docker.calls.length).toBe(checks + 1);
      expect(docker.copies).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explains a missing binary', async () => {
    const docker = new FakeDocker((cmd) => ({ code: cmd[0] === 'test' ? 1 : 0, stdout: '', stderr: '' }));
    const d = new BinaryDelivery({ docker, manifest, extraDir: null, resolvePackage: () => null });
    await expect(d.ensure({ ...HANDLE, arch: 'arm64' })).rejects.toThrow(/linux-arm64/);
  });

  it('reads the version from the installed SDK manifest', () => {
    const m = readSdkManifest();
    expect(m.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(m.platforms['linux-x64']?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('small helpers', () => {
  it('adapts an M2 runtime handle', () => {
    const h = adaptRuntimeHandle({
      kind: 'devcontainer',
      containerId: 'abc123',
      containerName: 'vsc-demo',
      remoteUser: 'node',
      workspaceFolder: '/workspaces/repo',
      projectFolder: '/workspaces/repo/sub',
      arch: 'arm64',
      libc: 'glibc',
    });
    expect(h).toEqual({ container: 'vsc-demo', remoteUser: 'node', workdir: '/workspaces/repo/sub', arch: 'arm64', libc: 'glibc', kind: 'devcontainer' });
    expect(adaptRuntimeHandle({ containerId: 'id1', remoteUser: 'vscode', workspaceFolder: '/w', arch: 'x64', libc: 'musl' }).container).toBe('id1');
    expect(() => adaptRuntimeHandle({ remoteUser: 'u', arch: 'x64', libc: 'glibc' })).toThrow();
  });

  it("forwards activity and conversation states to M2's runtime manager", async () => {
    const calls: string[] = [];
    const m2 = {
      ensureRunning: async () => ({ containerName: 'c9', remoteUser: 'vscode', projectFolder: '/w/p', arch: 'x64' as const, libc: 'glibc' as const }),
      touch(p: number) {
        calls.push(`touch:${p}`);
      },
      conversationActive: (p: number, c: number) => calls.push(`active:${p}:${c}`),
      conversationIdle: (p: number, c: number) => calls.push(`idle:${p}:${c}`),
    };
    const provider = adaptRuntimeManager(m2);
    expect((await provider.ensureRunning(1)).workdir).toBe('/w/p');
    provider.markActivity!(1);
    provider.conversationActive!(1, 7);
    provider.conversationIdle!(1, 7);
    expect(calls).toEqual(['touch:1', 'active:1:7', 'idle:1:7']);
  });

  it('parses repo state', () => {
    expect(parseRepoState('branch=feat\nupstream=origin/feat\ndefault=origin/main\nsf=dev\n')).toEqual({
      currentBranch: 'feat',
      upstream: 'origin/feat',
      defaultBranch: 'main',
      salesforceDefaultTarget: 'dev',
    });
    expect(parseRepoState('branch=\nupstream=\ndefault=\n')).toEqual({ currentBranch: null, upstream: null, defaultBranch: null, salesforceDefaultTarget: null });
  });

  it('maps a task folder into the runtime', () => {
    expect(runtimeCwd(HANDLE, '.claude/worktrees/b')).toBe('/workspaces/demo/.claude/worktrees/b');
    expect(runtimeCwd(HANDLE, '')).toBe('/workspaces/demo');
    expect(runtimeCwd(HANDLE, '../elsewhere')).toBe('/workspaces/demo');
  });

  it('builds the system prompt append', () => {
    const text = buildSystemPromptAppend({ modelGuidance: 'Use Haiku.', projectRules: ['Rule one.', ' '], doneCriteria: null });
    expect(text).toContain('Use Haiku.');
    expect(text).toContain('1. Rule one.');
    expect(text).not.toContain('What does done look like');
  });
});
