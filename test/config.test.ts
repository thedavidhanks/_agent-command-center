import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { EventBus } from '../src/shared/events.js';

describe('loadConfig', () => {
  it('defaults to the dev instance on port 4318', () => {
    const c = loadConfig({});
    expect(c.instance).toBe('dev');
    expect(c.port).toBe(4318);
    expect(c.host).toBe('127.0.0.1');
    expect(c.dataDir).toBe('/home/vscode/.local/share/agent-command-center');
    expect(c.dbPath).toBe('/home/vscode/.local/share/agent-command-center/acc-dev.db');
    expect(c.workspaceDir).toBe('/workspace');
    expect(c.hostClaudeProjectsDir).toBe('/host/claude-projects');
    expect(c.hostWorkspaceDir).toBeNull();
  });

  it('uses port 4317 for the daily instance', () => {
    expect(loadConfig({ ACC_INSTANCE: 'daily' }).port).toBe(4317);
    expect(loadConfig({ ACC_INSTANCE: 'daily' }).dbPath).toMatch(/acc-daily\.db$/);
  });

  it('honors overrides', () => {
    const c = loadConfig({
      ACC_PORT: '5000',
      ACC_DATA_DIR: '/tmp/x',
      ACC_WORKSPACE_DIR: '/tmp/ws/',
      HOST_WORKSPACE_DIR: 'c:\\w\\acc/..',
      HOST_USERPROFILE: 'C:\\Users\\example',
      ANTHROPIC_VERTEX_PROJECT_ID: 'p',
      CLOUD_ML_REGION: 'us-east5',
    });
    expect(c).toMatchObject({
      port: 5000,
      dataDir: '/tmp/x',
      workspaceDir: '/tmp/ws',
      accRepoDir: '/tmp/ws/_agent-command-center',
      hostWorkspaceDir: 'c:\\w\\acc/..',
      hostUserProfile: 'C:\\Users\\example',
      vertexProjectId: 'p',
      vertexRegion: 'us-east5',
    });
  });

  it('rejects bad values', () => {
    expect(() => loadConfig({ ACC_INSTANCE: 'prod' })).toThrow();
    expect(() => loadConfig({ ACC_PORT: 'abc' })).toThrow();
  });
});

describe('EventBus', () => {
  it('delivers typed events and survives a faulty listener', () => {
    const bus = new EventBus();
    const got: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    const off = bus.subscribe((e) => got.push(e.type));
    bus.publish('index.started', { reason: 'x' });
    off();
    bus.publish('index.started', { reason: 'y' });
    expect(got).toEqual(['index.started']);
    expect(bus.size).toBe(1);
  });
});
