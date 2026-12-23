// The auth monitor (spec section 6.8, items 2 to 5, and section 6.10, item 6).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../src/server/alerts/clock.js';
import { readSfOrgs } from '../src/server/auth/monitor.js';
import type { MonitoredRuntime } from '../src/server/auth/runtime-exec.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { FakeExec, FakeRuntimes, fail, insertProject, missing, ok } from './helpers/alerts.js';

const EXPIRED = 'ERROR: (gcloud.auth.application-default.print-access-token) Reauthentication failed. cannot prompt during non-interactive execution.';

describe('AuthMonitor', () => {
  let f: Fixture;
  let ctx: AppContext;
  let clock: FakeClock;
  let exec: FakeExec;
  let runtimes: FakeRuntimes;
  let events: ServerEvent[];

  const alpha: MonitoredRuntime = {
    id: 'acc-alpha',
    projects: [{ projectId: 0, cwd: '/workspaces/alpha' }],
    volumes: { gcloud: 'gcloud-config', gh: 'gh-config-personal' },
  };
  const beta: MonitoredRuntime = {
    id: 'acc-beta',
    projects: [{ projectId: 0, cwd: '/workspaces/beta' }],
    volumes: { gcloud: 'gcloud-config', gh: 'gh-config-work' },
  };

  beforeEach(() => {
    f = makeFixture();
    clock = new FakeClock('2026-12-23T15:00:00.000Z');
    exec = new FakeExec();
    runtimes = new FakeRuntimes([alpha, beta]);
    ctx = createContext(f.config, { describer: new FakeDescriber(), clock, runtimeExec: exec, runtimeSource: runtimes });
    events = [];
    ctx.bus.subscribe((e) => events.push(e));
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  it('runs the gcloud and gh checks in every running runtime', async () => {
    const outcomes = await ctx.auth.monitor.runAll();
    expect(outcomes.map((o) => `${o.runtimeId}:${o.check}:${o.status}`)).toEqual([
      'acc-alpha:gcloud:pass',
      'acc-alpha:gh:pass',
      'acc-beta:gcloud:pass',
      'acc-beta:gh:pass',
    ]);
    expect(exec.callsFor('gcloud')[0]!.argv).toEqual(['gcloud', 'auth', 'application-default', 'print-access-token']);
    expect(exec.callsFor('gh')[0]!.argv).toEqual(['gh', 'auth', 'status']);
    expect(exec.calls[0]!.opts?.cwd).toBe('/workspaces/alpha');
    expect(ctx.alerts.counts().needYou).toBe(0);
  });

  it('raises one alert that names the runtime and the fix when an expired gcloud login is shared (Phase 2 acceptance)', async () => {
    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail(EXPIRED) : ok());
    await ctx.auth.monitor.runAll();
    const open = ctx.alerts.openWhere({ kind: 'signin' });
    expect(open).toHaveLength(1);
    const alert = open[0]!;
    expect(alert).toMatchObject({
      title: 'Sign in to Google Cloud',
      fixCommand: 'gcloud auth login --update-adc',
      runtimeId: 'acc-alpha',
      dedupeKey: 'signin:gcloud:volume:gcloud-config',
    });
    expect(alert.body).toContain('acc-alpha, acc-beta');
    expect(alert.body).toContain('gcloud-config');
    expect(alert.body).toContain('Reauthentication failed');
    expect(alert.meta).toMatchObject({ check: 'gcloud', runtimes: ['acc-alpha', 'acc-beta'] });

    // A second failing run keeps the one alert.
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })).toHaveLength(1);
  });

  it('resolves the alert and records the sign-in time when the check passes again', async () => {
    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail(EXPIRED) : ok());
    await ctx.auth.monitor.runAll();
    expect(ctx.auth.settings.lastSignInAt()).toBeNull();

    clock.advanceMinutes(15);
    exec.respond = () => ok('ya29.token');
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })).toHaveLength(0);
    expect(ctx.auth.settings.lastSignInAt()).toBe('2026-12-23T15:15:00.000Z');
    expect(events.find((e) => e.type === 'signin.recorded')?.data).toEqual({ at: '2026-12-23T15:15:00.000Z', source: 'auth_check' });
  });

  it('records no sign-in time when the check never failed', async () => {
    await ctx.auth.monitor.runAll();
    expect(ctx.auth.settings.lastSignInAt()).toBeNull();
  });

  it('records the sign-in even after Dave dismissed the failure alert', async () => {
    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail(EXPIRED) : ok());
    await ctx.auth.monitor.runAll();
    ctx.alerts.resolve(ctx.alerts.openWhere({ kind: 'signin' })[0]!.id);
    exec.respond = () => ok();
    await ctx.auth.monitor.runAll();
    expect(ctx.auth.settings.lastSignInAt()).not.toBeNull();
  });

  it('takes the sign-in time from the ADC file, so a sign-in while the old one still works counts', async () => {
    const written = Date.parse('2026-12-23T14:40:00.000Z') / 1000;
    exec.respond = (_rt, argv) => (argv[0] === 'sh' ? ok(`${written}\n`) : ok());
    await ctx.auth.monitor.runAll();
    const stat = exec.callsFor('sh')[0]!;
    expect(stat.argv[2]).toContain('application_default_credentials.json');
    expect(ctx.auth.settings.lastSignInAt()).toBe('2026-12-23T14:40:00.000Z');

    // An unchanged file records nothing new.
    const before = events.filter((e) => e.type === 'signin.recorded').length;
    clock.advanceMinutes(15);
    await ctx.auth.monitor.runAll();
    expect(events.filter((e) => e.type === 'signin.recorded')).toHaveLength(before);
  });

  it('a fresh sign-in seen in the ADC file resolves an open reminder', async () => {
    ctx.auth.settings.set({ timeZone: 'America/Chicago' });
    ctx.auth.settings.setLastSignInAt(new Date('2026-12-23T12:00:00.000Z')); // 06:00 in Chicago, ends 22:00.
    clock.set('2026-12-23T22:00:00.000Z');
    ctx.auth.reminders.tick();
    clock.set('2026-12-23T23:00:00.000Z'); // 17:00 in Chicago.
    ctx.auth.reminders.tick();
    expect(ctx.auth.reminders.current()).toMatchObject({ title: 'Sign in for the night' });

    clock.set('2026-12-23T23:20:00.000Z');
    const written = Date.parse('2026-12-23T23:15:00.000Z') / 1000;
    exec.respond = (_rt, argv) => (argv[0] === 'sh' ? ok(String(written)) : ok());
    await ctx.auth.monitor.runAll();
    expect(ctx.auth.reminders.current()).toBeNull();
    expect(ctx.auth.settings.lastSignInAt()).toBe('2026-12-23T23:15:00.000Z');
  });

  it('keys GitHub alerts by the login volume, so two accounts give two alerts', async () => {
    exec.respond = (_rt, argv) => (argv[0] === 'gh' ? fail('You are not logged into any GitHub hosts.') : ok());
    await ctx.auth.monitor.runAll();
    const open = ctx.alerts.openWhere({ kind: 'signin' });
    expect(open.map((a) => a.dedupeKey).sort()).toEqual(['signin:gh:volume:gh-config-personal', 'signin:gh:volume:gh-config-work']);
    expect(open[0]).toMatchObject({ title: 'Sign in to GitHub', fixCommand: 'gh auth login' });
  });

  it('keys an alert to the runtime when the runtime reports no shared volume', async () => {
    runtimes.runtimes = [{ id: 'vsc-portal', projects: [{ projectId: 0, cwd: '/workspaces/portal' }] }];
    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail(EXPIRED) : ok());
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })[0]!.dedupeKey).toBe('signin:gcloud:runtime:vsc-portal');
  });

  it('skips a missing command and raises nothing when a command cannot run', async () => {
    exec.respond = (rt, argv) => {
      if (argv[0] === 'gh') return missing();
      if (rt.id === 'acc-beta') return new Error('container is not running');
      return ok();
    };
    const outcomes = await ctx.auth.monitor.runAll();
    expect(outcomes.map((o) => `${o.runtimeId}:${o.check}:${o.status}`)).toEqual([
      'acc-alpha:gcloud:pass',
      'acc-alpha:gh:absent',
      'acc-beta:gcloud:error',
      'acc-beta:gh:absent',
    ]);
    expect(ctx.alerts.counts().needYou).toBe(0);
    expect(ctx.auth.monitor.status().outcomes).toHaveLength(4);
  });

  it('checks each Salesforce org from .sf/config.json, only where sf exists', async () => {
    f.write('sales/.sf/config.json', JSON.stringify({ 'target-org': 'acme-prod', 'target-dev-hub': 'devhub' }));
    const projectId = insertProject(ctx.db, 'sales', { containerPath: `${f.workspace}/sales` });
    runtimes.runtimes = [{ id: 'acc-sales', projects: [{ projectId, cwd: '/workspaces/sales' }], volumes: { sf: 'sf-config' } }];
    exec.respond = (_rt, argv) => {
      if (argv[0] !== 'sf') return ok();
      if (argv[4] === 'acme-prod') return fail('Error (1): No authorization information found for acme-prod.');
      return ok(JSON.stringify({ status: 0, result: { connectedStatus: 'Connected' } }));
    };
    await ctx.auth.monitor.runAll();
    expect(exec.callsFor('sf').map((c) => c.argv)).toEqual([
      ['sf', 'org', 'display', '--target-org', 'acme-prod', '--json'],
      ['sf', 'org', 'display', '--target-org', 'devhub', '--json'],
    ]);
    const open = ctx.alerts.openWhere({ kind: 'signin' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      title: 'Sign in to Salesforce org acme-prod',
      fixCommand: 'sf org login web --alias acme-prod',
      dedupeKey: 'signin:sf:volume:sf-config:acme-prod',
      projectId,
    });

    // An org whose token stopped working can still exit 0.
    exec.respond = (_rt, argv) =>
      argv[0] === 'sf' ? ok(JSON.stringify({ status: 0, result: { connectedStatus: 'RefreshTokenAuthError' } })) : ok();
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })).toHaveLength(2);

    // Without sf, the monitor tries once and stops.
    exec.calls = [];
    exec.respond = (_rt, argv) => (argv[0] === 'sf' ? missing() : ok());
    await ctx.auth.monitor.runAll();
    expect(exec.callsFor('sf')).toHaveLength(1);
  });

  it('runs git ls-remote origin in Bitbucket projects only', async () => {
    const bb = insertProject(ctx.db, 'acme/portal', { gitRemote: 'https://bitbucket.org/octoworks/portal.git' });
    const gh = insertProject(ctx.db, 'mine/app', { gitRemote: 'https://github.com/octo-personal/app.git' });
    runtimes.runtimes = [
      {
        id: 'acc-portal',
        projects: [
          { projectId: bb, cwd: '/workspaces/portal' },
          { projectId: gh, cwd: '/workspaces/app' },
        ],
        volumes: { bitbucket: 'bitbucket-config' },
      },
    ];
    exec.respond = (_rt, argv) => (argv[0] === 'git' ? fail('remote: Invalid credentials') : ok());
    await ctx.auth.monitor.runAll();
    const git = exec.callsFor('git');
    expect(git).toHaveLength(1);
    expect(git[0]).toMatchObject({ argv: ['git', 'ls-remote', 'origin'], opts: { cwd: '/workspaces/portal', env: { GIT_TERMINAL_PROMPT: '0' } } });
    expect(ctx.alerts.findOpen('signin:bitbucket:volume:bitbucket-config')).toMatchObject({ title: 'Bitbucket access failed' });
  });

  it('checks a runtime once before its first conversation', async () => {
    await ctx.auth.monitor.beforeFirstConversation(alpha);
    await ctx.auth.monitor.beforeFirstConversation(alpha);
    expect(exec.callsFor('gcloud')).toHaveLength(1);
    ctx.bus.publish('runtime.ready', { runtimeId: 'acc-alpha' });
    await ctx.auth.monitor.beforeFirstConversation(alpha);
    expect(exec.callsFor('gcloud')).toHaveLength(2);
  });

  it('joins a conversation sign-in to the shared alert and lets a passing check resolve it', async () => {
    await ctx.auth.monitor.runAll(); // The monitor learns the runtimes and their volumes.
    exec.respond = (_rt, argv) => (argv[0] === 'gcloud' ? fail(EXPIRED) : ok());
    ctx.bus.publish('conversation.state', { conversationId: 5, state: 'needs_signin', errorCode: 'authentication_failed', runtimeId: 'acc-beta' });
    const alert = ctx.alerts.findOpen('signin:gcloud:volume:gcloud-config')!;
    expect(alert.meta.conversations).toEqual([5]);
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })).toHaveLength(1);

    exec.respond = () => ok();
    await ctx.auth.monitor.runAll();
    expect(ctx.alerts.openWhere({ kind: 'signin' })).toHaveLength(0);
    expect(ctx.auth.settings.lastSignInAt()).toBe('2026-12-23T15:00:00.000Z');
  });
});

describe('readSfOrgs', () => {
  it('reads target-org and target-dev-hub and ignores a missing or broken file', () => {
    const f = makeFixture();
    try {
      f.write('a/.sf/config.json', JSON.stringify({ 'target-org': 'x', 'target-dev-hub': 'x', other: 'y' }));
      f.write('b/.sf/config.json', '{not json');
      expect(readSfOrgs(`${f.workspace}/a`)).toEqual(['x']);
      expect(readSfOrgs(`${f.workspace}/b`)).toEqual([]);
      expect(readSfOrgs(`${f.workspace}/c`)).toEqual([]);
    } finally {
      f.cleanup();
    }
  });
});
