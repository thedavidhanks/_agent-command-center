// Unit tests for Home's list and the slash commands (spec sections 6.16,
// item 1, and 6.6, item 10).
import { describe, expect, it } from 'vitest';
import type { Alert } from '../src/shared/alerts.js';
import type { ConversationSummary } from '../src/shared/sessions.js';
import type { OutsideSummary } from '../src/shared/history.js';
import { buildHome, conversationOf, dockStaysFolded, outsideOf, outsideWord, parseSelection, selectionHref, topicOf } from '../src/web/lib/home-logic.js';
import { queueKey } from '../src/web/lib/keyboard.js';
import { accCommand, matchCommands, parseSlash, slashQuery } from '../src/web/lib/slash-logic.js';

const conv = (id: number, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  projectId: 1,
  projectName: 'beta',
  taskId: null,
  taskName: null,
  finished: false,
  title: `Talk ${id}`,
  state: 'idle',
  activeHelpers: 0,
  lastActivityAt: `2026-12-29T10:0${id}:00.000Z`,
  latest: null,
  question: null,
  prompt: null,
  ...over,
});
const alert = (id: number, over: Partial<Alert> = {}): Alert =>
  ({ id, kind: 'permission', title: `Alert ${id}`, projectId: 1, conversationId: null, taskId: null, promptId: null, ...over }) as Alert;

describe('buildHome', () => {
  it('keeps the order of the alerts, and shows a conversation once', () => {
    const home = buildHome({ needYou: [alert(1, { kind: 'signin' }), alert(2, { conversationId: 2 }), alert(3, { conversationId: 2 })], later: [alert(4, { conversationId: 3 }), alert(5, { conversationId: 2 })] }, [conv(1), conv(2), conv(3)]);
    expect(home.needsYou.map((i) => i.key)).toEqual(['a1', 'c2']);
    expect(home.needsYou[1]).toMatchObject({ alerts: [{ id: 2 }, { id: 3 }, { id: 5 }] });
    expect(home.later.map((i) => i.key)).toEqual(['c3']);
    expect(home.groups.flatMap((g) => g.items.map((i) => i.key))).toEqual(['c1']);
  });

  it('lists running conversations of every project as active, in a stable order', () => {
    const run = { state: 'running' as const };
    const list = [conv(1, { ...run, lastActivityAt: '2026-12-29T12:00:00.000Z' }), conv(2, run), conv(3, { ...run, projectId: 2, projectName: 'Alpha', finished: true }), conv(4), conv(5, run)];
    const home = buildHome({ needYou: [alert(1, { conversationId: 5 })], later: [] }, list);
    expect(home.needsYou.map((i) => i.key)).toEqual(['c5']);
    expect(home.active.map((i) => i.key)).toEqual(['c3', 'c2', 'c1']);
    expect(home.groups.flatMap((g) => g.items.map((i) => i.key))).toEqual(['c4']);
  });

  it('puts a finished reply under review, unless its agent works again', () => {
    const list = [conv(1, { taskId: 7 }), conv(2, { taskId: 8, state: 'running' })];
    const home = buildHome({ needYou: [], later: [], review: [alert(1, { kind: 'task_done', taskId: 7 }), alert(2, { kind: 'task_done', taskId: 8 })] }, list);
    expect(home.review.map((i) => i.key)).toEqual(['c1']);
    expect(home.active.map((i) => i.key)).toEqual(['c2']);
    expect(home.groups).toEqual([]);
  });

  it('sorts projects by name and conversations by the latest activity', () => {
    const home = buildHome({ needYou: [], later: [] }, [conv(1), conv(2), conv(3, { projectId: 2, projectName: 'Alpha' })], { '1': 4, '9': 1 }, new Map([[9, 'gamma']]));
    expect(home.groups.map((g) => [g.name, g.items.map((i) => i.key), g.finished])).toEqual([
      ['Alpha', ['c3'], 0],
      ['beta', ['c2', 'c1'], 4],
      ['gamma', [], 1],
    ]);
  });
});

describe('buildHome with outside conversations (spec section 6.16, item 1.7)', () => {
  const SID = (n: number) => `0000000${n}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const out = (n: number, over: Partial<OutsideSummary> = {}): OutsideSummary => ({
    key: `container:${SID(n)}`,
    source: 'container',
    sessionId: SID(n),
    firstPrompt: `outside ${n}`,
    title: null,
    startedAt: `2026-12-28T0${n}:00:00.000Z`,
    updatedAt: `2026-12-29T10:0${n}:30.000Z`,
    sizeBytes: 10,
    cwd: '/workspaces/beta',
    entrypoint: 'claude-vscode',
    live: false,
    liveReasons: [],
    continuedConversationId: null,
    sharedPath: false,
    projectId: 1,
    projectName: 'beta',
    latest: null,
    openPromptIds: [],
    ...over,
  });
  const key = (n: number, projectId = 1) => `o${projectId}:container:${SID(n)}`;

  it('sorts outside conversations by time together with the project group', () => {
    const home = buildHome({ needYou: [], later: [] }, [conv(1), conv(3)], {}, new Map(), [out(2), out(4, { projectId: 2, projectName: 'Alpha' })]);
    expect(home.groups.map((g) => [g.name, g.items.map((i) => i.key)])).toEqual([
      ['Alpha', [key(4, 2)]],
      ['beta', ['c3', key(2), 'c1']],
    ]);
  });

  it('puts a live outside conversation under Active, after ACC conversations', () => {
    const home = buildHome({ needYou: [], later: [] }, [conv(1, { state: 'running' })], {}, new Map(), [out(2, { live: true }), out(3, { live: true })]);
    expect(home.active.map((i) => i.key)).toEqual(['c1', key(3), key(2)]);
    expect(home.groups).toEqual([]);
  });

  it('puts an outside conversation with an open prompt under Needs you, once', () => {
    const home = buildHome(
      { needYou: [alert(1, { promptId: 11 }), alert(2, { promptId: 12 }), alert(3, { promptId: 99 })], later: [] },
      [],
      {},
      new Map(),
      [out(2, { openPromptIds: [11, 12], live: true })],
    );
    expect(home.needsYou.map((i) => i.key)).toEqual([key(2), 'a3']);
    expect(home.needsYou[0]).toMatchObject({ type: 'outside', alerts: [{ id: 1 }, { id: 2 }] });
    expect(home.active).toEqual([]);
  });

  it('never attaches a sign-in or an ACC conversation alert to an outside conversation', () => {
    const o = out(2, { openPromptIds: [11] });
    expect(outsideOf(alert(1, { promptId: 11 }), [o])).toBe(o);
    expect(outsideOf(alert(1, { promptId: 11, conversationId: 5 }), [o])).toBeNull();
    const home = buildHome({ needYou: [alert(1, { kind: 'signin', promptId: 11 })], later: [] }, [], {}, new Map(), [o]);
    expect(home.needsYou.map((i) => i.key)).toEqual(['a1']);
  });

  it('round-trips the outside selection and names where it runs', () => {
    const href = `/?outside=${encodeURIComponent(`1:container:${SID(2)}`)}`;
    expect(parseSelection(href.slice(1))).toEqual({ type: 'outside', projectId: 1, source: 'container', sessionId: SID(2) });
    expect(selectionHref(parseSelection(href.slice(1)))).toBe(href);
    expect(parseSelection('?outside=1:disk:abcdefgh12')).toBeNull();
    expect(parseSelection('?outside=0:host:abcdefgh12')).toBeNull();
    expect(outsideWord({ entrypoint: 'claude-vscode', live: false })).toBe('In VS Code');
    expect(outsideWord({ entrypoint: 'cli', live: true })).toBe('Live in the terminal');
  });
});

describe('conversationOf', () => {
  const list = [conv(1, { taskId: 7 }), conv(2, { taskId: 7 })];
  it('gives a task alert to the latest conversation of the task', () => {
    expect(conversationOf(alert(1, { kind: 'task_done', taskId: 7 }), list)?.id).toBe(2);
  });
  it('keeps sign-ins alone, and an unknown conversation gives none', () => {
    expect(conversationOf(alert(1, { kind: 'signin', conversationId: 1 }), list)).toBeNull();
    expect(conversationOf(alert(1, { conversationId: 99 }), list)).toBeNull();
  });
});

it('topicOf uses the task name, and adds the title when a task has two conversations', () => {
  const a = conv(1, { taskId: 7, taskName: 'Filters' });
  expect(topicOf(a, [a])).toBe('Filters');
  expect(topicOf(a, [a, conv(2, { taskId: 7, taskName: 'Filters' })])).toBe('Filters: Talk 1');
  expect(topicOf(conv(3, { title: null }), [])).toBe('Conversation 3');
});

it('the address round-trips every selection, and ignores nonsense', () => {
  for (const href of ['/?conversation=3', '/?alert=4', '/?new=1', '/?new=1&project=2', '/?new=1&project=2&task=5', '/?new=1&project=2&task=none']) {
    expect(selectionHref(parseSelection(href.slice(1)))).toBe(href);
  }
  expect(parseSelection('?conversation=abc')).toBeNull();
  expect(parseSelection('?conversation=-1')).toBeNull();
  expect(parseSelection('')).toBeNull();
});

describe('slash commands', () => {
  it('tells a command from a path or plain text', () => {
    expect(slashQuery('/mo')).toBe('mo');
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/model ')).toBeNull();
    expect(slashQuery('/src/app.ts')).toBeNull();
    expect(parseSlash('/plugin:skill  do it\nnow')).toEqual({ name: 'plugin:skill', args: 'do it\nnow' });
    expect(parseSlash('/src/app.ts is broken')).toBeNull();
    expect(parseSlash('see /model')).toBeNull();
  });
  it('runs /model and /clear in ACC, and sends the rest', () => {
    expect(accCommand('/model opus')).toEqual({ run: 'model', model: 'opus' });
    expect(accCommand('/model')).toEqual({ run: 'model', model: '' });
    expect(accCommand('/new')).toEqual({ run: 'clear' });
    expect(accCommand('/compact')).toBeNull();
  });
  it('lists names that start with the query before names that contain it', () => {
    const c = (name: string, aliases: string[] = []) => ({ name, aliases, description: '', argumentHint: '' });
    expect(matchCommands([c('recontext'), c('context'), c('wipe', ['con']), c('model')], 'con').map((x) => x.name)).toEqual(['context', 'wipe', 'recontext']);
  });
});

it('g goes to the next item outside a text field', () => {
  expect(queueKey({ key: 'g' }, { inField: false, inBay: false })).toBe('nextNeed');
  expect(queueKey({ key: 'g' }, { inField: true, inBay: false })).toBeNull();
  expect(queueKey({ key: 'g', repeat: true }, { inField: false, inBay: false })).toBeNull();
});

describe('dockStaysFolded (spec section 6.16, item 1.11)', () => {
  const fold = { key: 'c1', ids: new Set([7, 8]) };

  it('holds while Dave stays and no alert is new', () => {
    expect(dockStaysFolded(fold, 'c1', [7, 8])).toBe(true);
    expect(dockStaysFolded(fold, 'c1', [8])).toBe(true);
    expect(dockStaysFolded(fold, 'c1', [])).toBe(true);
  });

  it('opens for a new alert', () => {
    expect(dockStaysFolded(fold, 'c1', [7, 8, 9])).toBe(false);
  });

  it('opens in another conversation and without a fold', () => {
    expect(dockStaysFolded(fold, 'c2', [7])).toBe(false);
    expect(dockStaysFolded(null, 'c1', [7])).toBe(false);
  });
});
