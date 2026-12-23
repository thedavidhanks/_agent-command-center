// The order of the "needs you" list (spec section 6.9, items 5, 6, and 10).
import { describe, expect, it } from 'vitest';
import {
  ALERT_KINDS,
  alertRank,
  compareAlerts,
  countsLabel,
  groupAlerts,
  sortAlerts,
  tabTitle,
  type Alert,
  type AlertKind,
} from '../src/shared/alerts.js';

let nextId = 1;
function a(kind: AlertKind, createdAt: string, extra: Partial<Alert> = {}): Alert {
  return {
    id: nextId++,
    kind,
    title: kind,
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
    createdAt,
    raisedAt: createdAt,
    openedAt: null,
    resolvedAt: null,
    meta: {},
    ...extra,
  };
}

const t = (minute: number) => new Date(Date.UTC(2026, 11, 23, 12, minute)).toISOString();

describe('alert ranks', () => {
  it('follows the spec order, with a blocked permission prompt above one whose helpers still work', () => {
    expect(alertRank({ kind: 'signin', helpersActive: false })).toBe(1);
    expect(alertRank({ kind: 'signin_reminder', helpersActive: false })).toBe(1);
    expect(alertRank({ kind: 'question', helpersActive: false })).toBe(2);
    expect(alertRank({ kind: 'permission', helpersActive: false })).toBe(3);
    expect(alertRank({ kind: 'permission', helpersActive: true })).toBe(4);
    expect(alertRank({ kind: 'runtime_failed', helpersActive: false })).toBe(5);
    expect(alertRank({ kind: 'conversation_error', helpersActive: false })).toBe(5);
    expect(alertRank({ kind: 'container_choice', helpersActive: false })).toBe(6);
    expect(alertRank({ kind: 'task_done', helpersActive: false })).toBe(7);
  });

  it('ranks every kind', () => {
    for (const kind of ALERT_KINDS) expect(alertRank({ kind, helpersActive: false })).toBeGreaterThan(0);
  });
});

describe('sortAlerts', () => {
  it('sorts by kind first, even when a lower kind waited longer', () => {
    const list = [
      a('task_done', t(0)),
      a('container_choice', t(1)),
      a('runtime_failed', t(2)),
      a('permission', t(3), { helpersActive: true }),
      a('permission', t(4), { helpersActive: false }),
      a('question', t(5)),
      a('signin', t(6)),
    ];
    const sorted = sortAlerts(list);
    expect(sorted.map((x) => `${x.kind}${x.kind === 'permission' ? (x.helpersActive ? '+helpers' : '-blocked') : ''}`)).toEqual([
      'signin',
      'question',
      'permission-blocked',
      'permission+helpers',
      'runtime_failed',
      'container_choice',
      'task_done',
    ]);
  });

  it('puts the longest-waiting alert first within one kind', () => {
    const late = a('question', t(30));
    const early = a('question', t(10));
    const middle = a('question', t(20));
    expect(sortAlerts([late, early, middle]).map((x) => x.id)).toEqual([early.id, middle.id, late.id]);
  });

  it('treats a sign-in and a reminder as one rank, and runtime failures and conversation errors as one rank', () => {
    const reminder = a('signin_reminder', t(1));
    const signin = a('signin', t(2));
    expect(sortAlerts([signin, reminder]).map((x) => x.id)).toEqual([reminder.id, signin.id]);
    const err = a('conversation_error', t(3));
    const rt = a('runtime_failed', t(4));
    expect(sortAlerts([rt, err]).map((x) => x.id)).toEqual([err.id, rt.id]);
  });

  it('moves a bumped reminder to the top of its rank', () => {
    const signin = a('signin', t(1));
    const reminder = a('signin_reminder', t(0), { raisedAt: t(50) });
    const question = a('question', t(0));
    expect(sortAlerts([question, signin, reminder]).map((x) => x.id)).toEqual([reminder.id, signin.id, question.id]);
  });

  it('breaks a tie by ID and does not change its input', () => {
    const x = a('question', t(5));
    const y = a('question', t(5));
    const input = [y, x];
    expect(sortAlerts(input).map((z) => z.id)).toEqual([x.id, y.id]);
    expect(input[0]).toBe(y);
    expect(compareAlerts(x, x)).toBe(0);
  });
});

describe('groupAlerts', () => {
  it('splits postponed alerts into Later and leaves out resolved ones', () => {
    const open = a('question', t(1));
    const later = a('signin', t(0), { postponed: true });
    const done = a('signin', t(0), { status: 'resolved' });
    const g = groupAlerts([later, open, done]);
    expect(g.needYou.map((x) => x.id)).toEqual([open.id]);
    expect(g.later.map((x) => x.id)).toEqual([later.id]);
  });
});

describe('labels', () => {
  it('writes the header count and the tab title without postponed alerts', () => {
    expect(countsLabel({ needYou: 3, later: 2 })).toBe('3 need you, 2 later');
    expect(countsLabel({ needYou: 1, later: 0 })).toBe('1 needs you');
    expect(countsLabel({ needYou: 0, later: 0 })).toBe('0 need you');
    expect(tabTitle(3)).toBe('(3) Agent Command Center');
    expect(tabTitle(0)).toBe('Agent Command Center');
  });
});
