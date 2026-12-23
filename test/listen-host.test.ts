// The listen-host rule (spec sections 6.17 and 10, item 1).
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import {
  assertPublishedOnLoopback,
  checkPortBindings,
  detectContainer,
  resolveListenHost,
} from '../src/server/listen-host.js';

const inContainer = () => true;
const onHost = () => false;
const allowed = { ACC_LISTEN_HOST: '0.0.0.0', ACC_PUBLISHED_ON_HOST_LOOPBACK: '1' };

/** A docker inspect result like the one for `ports: ["127.0.0.1:4317:4317"]`. */
function inspectWith(bindings: Array<{ HostIp: string; HostPort: string }>, extra: Record<string, unknown> = {}) {
  return [
    {
      HostConfig: { NetworkMode: 'acc-daily_default', PublishAllPorts: false, PortBindings: { '4317/tcp': bindings }, ...extra },
      NetworkSettings: { Ports: { '4317/tcp': bindings } },
    },
  ];
}

describe('resolveListenHost', () => {
  it('defaults to 127.0.0.1 without any check', () => {
    expect(resolveListenHost({}, inContainer)).toEqual({ host: '127.0.0.1', verifyPublishedPort: false, warning: null });
    expect(resolveListenHost({ ACC_LISTEN_HOST: ' 127.0.0.1 ' }, onHost).host).toBe('127.0.0.1');
    expect(resolveListenHost({ ACC_LISTEN_HOST: '' }, onHost).host).toBe('127.0.0.1');
  });

  it('allows 0.0.0.0 only with the flag, inside a container, and then demands the port check', () => {
    const d = resolveListenHost(allowed, inContainer);
    expect(d.host).toBe('0.0.0.0');
    expect(d.verifyPublishedPort).toBe(true);
    expect(d.warning).toMatch(/127\.0\.0\.1/);
  });

  it('refuses 0.0.0.0 without the flag', () => {
    expect(() => resolveListenHost({ ACC_LISTEN_HOST: '0.0.0.0' }, inContainer)).toThrow(/ACC_PUBLISHED_ON_HOST_LOOPBACK=1/);
    expect(() =>
      resolveListenHost({ ACC_LISTEN_HOST: '0.0.0.0', ACC_PUBLISHED_ON_HOST_LOOPBACK: 'true' }, inContainer),
    ).toThrow();
  });

  it('refuses 0.0.0.0 outside a container', () => {
    expect(() => resolveListenHost(allowed, onHost)).toThrow(/only inside a container/);
  });

  it('refuses every other address', () => {
    for (const host of ['localhost', '::', '192.168.1.10', '127.0.0.2', '0.0.0.0:4317']) {
      expect(() => resolveListenHost({ ...allowed, ACC_LISTEN_HOST: host }, inContainer)).toThrow(/must be/);
    }
  });

  it('is part of loadConfig', () => {
    expect(loadConfig({}).listen.host).toBe('127.0.0.1');
    expect(loadConfig(allowed, { inContainer }).listen.host).toBe('0.0.0.0');
    expect(() => loadConfig(allowed, { inContainer: onHost })).toThrow();
    expect(() => loadConfig({ ACC_LISTEN_HOST: '0.0.0.0' }, { inContainer })).toThrow();
  });
});

describe('detectContainer', () => {
  it('looks for the Docker and Podman marker files', () => {
    expect(detectContainer((p) => p === '/.dockerenv')).toBe(true);
    expect(detectContainer((p) => p === '/run/.containerenv')).toBe(true);
    expect(detectContainer(() => false)).toBe(false);
  });
});

describe('checkPortBindings', () => {
  it('accepts a port published only on loopback', () => {
    expect(checkPortBindings(inspectWith([{ HostIp: '127.0.0.1', HostPort: '4317' }]), 4317)).toBeNull();
    expect(checkPortBindings(inspectWith([{ HostIp: '::1', HostPort: '4317' }]), 4317)).toBeNull();
  });

  it('accepts a port that is not published at all', () => {
    expect(checkPortBindings(inspectWith([]), 4317)).toBeNull();
  });

  it('rejects a port published on every interface', () => {
    expect(checkPortBindings(inspectWith([{ HostIp: '', HostPort: '4317' }]), 4317)).toMatch(/every interface/);
    expect(checkPortBindings(inspectWith([{ HostIp: '0.0.0.0', HostPort: '4317' }]), 4317)).toMatch(/0\.0\.0\.0/);
  });

  it('rejects a mix of loopback and other bindings', () => {
    const mixed = inspectWith([
      { HostIp: '127.0.0.1', HostPort: '4317' },
      { HostIp: '192.168.1.10', HostPort: '4317' },
    ]);
    expect(checkPortBindings(mixed, 4317)).toMatch(/192\.168\.1\.10/);
  });

  it('rejects host networking and publish-all', () => {
    expect(checkPortBindings(inspectWith([], { NetworkMode: 'host' }), 4317)).toMatch(/host network/);
    expect(checkPortBindings(inspectWith([], { PublishAllPorts: true }), 4317)).toMatch(/all ports/);
  });

  it('checks only the server port', () => {
    const other = [{ HostConfig: { PortBindings: { '9000/tcp': [{ HostIp: '', HostPort: '9000' }] } } }];
    expect(checkPortBindings(other, 4317)).toBeNull();
  });

  it('rejects an empty inspect result', () => {
    expect(checkPortBindings([], 4317)).toMatch(/no container/);
  });
});

describe('assertPublishedOnLoopback', () => {
  it('passes the container reference to docker inspect', async () => {
    const refs: string[] = [];
    await assertPublishedOnLoopback({
      port: 4317,
      containerRef: 'acc-daily',
      inspect: async (ref) => {
        refs.push(ref);
        return JSON.stringify(inspectWith([{ HostIp: '127.0.0.1', HostPort: '4317' }]));
      },
    });
    expect(refs).toEqual(['acc-daily']);
  });

  it('fails closed when docker inspect fails or returns junk', async () => {
    await expect(
      assertPublishedOnLoopback({ port: 4317, containerRef: 'x', inspect: async () => Promise.reject(new Error('no socket')) }),
    ).rejects.toThrow(/could not check.*no socket/);
    await expect(assertPublishedOnLoopback({ port: 4317, containerRef: 'x', inspect: async () => 'not json' })).rejects.toThrow(
      /could not check/,
    );
  });

  it('refuses a binding on every interface', async () => {
    await expect(
      assertPublishedOnLoopback({
        port: 4317,
        containerRef: 'x',
        inspect: async () => JSON.stringify(inspectWith([{ HostIp: '', HostPort: '4317' }])),
      }),
    ).rejects.toThrow(/Refusing to listen/);
  });
});
