// The browser terminal for sign-in (milestone M21, spec sections 6.8 items 3,
// 5, and 9, 6.10 item 1a, 10, and 11 item 6). Every Docker call goes to a
// fake. Every login, runtime, and volume name is invented.
import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { LoginVolumeStatus } from '../src/server/accounts/gh-volumes.js';
import type { GitHubAccount } from '../src/server/accounts/store.js';
import type { Alert } from '../src/shared/alerts.js';
import { alertTerminalSignin, terminalQuery, type TerminalServerMessage } from '../src/shared/terminal.js';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { DEFAULT_VOLUMES } from '../src/server/runtime/constants.js';
import { Docker } from '../src/server/runtime/docker.js';
import { dockerSocketPath } from '../src/server/terminal/engine.js';
import { isSameLocalOrigin } from '../src/server/terminal/routes.js';
import { TerminalService, type TerminalIo } from '../src/server/terminal/service.js';
import {
  GCLOUD_TERMINAL_ARGV,
  GH_TERMINAL_ARGV,
  SHELL_TERMINAL_ARGV,
  TerminalRefused,
  TerminalResolver,
  parseTerminalRequest,
  sfTerminalArgv,
  type TerminalResolverDeps,
  type TerminalRuntime,
} from '../src/server/terminal/targets.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { echoUntilExit, FakeTerminalDocker, FakeTty } from './helpers/fake-tty.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { PERSONAL, seedAccounts, WORK } from './helpers/accounts.js';

const VOL = { gcloud: 'acc-test-m21-gcloud', personal: 'acc-test-m21-gh-personal', work: 'acc-test-m21-gh-work' };
const LOGIN = { personal: 'octo-home', work: 'octo-office' };
const HOME: GitHubAccount = { ...PERSONAL, identifier: LOGIN.personal, loginStore: VOL.personal };
const OFFICE: GitHubAccount = { ...WORK, identifier: LOGIN.work, loginStore: VOL.work };
const cid = (n: number) => `${'f00d'.repeat(15)}${String(n).padStart(4, '0')}`;

const RT_ACC: TerminalRuntime = {
  name: 'acc-dev-chore-planner',
  containerId: cid(1),
  user: 'vscode',
  cwd: '/workspaces/chore-planner',
  volumes: { gcloud: VOL.gcloud, gh: VOL.personal },
};
const RT_REPO: TerminalRuntime = {
  name: 'vsc-garden-log',
  containerId: cid(2),
  user: 'vscode',
  cwd: '/workspaces/garden-log',
  volumes: { gcloud: VOL.gcloud, sf: 'acc-test-m21-sf' },
};
const RT_ROOT: TerminalRuntime = { name: 'vsc-root-box', containerId: cid(3), user: 'root', cwd: '/', volumes: {} };

function alert(over: Partial<Alert>): Alert {
  return {
    id: 7,
    kind: 'signin',
    title: 'Sign in',
    body: null,
    fixCommand: null,
    projectId: null,
    conversationId: null,
    taskId: null,
    promptId: null,
    runtimeId: null,
    helpersActive: false,
    dedupeKey: null,
    status: 'open',
    postponed: false,
    postponedAt: null,
    createdAt: '2026-12-23T08:00:00.000Z',
    raisedAt: '2026-12-23T08:00:00.000Z',
    openedAt: null,
    resolvedAt: null,
    meta: {},
    ...over,
  };
}

function volumeStatus(account: GitHubAccount, state: LoginVolumeStatus['state']): LoginVolumeStatus {
  return { volume: account.loginStore, state, logins: [], message: `The volume is ${state}.` };
}

function resolverWith(over: Partial<TerminalResolverDeps> & { alertList?: Alert[]; running?: TerminalRuntime[] } = {}) {
  const alerts = over.alertList ?? [];
  const running = over.running ?? [RT_ACC, RT_REPO, RT_ROOT];
  return new TerminalResolver({
    alerts: { get: (id) => alerts.find((a) => a.id === id) ?? null },
    runtimes: { list: async () => running },
    sfAlias: (a) => /--alias (\S+)$/.exec(a.fixCommand ?? '')?.[1] ?? null,
    gcloudVolume: () => VOL.gcloud,
    github: (id) => [HOME, OFFICE].find((a) => a.id === id) ?? null,
    ensureImage: async () => {},
    ghVolumeStatus: async (account) => volumeStatus(account, 'empty'),
    image: () => 'acc-runner:test',
    imageExists: async () => true,
    ...over,
  });
}

describe('terminal requests and targets', () => {
  it('reads only known purposes from the query', () => {
    expect(parseTerminalRequest({ purpose: 'google' })).toEqual({ purpose: 'google' });
    expect(parseTerminalRequest({ purpose: 'github-volume', id: 'work' })).toEqual({ purpose: 'github-volume', id: 'work' });
    expect(() => parseTerminalRequest({ purpose: 'shell' })).toThrow(TerminalRefused);
    expect(() => parseTerminalRequest({ container: 'vsc-garden-log' })).toThrow(TerminalRefused);
    expect(() => parseTerminalRequest({ purpose: 'google', id: ['a', 'b'] })).toThrow(TerminalRefused);
    expect(terminalQuery({ purpose: 'signin-alert', id: '12' })).toBe('purpose=signin-alert&id=12');
  });

  it('offers a terminal only for sign-in alerts that a command can fix', () => {
    expect(alertTerminalSignin({ kind: 'signin_reminder', meta: {} })).toBe('gcloud');
    expect(alertTerminalSignin({ kind: 'signin', meta: { check: 'gh' } })).toBe('gh');
    expect(alertTerminalSignin({ kind: 'signin', meta: { check: 'bitbucket' } })).toBe('shell');
    expect(alertTerminalSignin({ kind: 'signin', meta: {} })).toBeNull();
    expect(alertTerminalSignin({ kind: 'permission', meta: { check: 'gcloud' } })).toBeNull();
  });

  it('maps a Google alert to its own runtime and the gcloud sign-in, as vscode', async () => {
    const r = resolverWith({ alertList: [alert({ id: 7, runtimeId: RT_REPO.name, meta: { check: 'gcloud' } })] });
    const plan = await r.resolve({ purpose: 'signin-alert', id: '7' });
    expect(plan.target).toEqual({ kind: 'runtime', containerId: RT_REPO.containerId, name: RT_REPO.name });
    expect(plan.argv).toEqual(GCLOUD_TERMINAL_ARGV);
    expect(plan.argv.slice(0, 4)).toEqual(['gcloud', 'auth', 'login', '--update-adc']);
    expect(plan.workdir).toBe(RT_REPO.cwd);
    expect(plan.account).toContain(VOL.gcloud);
    expect(plan.followUp).toEqual({ kind: 'google', runtimeId: RT_REPO.name });
  });

  it('maps a reminder to a running runtime that shares the gcloud volume', async () => {
    const r = resolverWith({ alertList: [alert({ id: 3, kind: 'signin_reminder' })] });
    const plan = await r.resolve({ purpose: 'signin-alert', id: '3' });
    // Sorted by name, and the root runtime is never picked.
    expect(plan.target).toMatchObject({ kind: 'runtime', name: RT_ACC.name });
    expect(plan.key).toBe(`volume:${VOL.gcloud}`);
  });

  it('uses a throwaway container that mounts only the gcloud volume when no runtime runs', async () => {
    const plan = await resolverWith({ running: [] }).resolve({ purpose: 'google' });
    expect(plan.target).toEqual({ kind: 'throwaway', slot: 'gcloud', volume: VOL.gcloud, mountTarget: '/home/vscode/.config/gcloud', image: 'acc-runner:test' });
    expect(plan.followUp).toEqual({ kind: 'google', runtimeId: null });
    await expect(resolverWith({ running: [], imageExists: async () => false }).resolve({ purpose: 'google' })).rejects.toThrow(/image is not built/);
  });

  it('maps GitHub, Salesforce, and Bitbucket alerts to their runtime and command', async () => {
    const list = [
      alert({ id: 1, runtimeId: RT_ACC.name, meta: { check: 'gh' } }),
      alert({ id: 2, runtimeId: RT_REPO.name, meta: { check: 'sf' }, fixCommand: 'sf org login web --alias garden-dev' }),
      alert({ id: 4, runtimeId: RT_REPO.name, meta: { check: 'bitbucket' } }),
    ];
    const r = resolverWith({ alertList: list });
    const gh = await r.resolve({ purpose: 'signin-alert', id: '1' });
    expect(gh.argv).toEqual(GH_TERMINAL_ARGV);
    expect(gh.account).toContain(VOL.personal);
    expect(gh.followUp).toEqual({ kind: 'runtime-check', runtimeId: RT_ACC.name });
    const sf = await r.resolve({ purpose: 'signin-alert', id: '2' });
    expect(sf.argv).toEqual(sfTerminalArgv('garden-dev'));
    expect(sf.argv).toEqual(['sf', 'org', 'login', 'device', '--alias', 'garden-dev']);
    const shell = await r.resolve({ purpose: 'signin-alert', id: '4' });
    expect(shell.argv).toEqual(SHELL_TERMINAL_ARGV);
    expect(shell.signin).toBe('shell');
  });

  it('refuses unknown alerts, closed alerts, other kinds, and runtimes that ACC does not know', async () => {
    const list = [
      alert({ id: 1, runtimeId: 'vsc-unknown', meta: { check: 'gh' } }),
      alert({ id: 2, status: 'resolved', runtimeId: RT_ACC.name, meta: { check: 'gh' } }),
      alert({ id: 3, kind: 'permission', runtimeId: RT_ACC.name }),
      alert({ id: 5, runtimeId: RT_ROOT.name, meta: { check: 'gh' } }),
      alert({ id: 6, runtimeId: RT_REPO.name, meta: { check: 'sf' }, fixCommand: 'sf org login web --alias bad;alias' }),
    ];
    const r = resolverWith({ alertList: list });
    await expect(r.resolve({ purpose: 'signin-alert', id: '99' })).rejects.toThrow('no longer open');
    await expect(r.resolve({ purpose: 'signin-alert', id: 'acc-dev-chore-planner' })).rejects.toThrow('not valid');
    await expect(r.resolve({ purpose: 'signin-alert', id: '1' })).rejects.toThrow(/vsc-unknown is not running, or ACC does not know it/);
    await expect(r.resolve({ purpose: 'signin-alert', id: '2' })).rejects.toThrow('no longer open');
    await expect(r.resolve({ purpose: 'signin-alert', id: '3' })).rejects.toThrow('no sign-in');
    await expect(r.resolve({ purpose: 'signin-alert', id: '5' })).rejects.toThrow(/runs as root. ACC opens terminals only as vscode/);
    await expect(r.resolve({ purpose: 'signin-alert', id: '6' })).rejects.toThrow('Salesforce org');
  });

  it('maps a GitHub account to a throwaway container with that one volume', async () => {
    const plan = await resolverWith().resolve({ purpose: 'github-volume', id: 'work' });
    expect(plan.target).toEqual({ kind: 'throwaway', slot: 'gh-work', volume: VOL.work, mountTarget: '/home/vscode/.config/gh', image: 'acc-runner:test' });
    expect(plan.argv).toEqual(GH_TERMINAL_ARGV);
    expect(plan.env).toEqual({ GH_CONFIG_DIR: '/home/vscode/.config/gh', GH_NO_UPDATE_NOTIFIER: '1' });
    expect(plan.account).toContain(LOGIN.work);
    expect(plan.account).not.toContain(VOL.personal);
    expect(JSON.stringify(plan)).not.toContain(VOL.personal);
    await expect(resolverWith().resolve({ purpose: 'github-volume', id: 'both' })).rejects.toThrow('no GitHub account with that ID');
    await expect(resolverWith().resolve({ purpose: 'github-volume' })).rejects.toThrow('no GitHub account with that ID');
  });

  it('refuses a login volume that already holds another login', async () => {
    for (const state of ['wrong', 'mixed', 'error'] as const) {
      const r = resolverWith({ ghVolumeStatus: async (a) => volumeStatus(a, state) });
      await expect(r.resolve({ purpose: 'github-volume', id: 'personal' })).rejects.toThrow(`The volume is ${state}.`);
    }
    const unbuilt = resolverWith({
      ensureImage: async () => {
        throw new Error('ACC could not build the image.');
      },
    });
    await expect(unbuilt.resolve({ purpose: 'github-volume', id: 'personal' })).rejects.toThrow('could not build the image');
  });

  it('reads the Docker socket from DOCKER_HOST and refuses a TCP host', () => {
    expect(dockerSocketPath({})).toBe('/var/run/docker.sock');
    expect(dockerSocketPath({ DOCKER_HOST: 'unix:///tmp/acc-test.sock' })).toBe('/tmp/acc-test.sock');
    expect(() => dockerSocketPath({ DOCKER_HOST: 'tcp://10.0.0.5:2375' })).toThrow('Unix socket');
  });
});

// ---- Sessions --------------------------------------------------------------------

class FakeIo implements TerminalIo {
  messages: TerminalServerMessage[] = [];
  output = '';
  closedWith: number | null = null;
  sendJson(m: TerminalServerMessage) {
    this.messages.push(m);
  }
  sendBytes(b: Buffer) {
    this.output += b.toString('utf8');
  }
  close(code: number) {
    this.closedWith = code;
  }
  of<T extends TerminalServerMessage['type']>(type: T) {
    return this.messages.filter((m) => m.type === type) as Extract<TerminalServerMessage, { type: T }>[];
  }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('terminal sessions', () => {
  let tty: FakeTty;
  let cli: FakeTerminalDocker;
  let followUps: unknown[];
  let logs: string[];

  const service = (over: { maxOpen?: number; idleMs?: number; running?: TerminalRuntime[] } = {}) => {
    tty = new FakeTty(echoUntilExit);
    cli = new FakeTerminalDocker();
    followUps = [];
    logs = [];
    return new TerminalService({
      resolver: resolverWith({ running: over.running, alertList: [alert({ id: 1, runtimeId: RT_ACC.name, meta: { check: 'gh' } })] }),
      backend: tty,
      docker: new Docker(cli),
      instance: 'dev',
      extraLabels: () => ({ 'acc.test': 'true', 'acc.test.owner': 'm21-unit' }),
      followUp: async (f) => {
        followUps.push(f);
        return 'Checked.';
      },
      maxOpen: over.maxOpen,
      idleMs: over.idleMs,
      log: (msg, extra) => logs.push(`${msg} ${JSON.stringify(extra ?? {})}`),
    });
  };

  it('streams output and input, resizes, and wraps a runtime command so ACC can stop it', async () => {
    const svc = service();
    const io = new FakeIo();
    const h = svc.open({ purpose: 'signin-alert', id: '1' }, io, { cols: 100, rows: 30 });
    await until(() => io.of('state').some((s) => s.state === 'connected'));
    const info = io.of('info')[0]!.info;
    expect(info).toMatchObject({ container: RT_ACC.name, containerKind: 'runtime', user: 'vscode', command: GH_TERMINAL_ARGV.join(' '), signin: 'gh' });
    const spec = tty.last.spec;
    expect(spec).toMatchObject({ container: RT_ACC.containerId, user: 'vscode', workdir: RT_ACC.cwd, cols: 100, rows: 30 });
    expect(spec.argv.slice(0, 2)).toEqual(['sh', '-c']);
    expect(spec.argv[3]).toMatch(/^\/tmp\/acc\/term\/[a-f0-9]{24}\.pid$/);
    expect(spec.argv.slice(4)).toEqual(GH_TERMINAL_ARGV);
    expect(spec.env).toContain('TERM=xterm-256color');

    tty.last.print('First, sign in.\r\n');
    h.input('hello');
    h.resize(120, 40);
    h.resize(99999, -3);
    await until(() => io.output.includes('hello'));
    expect(io.output).toBe('First, sign in.\r\nhello');
    expect(tty.last.written).toEqual(['hello']);
    expect(tty.last.resizes).toEqual([[120, 40], [500, 2]]);

    // Closing the socket while the process runs stops it through its PID file.
    await h.end();
    expect(io.closedWith).toBe(1000);
    expect(cli.execs).toHaveLength(1);
    const kill = cli.execs[0]!;
    expect(kill.slice(0, 5)).toEqual(['exec', '-i', '-u', 'vscode', RT_ACC.containerId]);
    expect(kill[kill.length - 2]).toContain('kill -HUP');
    expect(kill[kill.length - 1]).toBe(spec.argv[3]);
    expect(svc.openCount).toBe(0);
  });

  it('runs the follow-up after exit code 0 and only removes the PID file', async () => {
    const svc = service();
    const io = new FakeIo();
    const h = svc.open({ purpose: 'signin-alert', id: '1' }, io);
    await until(() => io.of('state').some((s) => s.state === 'connected'));
    h.input('exit');
    await until(() => io.closedWith !== null);
    expect(io.of('exit')).toEqual([{ type: 'exit', code: 0, signedIn: true, note: 'Checked.' }]);
    expect(followUps).toEqual([{ kind: 'runtime-check', runtimeId: RT_ACC.name }]);
    // The process ended, so its PID may belong to another process now. ACC kills nothing.
    expect(cli.execs[0]!.join(' ')).not.toContain('kill');
    expect(cli.execs[0]!.join(' ')).toContain('rm -f');
  });

  it('reports a non-zero exit without a follow-up', async () => {
    const svc = service();
    const io = new FakeIo();
    svc.open({ purpose: 'signin-alert', id: '1' }, io);
    await until(() => io.of('state').some((s) => s.state === 'connected'));
    tty.last.exit(1);
    await until(() => io.closedWith !== null);
    expect(io.of('exit')).toEqual([{ type: 'exit', code: 1, signedIn: false, note: null }]);
    expect(followUps).toEqual([]);
  });

  it('starts a labeled throwaway container with one volume and removes it when the terminal closes', async () => {
    const svc = service();
    const io = new FakeIo();
    const h = svc.open({ purpose: 'github-volume', id: 'personal' }, io);
    await until(() => io.of('state').some((s) => s.state === 'connected'));
    expect(cli.started).toHaveLength(1);
    const args = cli.started[0]!;
    const name = args[args.indexOf('--name') + 1]!;
    expect(name).toMatch(/^acc-dev-term-gh-personal-[a-f0-9]{8}$/);
    expect(FakeTerminalDocker.terminalMounts(args)).toEqual([`type=volume,source=${VOL.personal},target=/home/vscode/.config/gh`]);
    expect(args.join(' ')).not.toContain(VOL.work);
    expect(args).toEqual(expect.arrayContaining(['acc.kind=terminal-signin', 'acc.instance=dev', 'acc.test=true', 'acc.test.owner=m21-unit', '--cap-drop', 'ALL', '--user', 'vscode']));
    expect(args).not.toContain('--privileged');
    expect(io.of('info')[0]!.info).toMatchObject({ container: name, containerKind: 'throwaway', user: 'vscode' });
    expect(tty.last.spec.argv).toEqual(GH_TERMINAL_ARGV);
    expect(tty.last.spec.env).toEqual(expect.arrayContaining(['GH_CONFIG_DIR=/home/vscode/.config/gh']));
    expect(cli.live.has(name)).toBe(true);
    await h.end();
    expect(cli.removed).toContain(name);
    expect(cli.live.size).toBe(0);
  });

  it('removes the throwaway container when the exec fails to open', async () => {
    const svc = service();
    tty.failNext = 'unable to find user vscode';
    const io = new FakeIo();
    svc.open({ purpose: 'github-volume', id: 'work' }, io);
    await until(() => io.closedWith !== null);
    expect(io.of('error')[0]!.message).toContain('unable to find user vscode');
    expect(cli.live.size).toBe(0);
  });

  it('refuses a terminal over the limit and a second terminal for the same sign-in', async () => {
    const svc = service({ maxOpen: 2 });
    const a = new FakeIo();
    const b = new FakeIo();
    const c = new FakeIo();
    svc.open({ purpose: 'github-volume', id: 'personal' }, a);
    await until(() => a.of('state').some((s) => s.state === 'connected'));
    svc.open({ purpose: 'github-volume', id: 'personal' }, b);
    await until(() => b.closedWith !== null);
    expect(b.of('error')[0]!.message).toContain('already open');
    svc.open({ purpose: 'github-volume', id: 'work' }, b);
    svc.open({ purpose: 'signin-alert', id: '1' }, c);
    expect(c.closedWith).toBe(1013);
    expect(c.of('error')[0]!.message).toBe('ACC allows at most 2 terminals at once. Close one, then try again.');
    await svc.closeAll();
    expect(svc.openCount).toBe(0);
  });

  it('closes a terminal after the idle timeout', async () => {
    const svc = service({ idleMs: 80 });
    const io = new FakeIo();
    svc.open({ purpose: 'signin-alert', id: '1' }, io);
    await until(() => io.of('state').some((s) => s.state === 'connected'));
    await until(() => io.closedWith !== null, 2000);
    expect(io.of('error')[0]!.message).toBe('ACC closed the terminal after a short time without activity.');
    expect(cli.execs[0]!.join(' ')).toContain('kill -HUP');
    expect(svc.openCount).toBe(0);
  });

  it('sends a refusal and opens nothing for a target that ACC does not know', async () => {
    const svc = service();
    const io = new FakeIo();
    svc.open({ purpose: 'signin-alert', id: '42' }, io);
    await until(() => io.closedWith !== null);
    expect(io.of('error')[0]!.message).toBe('That alert is no longer open.');
    expect(tty.execs).toHaveLength(0);
    expect(cli.calls).toHaveLength(0);
  });

  it('sweeps only its own instance’s leftover sign-in containers', async () => {
    const svc = service();
    cli.live.add('acc-dev-term-gcloud-0badf00d');
    const removed = await svc.sweep();
    expect(removed).toEqual(['acc-dev-term-gcloud-0badf00d']);
    const ps = cli.calls.find((c) => c[0] === 'ps')!;
    expect(ps).toEqual(expect.arrayContaining(['label=acc.kind=terminal-signin', 'label=acc.instance=dev']));
  });
});

// ---- The WebSocket route ---------------------------------------------------------

interface Client {
  ws: WebSocket;
  messages: TerminalServerMessage[];
  output: () => string;
  closed: Promise<number>;
}

function connect(port: number, query: string, opts: { origin?: string | null; host?: string } = {}): Promise<Client> {
  const origin = opts.origin === undefined ? `http://127.0.0.1:${port}` : opts.origin;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws?${query}`, {
    ...(origin ? { origin } : {}),
    ...(opts.host ? { headers: { host: opts.host } } : {}),
  });
  const messages: TerminalServerMessage[] = [];
  let out = '';
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  ws.on('message', (data, isBinary) => {
    if (isBinary) out += data.toString();
    else messages.push(JSON.parse(String(data)) as TerminalServerMessage);
  });
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve({ ws, messages, output: () => out, closed }));
    ws.on('unexpected-response', (req, res) => {
      req.destroy();
      reject(new Error(`HTTP ${res.statusCode}`));
    });
    ws.on('error', reject);
  });
}

describe('terminal route', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let port: number;
  let tty: FakeTty;
  let cli: FakeTerminalDocker;
  let running: TerminalRuntime[];
  let logs: string[];

  beforeEach(async () => {
    f = makeFixture();
    tty = new FakeTty(echoUntilExit);
    cli = new FakeTerminalDocker();
    cli.volumes.set(VOL.personal, []);
    running = [RT_ACC, RT_REPO];
    logs = [];
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      log: (msg, extra) => logs.push(`${msg} ${JSON.stringify(extra ?? {})}`),
      runtime: { volumes: { ...DEFAULT_VOLUMES, gcloud: VOL.gcloud, ghShared: 'acc-test-m21-gh-shared' } },
      accounts: { runner: cli, image: 'acc-runner:test' },
      terminals: { backend: tty, runtimes: { list: async () => running }, runner: cli, image: 'acc-runner:test' },
      // The follow-up's auth check sees no runtimes and runs no command.
      runtimeSource: { list: async () => [] },
    });
    seedAccounts(ctx, HOME, OFFICE);
    app = await buildApp(ctx);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    port = addr.port;
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  it('accepts only an upgrade from ACC’s own origin and host', () => {
    expect(isSameLocalOrigin('127.0.0.1:4317', 'http://127.0.0.1:4317')).toBe(true);
    expect(isSameLocalOrigin('localhost:5173', 'http://localhost:5173')).toBe(true);
    expect(isSameLocalOrigin('127.0.0.1:4317', 'http://localhost:3000')).toBe(false);
    expect(isSameLocalOrigin('127.0.0.1:4317', undefined)).toBe(false);
    expect(isSameLocalOrigin('evil.example:4317', 'http://evil.example:4317')).toBe(false);
  });

  it('rejects a cross-origin upgrade, a missing Origin, another local port, and a foreign Host', async () => {
    const q = terminalQuery({ purpose: 'google' });
    await expect(connect(port, q, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
    await expect(connect(port, q, { origin: null })).rejects.toThrow('HTTP 403');
    await expect(connect(port, q, { origin: 'http://localhost:3000' })).rejects.toThrow('HTTP 403');
    await expect(connect(port, q, { origin: 'http://evil.example', host: 'evil.example' })).rejects.toThrow('HTTP 403');
    expect(tty.execs).toHaveLength(0);
    expect(cli.calls).toHaveLength(0);
  });

  it('refuses an unknown purpose and never takes a container name from the browser', async () => {
    const c = await connect(port, `purpose=shell&container=${RT_ACC.name}&cmd=bash`);
    expect(await c.closed).toBe(1008);
    expect(c.messages).toEqual([{ type: 'error', message: 'ACC does not know that terminal purpose.' }]);
    expect(tty.execs).toHaveLength(0);
  });

  it('signs in to Google from an alert and records the sign-in time for the reminders', async () => {
    const a = ctx.alerts.raise({ kind: 'signin', title: 'Sign in to Google Cloud', fixCommand: 'gcloud auth login --update-adc', runtimeId: RT_REPO.name, dedupeKey: 'signin:gcloud:test', meta: { check: 'gcloud' } });
    const recorded: unknown[] = [];
    ctx.bus.subscribe((e) => {
      if (e.type === 'signin.recorded') recorded.push(e.data);
    });
    const c = await connect(port, `${terminalQuery({ purpose: 'signin-alert', id: String(a.id) })}&cols=90&rows=20`);
    await until(() => c.messages.some((m) => m.type === 'state' && m.state === 'connected'));
    expect(c.messages[0]).toMatchObject({ type: 'info', info: { container: RT_REPO.name, user: 'vscode', title: 'Sign in to Google Cloud' } });
    expect(tty.last.spec).toMatchObject({ container: RT_REPO.containerId, cols: 90, rows: 20 });
    c.ws.send(JSON.stringify({ type: 'input', data: 'exit' }));
    expect(await c.closed).toBe(1000);
    const exit = c.messages.find((m) => m.type === 'exit');
    expect(exit).toMatchObject({ type: 'exit', code: 0, signedIn: true });
    expect(ctx.auth.settings.lastSignInAt()).not.toBeNull();
    expect(recorded).toEqual([expect.objectContaining({ source: 'terminal' })]);
  });

  it("signs in a GitHub account's volume in a throwaway container and checks the volume afterward", async () => {
    const c = await connect(port, terminalQuery({ purpose: 'github-volume', id: 'personal' }));
    await until(() => c.messages.some((m) => m.type === 'state' && m.state === 'connected'));
    const run = cli.started[0]!;
    expect(FakeTerminalDocker.terminalMounts(run)).toEqual([`type=volume,source=${VOL.personal},target=/home/vscode/.config/gh`]);
    expect(run.join(' ')).not.toContain(VOL.work);
    expect(run.join(' ')).not.toContain('acc-test-m21-gh-shared');
    // gh writes the login into the volume, then exits.
    cli.volumes.set(VOL.personal, [LOGIN.personal]);
    tty.last.exit(0);
    expect(await c.closed).toBe(1000);
    const exit = c.messages.find((m) => m.type === 'exit');
    expect(exit).toMatchObject({ code: 0, note: `GitHub accepted the login of ${LOGIN.personal}.` });
    expect(ctx.accounts.list()[0]).toMatchObject({ id: 'personal', secretConfigured: true, lastCheck: { ok: true } });
    expect(cli.live.size).toBe(0);
  });

  it('closes the exec when the browser closes the socket', async () => {
    const c = await connect(port, terminalQuery({ purpose: 'google' }));
    await until(() => c.messages.some((m) => m.type === 'state' && m.state === 'connected'));
    c.ws.close();
    await until(() => cli.execs.length === 1);
    expect(cli.execs[0]!.join(' ')).toContain('kill -HUP');
    await until(() => ctx.terminals.openCount === 0);
  });

  it('never logs or stores what the terminal carries', async () => {
    const SECRET_IN = 'ya29.FAKE-typed-code-4c1d';
    const SECRET_OUT = 'gho_FAKEprintedTOKEN99999';
    const c = await connect(port, terminalQuery({ purpose: 'google' }));
    await until(() => c.messages.some((m) => m.type === 'state' && m.state === 'connected'));
    c.ws.send(JSON.stringify({ type: 'input', data: SECRET_IN }));
    tty.last.print(`Your token is ${SECRET_OUT}\r\n`);
    await until(() => c.output().includes(SECRET_OUT) && c.output().includes(SECRET_IN));
    tty.failNext = null;
    tty.last.exit(0);
    await c.closed;
    await ctx.close();
    // ctx.close() closed the database. A second close in afterEach is harmless.
    ctx.close = async () => {};
    const files = [f.config.dbPath, `${f.config.dbPath}-wal`, `${f.config.dbPath}-shm`].filter((p) => existsSync(p));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const bytes = readFileSync(file);
      expect(bytes.includes(Buffer.from(SECRET_IN))).toBe(false);
      expect(bytes.includes(Buffer.from(SECRET_OUT))).toBe(false);
    }
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(SECRET_IN);
    expect(allLogs).not.toContain(SECRET_OUT);
  });
});
