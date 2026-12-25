// Pure logic of the setup screen and its banner (Phase 8 spec section 4), in src/web/lib/setup-logic.ts.
import { describe, expect, it } from 'vitest';
import { createLatest } from '../src/web/lib/latest.js';
import type { AccountView } from '../src/shared/account-model.js';
import { OPTIONAL_ITEMS, READINESS_CHECKS, SYSTEM_CHECKS, type ReadinessCheck, type ReadinessCheckId, type SetupStatus } from '../src/shared/setup.js';
import {
  canOpenStep,
  failingChecks,
  itemState,
  notReadyBody,
  openItems,
  resolveStep,
  routeMode,
  signinBlocked,
  stepLabel,
  stepOfCheck,
  stepState,
  type SetupFacts,
} from '../src/web/lib/setup-logic.js';

type State = ReadinessCheck['state'];
const make = (over: Partial<Record<ReadinessCheckId, State>> = {}, rest: Partial<SetupStatus> = {}): SetupStatus => ({
  complete: false,
  ready: false,
  checks: READINESS_CHECKS.map((id) => ({ id, title: id, state: over[id] ?? 'pass', message: 'm', fix: null, checkedAt: null })),
  skipped: [],
  prefill: { provider: null, accounts: [] },
  ...rest,
});
const facts: SetupFacts = { accounts: [], ownerCount: 0, phoneAlerts: false, projectCount: 0 };
const idle = new Set<ReadinessCheckId>();
const acct = (id: string, kind: AccountView['kind']) => ({ id, kind }) as AccountView;

describe('the setup steps', () => {
  it('maps every check to the step that fixes it', () => {
    expect(SYSTEM_CHECKS.map(stepOfCheck).every((s) => s === 'system')).toBe(true);
    expect(stepOfCheck('provider')).toBe('provider');
    expect(stepOfCheck('version-control')).toBe('version-control');
  });

  it('names each state', () => {
    expect(stepState(make(), 'system', facts, idle)).toBe('done');
    expect(stepState(make({ docker: 'fail', workspace: 'unchecked' }), 'system', facts, idle)).toBe('failed');
    expect(stepState(make({ docker: 'fail' }), 'system', facts, new Set(['docker'] as const))).toBe('checking');
    expect(stepState(make({ provider: 'unchecked' }), 'provider', facts, idle)).toBe('needs-you');
    expect(stepLabel('needs-you', true)).toBe('Needs you');
    expect(stepLabel('needs-you', false)).toBe('Not yet');
    expect(stepLabel('failed', false)).toBe('Not yet');
    expect(stepLabel('failed', true)).toBe('Failed');
    expect(stepLabel('done', false)).toBe('Done');
  });

  it('shows an image build on the server as in progress', () => {
    const s = make({ 'runner-image': 'unchecked' });
    s.checks.find((c) => c.id === 'runner-image')!.running = true;
    expect(stepState(s, 'system', facts, idle)).toBe('checking');
    expect(canOpenStep(s, 'provider')).toBe(false);
    expect(signinBlocked(s)).toContain('That takes a few minutes');
    expect(signinBlocked(make({ 'runner-image': 'fail' }))).toContain('Fix that check');
    expect(signinBlocked(make())).toBeNull();
    expect(signinBlocked(null)).toBeNull();
  });

  it('blocks every step after a required one that has not passed', () => {
    const s = make({ provider: 'fail' });
    expect(canOpenStep(s, 'system')).toBe(true);
    expect(canOpenStep(s, 'provider')).toBe(true);
    expect(canOpenStep(s, 'version-control')).toBe(false);
    expect(canOpenStep(s, 'first-project')).toBe(false);
    expect(canOpenStep(make(), 'first-project')).toBe(true);
  });

  it('opens any required step once setup is complete, so the banner can link to it', () => {
    const s = make({ provider: 'fail', 'version-control': 'fail' }, { complete: true });
    expect(resolveStep(s, 'version-control')).toBe('version-control');
    expect(resolveStep(s, 'first-project')).toBe('provider');
  });

  it('falls back to the first step that needs Dave', () => {
    expect(resolveStep(make({ provider: 'unchecked' }), 'optional')).toBe('provider');
    expect(resolveStep(make(), null)).toBe('optional');
    expect(resolveStep(make(), 'nonsense')).toBe('optional');
    expect(resolveStep(make({}, { complete: true }), null)).toBe('system');
  });
});

describe('the optional items', () => {
  it('counts a saved value as done, even after a skip', () => {
    const s = make({}, { skipped: ['asana', 'owner-map'] });
    expect(itemState('asana', s, facts)).toBe('skipped');
    expect(itemState('asana', s, { ...facts, accounts: [acct('a', 'asana')] })).toBe('done');
    expect(itemState('more-accounts', s, { ...facts, accounts: [acct('g', 'github'), acct('a', 'asana')] })).toBe('open');
    expect(openItems(s, facts)).toEqual(['more-accounts', 'phone-alerts']);
  });

  it('is skipped only when Dave skipped every item', () => {
    expect(stepState(make(), 'optional', facts, idle)).toBe('needs-you');
    const s = make({}, { skipped: [...OPTIONAL_ITEMS] });
    expect(stepState(s, 'optional', facts, idle)).toBe('skipped');
    expect(stepState(s, 'optional', { ...facts, phoneAlerts: true }, idle)).toBe('done');
    expect(stepState(s, 'first-project', facts, idle)).toBe('needs-you');
    expect(stepState({ ...s, complete: true }, 'first-project', facts, idle)).toBe('skipped');
  });
});

describe('the takeover, the banner, and the 409', () => {
  it('takes over every page until setup is complete, except the linked Settings sections', () => {
    const open = { complete: false };
    expect(['/', '/projects/add', '/tasks/4', '/setup'].map((p) => routeMode(p, open))).toEqual(['setup', 'setup', 'setup', 'setup']);
    expect(routeMode('/settings', open)).toBe('settings-part');
    expect(routeMode('/settings', { complete: true })).toBe('page');
    expect(routeMode('/setup', { complete: true })).toBe('setup');
    expect(routeMode('/', null)).toBe('page');
  });

  it('names only failed checks, and only after setup is complete', () => {
    const over = { provider: 'fail', docker: 'unchecked' } as const;
    expect(failingChecks(make(over))).toEqual([]);
    expect(failingChecks(make(over, { complete: true })).map((c) => c.id)).toEqual(['provider']);
    expect(failingChecks(null)).toEqual([]);
  });

  it('reads only a setup-not-ready body', () => {
    const body = { error: 'x', code: 'setup-not-ready', failing: [] };
    expect(notReadyBody(body)).toBe(body);
    expect(notReadyBody({ error: 'x', preview: {} })).toBeNull();
    expect(notReadyBody(null)).toBeNull();
  });
});

describe('overlapping answers', () => {
  const later = () => {
    let resolve!: (v: string) => void;
    const promise = new Promise<string>((r) => (resolve = r));
    return { promise, resolve };
  };

  it('reads again when a check answered during the read', async () => {
    const shown: string[] = [];
    const latest = createLatest<string>((v) => shown.push(v));
    const old = later();
    const answers = [old.promise, Promise.resolve('fresh read')];
    const done = latest.read(() => answers.shift()!);
    latest.wrote('check passed');
    old.resolve('not checked');
    await done;
    expect(shown).toEqual(['check passed', 'fresh read']);
  });

  it('drops a read that a later read overtook', async () => {
    const shown: string[] = [];
    const latest = createLatest<string>((v) => shown.push(v));
    const [first, second] = [later(), later()];
    const reads = [latest.read(() => first.promise), latest.read(() => second.promise)];
    second.resolve('new');
    await reads[1];
    first.resolve('old');
    await reads[0];
    expect(shown).toEqual(['new']);
  });
});
