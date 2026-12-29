// The alert service and its event wiring (spec sections 5 item 10, 6.8 item 4, and 6.9).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../src/server/alerts/clock.js';
import { createContext, type AppContext } from '../src/server/context.js';
import type { ServerEvent } from '../src/shared/events.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { insertConversation, insertProject, insertPrompt } from './helpers/alerts.js';

describe('AlertService', () => {
  let f: Fixture;
  let ctx: AppContext;
  let clock: FakeClock;
  let events: ServerEvent[];

  beforeEach(() => {
    f = makeFixture();
    clock = new FakeClock('2026-12-23T15:00:00.000Z');
    ctx = createContext(f.config, { describer: new FakeDescriber(), clock });
    events = [];
    ctx.bus.subscribe((e) => events.push(e));
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  it('raises, lists, and counts alerts, and publishes events', () => {
    const a = ctx.alerts.raise({ kind: 'container_choice', title: 'Done' });
    expect(a).toMatchObject({ kind: 'container_choice', status: 'open', postponed: false, createdAt: '2026-12-23T15:00:00.000Z' });
    expect(ctx.alerts.counts()).toEqual({ needYou: 1, later: 0, openFindings: 0 });
    expect(events.map((e) => e.type)).toEqual(['alert.raised', 'alerts.counts']);
    expect(events[1]!.data).toEqual({ needYou: 1, later: 0, openFindings: 0 });
  });

  it('keeps one open alert per dedupe key and allows a new one after it resolves', () => {
    const first = ctx.alerts.raise({ kind: 'signin', title: 'Sign in', dedupeKey: 'signin:gcloud:volume:gcloud-config' });
    const again = ctx.alerts.raise({ kind: 'signin', title: 'Sign in again', dedupeKey: 'signin:gcloud:volume:gcloud-config' });
    expect(again.id).toBe(first.id);
    expect(again.title).toBe('Sign in again');
    expect(ctx.alerts.counts().needYou).toBe(1);
    ctx.alerts.resolve(first.id);
    const third = ctx.alerts.raise({ kind: 'signin', title: 'Sign in', dedupeKey: 'signin:gcloud:volume:gcloud-config' });
    expect(third.id).not.toBe(first.id);
  });

  it('stores references only when their rows exist', () => {
    const projectId = insertProject(ctx.db, 'alpha');
    const a = ctx.alerts.raise({ kind: 'question', title: 'Q', projectId, conversationId: 999, promptId: 555 });
    expect(a.projectId).toBe(projectId);
    expect(a.conversationId).toBeNull();
    expect(a.promptId).toBeNull();
  });

  it('postpones an alert into Later until Dave opens it', () => {
    const a = ctx.alerts.raise({ kind: 'question', title: 'Q' });
    const b = ctx.alerts.raise({ kind: 'container_choice', title: 'T' });
    ctx.alerts.postpone(a.id);
    let list = ctx.alerts.list();
    expect(list.needYou.map((x) => x.id)).toEqual([b.id]);
    expect(list.later.map((x) => x.id)).toEqual([a.id]);
    expect(list.counts).toEqual({ needYou: 1, later: 1, openFindings: 0 });

    // The same key raised again does not end the postponement.
    ctx.alerts.raise({ kind: 'signin', title: 'S', dedupeKey: 'k' });
    ctx.alerts.postpone(ctx.alerts.findOpen('k')!.id);
    ctx.alerts.raise({ kind: 'signin', title: 'S2', dedupeKey: 'k' });
    expect(ctx.alerts.findOpen('k')!.postponed).toBe(true);

    // The next alert never comes from Later.
    ctx.alerts.resolve(b.id);
    expect(ctx.alerts.next()).toBeNull();

    // Opening ends the postponement.
    clock.advanceMinutes(5);
    const opened = ctx.alerts.open(a.id)!;
    expect(opened.postponed).toBe(false);
    expect(opened.openedAt).toBe('2026-12-23T15:05:00.000Z');
    list = ctx.alerts.list();
    expect(list.needYou.map((x) => x.id)).toEqual([a.id]);
  });

  it('a bump moves an alert back to the top and out of Later', () => {
    const signin = ctx.alerts.raise({ kind: 'signin', title: 'S' });
    clock.advanceMinutes(1);
    const reminder = ctx.alerts.raise({ kind: 'signin_reminder', title: 'R', dedupeKey: 'r' });
    expect(ctx.alerts.list().needYou.map((x) => x.id)).toEqual([signin.id, reminder.id]);
    ctx.alerts.postpone(reminder.id);
    clock.advanceMinutes(60);
    ctx.alerts.raise({ kind: 'signin_reminder', title: 'R', dedupeKey: 'r', bump: true });
    expect(ctx.alerts.list().needYou.map((x) => x.id)).toEqual([reminder.id, signin.id]);
  });

  it('resolve returns the next alert in order', () => {
    const task = ctx.alerts.raise({ kind: 'container_choice', title: 'T' });
    const question = ctx.alerts.raise({ kind: 'question', title: 'Q' });
    const perm = ctx.alerts.raise({ kind: 'permission', title: 'P' });
    expect(ctx.alerts.resolve(question.id)).toMatchObject({ nextAlertId: perm.id });
    expect(ctx.alerts.resolve(perm.id)).toMatchObject({ nextAlertId: task.id });
    expect(ctx.alerts.resolve(task.id)).toMatchObject({ nextAlertId: null });
    expect(ctx.alerts.resolve(task.id)).toBeNull();
    const resolved = events.filter((e) => e.type === 'alert.resolved');
    expect(resolved).toHaveLength(3);
  });

  it('moves permission prompts between ranks as helpers start and stop', () => {
    const projectId = insertProject(ctx.db);
    const conv = insertConversation(ctx.db, projectId);
    const busy = ctx.alerts.raise({ kind: 'permission', title: 'busy', conversationId: conv, helpersActive: true });
    clock.advanceMinutes(1);
    const blocked = ctx.alerts.raise({ kind: 'permission', title: 'blocked', helpersActive: false });
    expect(ctx.alerts.list().needYou.map((x) => x.id)).toEqual([blocked.id, busy.id]);
    ctx.alerts.setHelpersActive(conv, false);
    expect(ctx.alerts.list().needYou.map((x) => x.id)).toEqual([busy.id, blocked.id]);
  });
});

describe('alert wiring', () => {
  let f: Fixture;
  let ctx: AppContext;
  let clock: FakeClock;

  beforeEach(() => {
    f = makeFixture();
    clock = new FakeClock('2026-12-23T15:00:00.000Z');
    ctx = createContext(f.config, { describer: new FakeDescriber(), clock });
  });
  afterEach(() => {
    ctx.close();
    f.cleanup();
  });

  it('turns prompt events into alerts and resolves them when answered', () => {
    const projectId = insertProject(ctx.db, 'sample-notes/chore-planner');
    const conv = insertConversation(ctx.db, projectId);
    const promptId = insertPrompt(ctx.db, conv, projectId, 'question');
    ctx.bus.publish('prompt.created', { promptId, conversationId: conv, projectId, kind: 'question', helpersActive: false, summary: 'Which flight?' });
    const alert = ctx.alerts.findOpen(`prompt:${promptId}`)!;
    expect(alert).toMatchObject({
      kind: 'question',
      title: 'Question from sample-notes/chore-planner',
      body: 'Which flight?',
      promptId,
      conversationId: conv,
      projectId,
    });

    ctx.bus.publish('prompt.updated', { promptId, answerInVscode: true });
    expect(ctx.alerts.get(alert.id)!.meta.answerInVscode).toBe(true);

    ctx.bus.publish('prompt.answered', { promptId, outcome: 'answered' });
    expect(ctx.alerts.get(alert.id)!.status).toBe('resolved');
  });

  it('makes a new prompt from a postponed conversation a new, unpostponed alert', () => {
    ctx.bus.publish('prompt.created', { promptId: 1, conversationId: 7, projectId: null, kind: 'permission', helpersActive: false });
    const first = ctx.alerts.findOpen('prompt:1')!;
    ctx.alerts.postpone(first.id);
    ctx.bus.publish('prompt.created', { promptId: 2, conversationId: 7, projectId: null, kind: 'permission', helpersActive: false });
    const second = ctx.alerts.findOpen('prompt:2')!;
    expect(second.id).not.toBe(first.id);
    expect(second.postponed).toBe(false);
    expect(ctx.alerts.counts()).toEqual({ needYou: 1, later: 1, openFindings: 0 });
  });

  it('updates helper state from conversation events', () => {
    const projectId = insertProject(ctx.db);
    const conv = insertConversation(ctx.db, projectId);
    ctx.bus.publish('prompt.created', { promptId: 3, conversationId: conv, projectId, kind: 'permission', helpersActive: true, toolName: 'Bash' });
    const a = ctx.alerts.findOpen('prompt:3')!;
    expect(a.title).toMatch(/Permission needed in .*: Bash/);
    ctx.bus.publish('conversation.helpers', { conversationId: conv, activeHelpers: 0 });
    expect(ctx.alerts.get(a.id)!.helpersActive).toBe(false);
    ctx.bus.publish('conversation.state', { conversationId: conv, state: 'waiting', activeHelpers: 2 });
    expect(ctx.alerts.get(a.id)!.helpersActive).toBe(true);
  });

  it('raises a conversation error and resolves it when the conversation runs again', () => {
    ctx.bus.publish('conversation.state', { conversationId: 11, state: 'error', error: 'API overloaded' });
    const a = ctx.alerts.findOpen('conversation-error:11')!;
    expect(a).toMatchObject({ kind: 'conversation_error', body: 'API overloaded' });
    ctx.bus.publish('conversation.state', { conversationId: 11, state: 'running' });
    expect(ctx.alerts.get(a.id)!.status).toBe('resolved');
  });

  it('merges needed sign-ins from conversations into one shared Google alert (spec 6.8, items 1 and 4)', () => {
    ctx.bus.publish('conversation.state', { conversationId: 1, state: 'needs_signin', errorCode: 'cloud_credential_error' });
    ctx.bus.publish('conversation.state', { conversationId: 2, state: 'needs_signin', errorCode: 'authentication_failed' });
    const open = ctx.alerts.openWhere({ kind: 'signin' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ fixCommand: 'gcloud auth login --update-adc', title: 'Sign in to Google Cloud' });
    expect(open[0]!.meta.conversations).toEqual([1, 2]);
  });

  it('keeps a finished reply out of "needs you" and every count, and clears it when Dave goes on', () => {
    ctx.bus.publish('task.done', { taskId: 4, projectId: 1, title: 'Fix login' });
    const list = ctx.alerts.list();
    expect(list.needYou).toEqual([]);
    expect(list.review.map((a) => a.title)).toEqual(['Ready to review: Fix login']);
    expect(ctx.alerts.counts()).toMatchObject({ needYou: 0, later: 0 });
    expect(ctx.alerts.next()).toBeNull();
    ctx.bus.publish('task.updated', { taskId: 4, projectId: 1, status: 'waiting' });
    expect(ctx.alerts.list().review).toHaveLength(1);
    ctx.bus.publish('task.updated', { taskId: 4, projectId: 1, status: 'active' });
    expect(ctx.alerts.list().review).toEqual([]);
  });

  it('raises a closing question until Dave replies', () => {
    ctx.bus.publish('conversation.question', { conversationId: 3, projectId: 1, taskId: null, question: 'Should I commit this?' });
    expect(ctx.alerts.list().needYou).toMatchObject([{ kind: 'question', body: 'Should I commit this?', promptId: null, meta: { closingQuestion: true } }]);
    ctx.bus.publish('conversation.state', { conversationId: 3, state: 'idle' });
    expect(ctx.alerts.counts().needYou).toBe(1);
    ctx.bus.publish('conversation.state', { conversationId: 3, state: 'running' });
    expect(ctx.alerts.counts().needYou).toBe(0);
  });

  it('raises and resolves runtime failures, finished tasks, and container choices', () => {
    ctx.bus.publish('runtime.failed', { runtimeId: 'acc-alpha', error: 'docker start failed' });
    expect(ctx.alerts.findOpen('runtime-failed:acc-alpha')).toMatchObject({ kind: 'runtime_failed', runtimeId: 'acc-alpha' });
    ctx.bus.publish('runtime.ready', { runtimeId: 'acc-alpha' });
    expect(ctx.alerts.findOpen('runtime-failed:acc-alpha')).toBeNull();

    ctx.bus.publish('task.done', { taskId: 4, projectId: 1, title: 'Fix login' });
    expect(ctx.alerts.findOpen('task-done:4')).toMatchObject({ kind: 'task_done', title: 'Ready to review: Fix login' });

    const projectId = insertProject(ctx.db, 'demo-app');
    ctx.db.prepare('UPDATE projects SET container_choice_pending = 1 WHERE id = ?').run(projectId);
    ctx.bus.publish('project.updated', { projectId });
    expect(ctx.alerts.findOpen(`container-choice:${projectId}`)).toMatchObject({ kind: 'container_choice', projectId });
    ctx.db.prepare('UPDATE projects SET container_choice_pending = 0 WHERE id = ?').run(projectId);
    ctx.bus.publish('project.updated', { projectId });
    expect(ctx.alerts.findOpen(`container-choice:${projectId}`)).toBeNull();
  });
});
