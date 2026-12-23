import { describe, expect, it } from 'vitest';
import { CannotBuildError, buildDevcontainer, hostEnvFor, parseJsonc, parseUpOutput, planOverride } from '../src/server/runtime/devcontainer-build.js';
import {
  hostRelative,
  parseDevcontainerMetadata,
  pickDevcontainer,
  resolveFolders,
  resolveRemoteUser,
} from '../src/server/runtime/devcontainer.js';
import type { ContainerInfo, MountInfo } from '../src/server/runtime/docker.js';
import type { CommandOptions } from '../src/server/runtime/command.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function info(p: Partial<ContainerInfo> & { labels?: Record<string, string> }): ContainerInfo {
  return {
    id: p.id ?? 'id',
    name: p.name ?? 'c',
    image: 'img',
    running: p.running ?? false,
    status: p.running ? 'running' : 'exited',
    startedAt: null,
    created: p.created ?? '2026-12-01T00:00:00Z',
    labels: p.labels ?? {},
    mounts: p.mounts ?? [],
    env: {},
    user: p.user ?? '',
  };
}

describe('label matching (spec 6.4, first list, item 1)', () => {
  const host = 'C:\\Users\\example\\workspace\\demo-app';

  it('matches a lowercase drive letter and forward slashes', () => {
    const a = info({ id: 'a', labels: { 'devcontainer.local_folder': 'c:\\Users\\example\\workspace\\demo-app' } });
    const b = info({ id: 'b', labels: { 'devcontainer.local_folder': 'c:/users/EXAMPLE/workspace/demo-app/' } });
    expect(pickDevcontainer([a], host)?.id).toBe('a');
    expect(pickDevcontainer([b], host)?.id).toBe('b');
  });

  it('ignores other folders, prefixes, and containers without the label', () => {
    const other = info({ id: 'x', labels: { 'devcontainer.local_folder': 'c:\\Users\\example\\workspace\\demo-app-2' } });
    const parent = info({ id: 'y', labels: { 'devcontainer.local_folder': 'c:\\Users\\example\\workspace' } });
    const none = info({ id: 'z' });
    expect(pickDevcontainer([other, parent, none], host)).toBeNull();
  });

  it('compares macOS paths with case', () => {
    const c = info({ id: 'm', labels: { 'devcontainer.local_folder': '/Users/dave/workspace/App' } });
    expect(pickDevcontainer([c], '/Users/dave/workspace/App')?.id).toBe('m');
    expect(pickDevcontainer([c], '/Users/dave/workspace/app')).toBeNull();
  });

  it('prefers a running container, then the newest', () => {
    const label = { 'devcontainer.local_folder': host };
    const old = info({ id: 'old', labels: label, created: '2026-01-01T00:00:00Z' });
    const newer = info({ id: 'new', labels: label, created: '2026-06-01T00:00:00Z' });
    const running = info({ id: 'run', labels: label, created: '2025-01-01T00:00:00Z', running: true });
    expect(pickDevcontainer([old, newer], host)?.id).toBe('new');
    expect(pickDevcontainer([old, newer, running], host)?.id).toBe('run');
  });
});

describe('devcontainer.metadata parsing (spec 6.4, first list, item 4)', () => {
  it('lets a later entry override an earlier one', () => {
    const label = JSON.stringify([
      { id: 'ghcr.io/devcontainers/features/node:1' },
      { remoteUser: 'node', containerEnv: { A: '1' } },
      { remoteUser: 'vscode', workspaceFolder: '/workspaces/x', remoteEnv: { B: '2' } },
    ]);
    const m = parseDevcontainerMetadata(label);
    expect(m.remoteUser).toBe('vscode');
    expect(m.workspaceFolder).toBe('/workspaces/x');
    expect(m.containerEnv).toEqual({ A: '1' });
    expect(m.remoteEnv).toEqual({ B: '2' });
  });

  it('accepts a single object and survives bad JSON', () => {
    expect(parseDevcontainerMetadata('{"remoteUser":"node"}').remoteUser).toBe('node');
    expect(parseDevcontainerMetadata('not json').remoteUser).toBeNull();
    expect(parseDevcontainerMetadata(undefined).remoteUser).toBeNull();
  });

  it('falls back from remoteUser to containerUser, the image user, and root', () => {
    const empty = parseDevcontainerMetadata('[]');
    expect(resolveRemoteUser({ ...empty, containerUser: 'dev' }, info({}))).toBe('dev');
    expect(resolveRemoteUser(empty, info({ user: 'node:node' }))).toBe('node');
    expect(resolveRemoteUser(empty, info({}))).toBe('root');
  });
});

describe('folders inside a repo dev container', () => {
  const meta = parseDevcontainerMetadata('[]');
  const bind = (source: string, destination: string): MountInfo => ({ type: 'bind', source, name: null, destination, rw: true });

  it('uses the bind of the project folder', () => {
    const r = resolveFolders([bind('c:\\Users\\example\\workspace\\alpha', '/workspaces/alpha')], 'C:\\Users\\example\\workspace\\alpha', meta);
    expect(r).toEqual({ workspaceFolder: '/workspaces/alpha', projectFolder: '/workspaces/alpha' });
  });

  it('finds the project below a bind of a parent folder', () => {
    const r = resolveFolders([bind('c:\\Users\\example\\workspace\\Acme', '/workspaces/Acme')], 'C:\\Users\\example\\workspace\\Acme\\acme-trader', meta);
    expect(r.projectFolder).toBe('/workspaces/Acme/acme-trader');
  });

  it('falls back to /workspaces/<name>', () => {
    expect(resolveFolders([], 'C:\\Users\\example\\workspace\\beta', meta).projectFolder).toBe('/workspaces/beta');
  });

  it('computes host-relative paths', () => {
    expect(hostRelative('c:\\W', 'C:/w/a/b')).toBe('a/b');
    expect(hostRelative('c:\\W', 'c:\\W')).toBe('');
    expect(hostRelative('c:\\W\\a', 'c:\\W\\ab')).toBeNull();
    expect(hostRelative('/Users/d/w', '/Users/d/w/x')).toBe('x');
    expect(hostRelative('/Users/d/w', 'c:\\w')).toBeNull();
  });
});

describe('building a missing dev container (spec 6.5, spike 1)', () => {
  const winInput = {
    projectContainerPath: '/workspace/alpha',
    projectHostPath: 'c:\\Users\\example\\workspace\\alpha',
    hostEnv: hostEnvFor('C:\\Users\\example'),
    configPath: '/workspace/alpha/.devcontainer/devcontainer.json',
  };

  it('parses JSONC with comments, trailing commas, and slashes in strings', () => {
    const v = parseJsonc('{\n // c\n "a": "http://x/*y*/", /* b */ "b": [1, 2,],\n}');
    expect(v).toEqual({ a: 'http://x/*y*/', b: [1, 2] });
  });

  it('substitutes host values and keeps container variables', () => {
    const plan = planOverride({
      ...winInput,
      configText: JSON.stringify({
        build: { dockerfile: 'Dockerfile' },
        mounts: [
          'source=${localWorkspaceFolder}/data,target=/data,type=bind',
          'source=${localEnv:USERPROFILE:/Users/}${localEnv:USER}/.claude/CLAUDE.md,target=/x,type=bind',
          'source=vol-${devcontainerId},target=/v,type=volume',
        ],
        containerEnv: { NAME: '${localWorkspaceFolderBasename}', MISSING: '${localEnv:NOPE:dflt}', C: '${containerEnv:PATH}' },
        features: { './features/x': {} },
      }),
    });
    const mounts = plan.config.mounts as string[];
    expect(mounts[0]).toBe('source=c:\\Users\\example\\workspace\\alpha/data,target=/data,type=bind');
    expect(mounts[1]).toBe('source=C:\\Users\\example/.claude/CLAUDE.md,target=/x,type=bind');
    expect(mounts[2]).toContain('${devcontainerId}');
    expect(plan.config.containerEnv).toEqual({ NAME: 'alpha', MISSING: 'dflt', C: '${containerEnv:PATH}' });
    expect(plan.config.build).toEqual({ dockerfile: '/workspace/alpha/.devcontainer/Dockerfile', context: '/workspace/alpha/.devcontainer' });
    expect(Object.keys(plan.config.features as object)).toEqual(['/workspace/alpha/.devcontainer/features/x']);
    expect(plan.config.workspaceMount).toBe('source=c:\\Users\\example\\workspace\\alpha,target=/workspaces/alpha,type=bind,consistency=cached');
    expect(plan.unsetEnv).toContain('USER');
  });

  it('passes both VS Code labels as --id-label', () => {
    const plan = planOverride({ ...winInput, configText: '{"image":"x"}' });
    const args = plan.cliArgs('/tmp/o.json');
    expect(args).toContain('devcontainer.local_folder=c:\\Users\\example\\workspace\\alpha');
    expect(args).toContain('devcontainer.config_file=c:\\Users\\example\\workspace\\alpha\\.devcontainer\\devcontainer.json');
    expect(args.slice(args.indexOf('--mount-workspace-git-root'), args.indexOf('--mount-workspace-git-root') + 2)).toEqual([
      '--mount-workspace-git-root',
      'false',
    ]);
  });

  it('uses USER and HOME for a macOS host', () => {
    expect(hostEnvFor('/Users/dave')).toEqual({ USER: 'dave', HOME: '/Users/dave' });
    const plan = planOverride({
      projectContainerPath: '/workspace/a',
      projectHostPath: '/Users/dave/workspace/a',
      hostEnv: hostEnvFor('/Users/dave'),
      configPath: '/workspace/a/.devcontainer/devcontainer.json',
      configText: '{"containerEnv":{"H":"${localEnv:USERPROFILE:/Users/}${localEnv:USER}"}}',
    });
    expect(plan.config.containerEnv).toEqual({ H: '/Users/dave' });
    expect(plan.unsetEnv).toEqual([]);
  });

  it('refuses Compose configs and initializeCommand with the VS Code hint', () => {
    expect(() => planOverride({ ...winInput, configText: '{"dockerComposeFile":"x.yml"}' })).toThrow(CannotBuildError);
    try {
      planOverride({ ...winInput, configText: '{"image":"x","initializeCommand":"echo hi"}' });
    } catch (err) {
      expect((err as CannotBuildError).hint).toMatch(/VS Code/);
    }
  });

  it('parses the CLI result line', () => {
    expect(parseUpOutput('log\n{"outcome":"success","containerId":"abc","remoteUser":"vscode","remoteWorkspaceFolder":"/workspaces/a"}\n')).toEqual({
      containerId: 'abc',
      remoteUser: 'vscode',
      remoteWorkspaceFolder: '/workspaces/a',
    });
    expect(parseUpOutput('{"outcome":"error","message":"x"}')).toBeNull();
  });

  it('runs the CLI with the override and without USER', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-dc-'));
    try {
      mkdirSync(path.join(dir, '.devcontainer'));
      writeFileSync(path.join(dir, '.devcontainer', 'devcontainer.json'), '{"image":"x"}');
      let seen: { args: string[]; opts?: CommandOptions; override?: unknown } | null = null;
      const up = await buildDevcontainer({
        runner: {
          run: async (_cmd, args, opts) => {
            const { readFileSync } = await import('node:fs');
            seen = { args, opts, override: JSON.parse(readFileSync(args[args.indexOf('--override-config') + 1]!, 'utf8')) };
            return { code: 0, stdout: '{"outcome":"success","containerId":"cid"}\n', stderr: '' };
          },
        },
        projectContainerPath: dir,
        projectHostPath: 'c:\\Users\\example\\workspace\\alpha',
        hostUserProfile: 'C:\\Users\\example',
      });
      expect(up.containerId).toBe('cid');
      expect(seen!.opts?.unsetEnv).toContain('USER');
      expect((seen!.override as { workspaceMount: string }).workspaceMount).toContain('c:\\Users\\example\\workspace\\alpha');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
