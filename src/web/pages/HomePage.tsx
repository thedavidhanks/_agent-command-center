// Home (spec section 6.16, item 1): every open conversation on the left, with
// what needs Dave first, and the selected one in full on the right. The
// address holds the selection, so Back and a shared link both work.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { countsLabel, needsAction, type Alert } from '../../shared/alerts';
import type { OutsideSummary } from '../../shared/history';
import type { ConversationSummaries, ConversationSummary } from '../../shared/sessions';
import type { Task } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import { useAlerts } from '../alerts-store';
import { api, subscribeEvents } from '../api';
import { AlertCard, AlertDock, isPrompt, KIND_LABEL, KIND_TONE } from '../components/AlertCard';
import { ChevronIcon, KeyboardIcon } from '../components/icons';
import { NewConversation } from '../components/NewConversation';
import { OutsidePanel } from '../components/OutsidePanel';
import type { PromptHandle } from '../components/PromptAnswer';
import { ChatPanel, UsageRow } from '../components/SessionPanels';
import { plural, waited } from '../lib/format';
import {
  alertKey,
  buildHome,
  conversationKey,
  conversationOf,
  dockStaysFolded,
  type DockFold,
  itemHref,
  outsideKey,
  outsideOf,
  outsideWord,
  parseSelection,
  selectionHref,
  topicOf,
  type HomeItem,
  type HomeSelection,
} from '../lib/home-logic';
import { isTextEntry, optionKey, queueKey, SHORTCUTS, step } from '../lib/keyboard';
import { Link, navigate, useNavigationCount, useSearch } from '../router';
import { sessionsApi } from '../sessions/api';
import { clearFirstMessage, peekFirstMessage } from '../sessions/first-message';
import { useTaskSessions } from '../sessions/useTaskSessions';
import { historyApi } from '../review-api';
import { tasksApi } from '../tasks-api';

const STATE_WORD: Record<ConversationSummary['state'], string> = {
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  needs_signin: 'Needs sign-in',
  error: 'Error',
  interrupted: 'Interrupted',
  in_vscode: 'In VS Code',
};

const STATE_TONE: Record<ConversationSummary['state'], string> = {
  running: 'done',
  waiting: 'question',
  idle: 'neutral',
  needs_signin: 'signin',
  error: 'failure',
  interrupted: 'neutral',
  in_vscode: 'permission',
};

const WHO = { agent: '', dave: 'You: ', acc: 'ACC: ' } as const;

/** Events that can change a row of the list. */
const LIST_EVENTS = /^(hello|conversation\.(created|state|message|helpers|history_imported)|prompt\.|task\.|project\.|alert\.)/;
const RELOAD_MS = 700;

/** Loads the rows, and the finished rows of the projects that Dave opened. Events reload them at most every 0.7 seconds. */
function useSummaries(expanded: ReadonlySet<number>) {
  const [data, setData] = useState<ConversationSummaries | null>(null);
  const [finished, setFinished] = useState<ReadonlyMap<number, ConversationSummary[]>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    sessionsApi.summaries().then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: Error) => setError(`ACC could not load the conversations: ${e.message}`),
    );
    for (const projectId of expanded) {
      sessionsApi.summaries({ finishedIn: projectId }).then(
        (d) => setFinished((m) => new Map(m).set(projectId, d.conversations)),
        (e: Error) => setError(`ACC could not load the finished conversations: ${e.message}`),
      );
    }
  }, [expanded]);
  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      if (timer || !LIST_EVENTS.test(e.type)) return;
      timer = setTimeout(() => {
        timer = null;
        load();
      }, RELOAD_MS);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load]);
  return { data, finished, error };
}

/** Events that can change the outside list: a prompt from the hook, or a continued conversation. */
const OUTSIDE_EVENTS = /^(hello|prompt\.|alert\.|conversation\.(created|history_imported))/;
/** Outside records change without an event, so the list also reloads on a timer. */
const OUTSIDE_POLL_MS = 30_000;

/** Loads the recent outside conversations (spec section 6.16, item 1.7). A failure leaves the rest of Home working. */
function useOutside() {
  const [list, setList] = useState<OutsideSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    let busy = false;
    // A reload asked for during a load runs right after it, so no event is lost.
    let again = false;
    const load = () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      again = false;
      historyApi
        .recent()
        .then(
          (d) => {
            if (!current) return;
            setList(d.conversations);
            setError(null);
          },
          (e: Error) => current && setError(`ACC could not load the conversations from VS Code and the terminal: ${e.message}`),
        )
        .finally(() => {
          busy = false;
          if (again && current) load();
        });
    };
    load();
    const poll = setInterval(load, OUTSIDE_POLL_MS);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      if (timer || !OUTSIDE_EVENTS.test(e.type)) return;
      timer = setTimeout(() => {
        timer = null;
        load();
      }, RELOAD_MS);
    });
    return () => {
      current = false;
      clearInterval(poll);
      stop();
      if (timer) clearTimeout(timer);
    };
  }, []);
  return { outside: list, outsideError: error };
}

/** The topic of an outside conversation: its title, else its first prompt. */
const outsideTopic = (o: Pick<OutsideSummary, 'title' | 'firstPrompt'>): string => o.title ?? o.firstPrompt?.split('\n')[0]?.slice(0, 120) ?? 'Conversation without a prompt';

function Row({ item, all, projectName, current, onOpen, rowRef, onFocus }: {
  item: HomeItem;
  all: ConversationSummary[];
  projectName: string | null;
  current: boolean;
  onOpen: () => void;
  rowRef: (el: HTMLAnchorElement | null) => void;
  onFocus: () => void;
}) {
  const c = item.type === 'conversation' ? item.conversation : null;
  const o = item.type === 'outside' ? item.entry : null;
  const alert = item.type === 'alert' ? item.alert : (item.alerts[0] ?? null);
  const topic = c ? topicOf(c, all) : o ? outsideTopic(o) : alert!.title;
  const tone = alert ? KIND_TONE[alert.kind] : o ? (o.live ? 'done' : 'neutral') : STATE_TONE[c!.state];
  const word = alert ? KIND_LABEL[alert.kind] : o ? outsideWord(o) : STATE_WORD[c!.state];
  let summary = alert?.body ?? '';
  let who = '';
  let question: string | null = null;
  if (c?.prompt) summary = c.prompt.text;
  else if (c && alert?.kind !== 'conversation_error') {
    summary = c.latest?.text ?? 'No messages yet.';
    who = c.latest ? WHO[c.latest.who] : '';
    question = c.question;
  } else if (o && !alert) {
    summary = o.latest?.text ?? o.firstPrompt ?? 'No messages yet.';
    who = o.latest ? WHO[o.latest.who] : '';
  }
  const since = alert ? alert.createdAt : o ? o.updatedAt : c!.lastActivityAt;
  return (
    <li className={`home-row${current ? ' is-current' : ''}`} data-testid="home-row" data-key={item.key}>
      <Link to={itemHref(item)} className="home-row-link" aria-current={current ? 'true' : undefined} ref={rowRef} onClick={onOpen} onFocus={onFocus}>
        <span className="home-row-head">
          <span className="home-row-title">
            {topic}
            {projectName && <span className="home-row-project"> - {projectName}</span>}
          </span>
          <span className="home-row-time" title={`${alert ? 'Waiting since' : 'Last activity'} ${new Date(since).toLocaleString()}`}>
            {waited(since)}
          </span>
        </span>
        <span className="home-row-summary">
          <span className={`kind kind--${tone}`}>{word}</span>{' '}
          {who}
          {summary}
        </span>
        {question && <span className="home-row-question">{question}</span>}
      </Link>
    </li>
  );
}

/** One conversation, or a new one, in full. */
function ConversationPanel(props: {
  projectId: number;
  taskId: number | null;
  /** Null for a new conversation. */
  conversationId: number | null;
  title: React.ReactNode;
  tools: React.ReactNode;
  alerts: React.ReactNode;
}) {
  const { projectId, taskId, conversationId } = props;
  const s = useTaskSessions(projectId, taskId, conversationId, conversationId === null);
  const [firstMessage] = useState(() => (taskId === null ? null : peekFirstMessage(taskId)));
  // The first message creates the conversation, and the address follows it.
  const shown = s.selected?.id ?? null;
  useEffect(() => {
    if (conversationId === null && shown !== null) navigate(selectionHref({ type: 'conversation', id: shown }), { replace: true });
  }, [conversationId, shown]);
  return (
    <ChatPanel
      s={s}
      single
      title={props.title}
      tools={props.tools}
      usage={<UsageRow s={s} />}
      alerts={props.alerts}
      firstMessage={firstMessage}
      onFirstSent={() => taskId !== null && clearFirstMessage(taskId)}
      onStartNew={() => {
        navigate(selectionHref({ type: 'new', projectId, taskId, picked: true }));
        document.getElementById('composer-text')?.focus();
      }}
    />
  );
}

function PanelTitle({ topic, project }: { topic: string; project: string }) {
  return (
    <>
      {topic} <span className="home-row-project">- {project}</span>
    </>
  );
}

/** A task's name for a new conversation. A task without a conversation is in no list. */
function useTask(id: number | null): Task | null {
  const [task, setTask] = useState<Task | null>(null);
  useEffect(() => {
    setTask(null);
    if (id === null) return;
    let live = true;
    tasksApi.task(id).then(
      (r) => live && setTask(r.task),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [id]);
  return task;
}

const isField = (el: Element | null) => !!el && isTextEntry(el.tagName, el.getAttribute('type'), (el as HTMLElement).isContentEditable);

export function HomePage() {
  const search = useSearch();
  const navigations = useNavigationCount();
  const { list, loaded, reload } = useAlerts();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  /** The project groups that Dave unfolded. Every group starts folded (spec section 6.16, item 1.10). */
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(new Set());
  /** The open row that already unfolded its group. Dave can fold that group again afterward. */
  const revealed = useRef<string | null>(null);
  const { data, finished, error: listError } = useSummaries(expanded);
  const { outside, outsideError } = useOutside();
  const [error, setError] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  /** The first item that needed Dave when the page opened. It shows until Dave picks something. */
  const [auto, setAuto] = useState<HomeSelection | null>(null);
  const autoDone = useRef(false);
  /** The row that the keyboard acts on. */
  const [cursor, setCursor] = useState<string | null>(null);
  /** A conversation that no list holds, such as a finished one behind a link. */
  const [extra, setExtra] = useState<ConversationSummary | null>(null);
  const [missing, setMissing] = useState<number | null>(null);
  // Prompt alerts that ACC cannot answer here. Done dismisses them with force.
  const [unanswerable, setUnanswerable] = useState<ReadonlySet<number>>(new Set());
  // The alerts that Dave folded away above the message box, and in which conversation (spec section 6.16, item 1.11).
  const [dockFold, setDockFold] = useState<DockFold | null>(null);
  // Alerts with a Later or Done request in flight. A second press must not send another.
  const busy = useRef(new Set<number>());
  const rows = useRef(new Map<string, HTMLAnchorElement>());
  const panel = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const promptHandle = useRef<PromptHandle | null>(null);
  /** Where focus goes after React commits: a row, or the panel's heading. */
  const pendingFocus = useRef<{ key: string } | 'panel' | null>(null);
  /** The focused row that this commit takes out of the page. It comes back in another group when its item moves. */
  const movingFocus = useRef<string | null>(null);

  // An old search link opens the Projects page, which holds the results now.
  const oldQuery = new URLSearchParams(search).get('q');
  useEffect(() => {
    if (oldQuery !== null) navigate(`/projects?q=${encodeURIComponent(oldQuery)}`, { replace: true });
  }, [oldQuery]);

  useEffect(() => {
    const load = () => api.projects().then(setProjects, (e: Error) => setError(e.message));
    void load();
    return subscribeEvents((e) => {
      if (e.type === 'project.updated' || e.type === 'hello') void load();
    });
  }, []);

  const names = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.name])), [projects]);
  const conversations = useMemo(() => data?.conversations ?? [], [data]);
  const home = useMemo(() => buildHome(list, conversations, data?.finishedCounts, names, outside), [list, conversations, data, names, outside]);
  const ready = loaded && data !== null;
  const allAlerts = useMemo(() => [...list.needYou, ...list.later, ...list.review], [list]);

  // ---- The selection -----------------------------------------------------------
  const picked = useMemo(() => parseSelection(search), [search]);
  const raw = picked ?? auto;
  // An alert that belongs to a conversation opens the conversation.
  const selection = useMemo((): HomeSelection | null => {
    if (raw?.type !== 'alert') return raw;
    const alert = allAlerts.find((a) => a.id === raw.id);
    const owner = alert && conversationOf(alert, conversations);
    if (owner) return { type: 'conversation', id: owner.id };
    const away = alert && outsideOf(alert, outside);
    return away ? { type: 'outside', projectId: away.projectId, source: away.source, sessionId: away.sessionId } : raw;
  }, [raw, allAlerts, conversations, outside]);
  const openKey =
    selection?.type === 'conversation'
      ? conversationKey(selection.id)
      : selection?.type === 'alert'
        ? alertKey(selection.id)
        : selection?.type === 'outside'
          ? outsideKey(selection)
          : null;
  const shownOutside = selection?.type === 'outside' ? (outside.find((o) => outsideKey(o) === openKey) ?? null) : null;

  useEffect(() => {
    if (autoDone.current || !ready) return;
    autoDone.current = true;
    const first = home.needsYou[0];
    if (first && !picked) setAuto(parseSelection(itemHref(first).slice(1)));
  }, [ready, home, picked]);

  const selectedId = selection?.type === 'conversation' ? selection.id : null;
  const finishedRows = useMemo(() => [...finished.values()].flat(), [finished]);
  const known = selectedId === null ? null : (conversations.find((c) => c.id === selectedId) ?? finishedRows.find((c) => c.id === selectedId) ?? null);
  const shown = known ?? (extra?.id === selectedId ? extra : null);
  useEffect(() => {
    if (selectedId === null || !ready || known) return;
    let live = true;
    sessionsApi.summaries({ id: selectedId }).then(
      (d) => {
        if (!live) return;
        setExtra(d.conversations[0] ?? null);
        setMissing(d.conversations.length ? null : selectedId);
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [selectedId, ready, known]);

  const openAlerts = useMemo(() => {
    if (selection?.type === 'alert') return allAlerts.filter((a) => a.id === selection.id);
    if (selection?.type === 'outside') return allAlerts.filter((a) => {
      const o = outsideOf(a, outside);
      return o !== null && outsideKey(o) === openKey;
    });
    if (!shown) return [];
    return allAlerts.filter((a) => conversationOf(a, known ? conversations : [...conversations, shown])?.id === shown.id);
  }, [selection, shown, known, allAlerts, conversations, outside, openKey]);
  // The fold lasts while Dave stays in the conversation and no new alert arrives.
  if (dockFold && dockFold.key !== openKey) setDockFold(null);
  const dockFolded = dockStaysFolded(
    dockFold,
    openKey,
    openAlerts.map((a) => a.id),
  );
  const foldDock = (fold: boolean) => setDockFold(fold ? { key: openKey, ids: new Set(openAlerts.map((a) => a.id)) } : null);
  const nextItems = home.needsYou.filter((i) => i.key !== openKey);

  // ---- The visible rows, in order --------------------------------------------------
  const visible: HomeItem[] = [
    ...home.needsYou,
    ...home.review,
    ...home.active,
    ...home.later,
    ...home.groups.flatMap((g) => (unfolded.has(g.projectId) ? [...g.items, ...(expanded.has(g.projectId) ? finishedItems(g.projectId) : [])] : [])),
  ];
  function finishedItems(projectId: number): HomeItem[] {
    const up = new Set([...home.needsYou, ...home.active, ...home.review, ...home.later].map((i) => i.key));
    return (finished.get(projectId) ?? [])
      .map((c): HomeItem => ({ key: conversationKey(c.id), type: 'conversation', conversation: c, alerts: [] }))
      .filter((i) => !up.has(i.key));
  }

  useEffect(() => setCursor(openKey), [openKey]);

  // The open conversation's row must show, so a folded group that holds it unfolds once.
  useEffect(() => {
    if (!openKey || revealed.current === openKey) return;
    const group = home.groups.find(
      (g) => g.items.some((i) => i.key === openKey) || (finished.get(g.projectId) ?? []).some((c) => conversationKey(c.id) === openKey),
    );
    if (!group) return;
    revealed.current = openKey;
    setUnfolded((cur) => (cur.has(group.projectId) ? cur : new Set(cur).add(group.projectId)));
  }, [openKey, home, finished]);

  // Focus waits for the commit, because a row can move between groups or
  // arrive with the same reload. In a narrow window the list is hidden while a
  // conversation shows, so the panel's heading takes the focus.
  useEffect(() => {
    movingFocus.current = null;
    const want = pendingFocus.current;
    if (!want) return;
    if (want !== 'panel') {
      const row = rows.current.get(want.key);
      if (row?.offsetParent) {
        pendingFocus.current = null;
        row.focus();
        return;
      }
    }
    const heading = document.getElementById('chat-title');
    if (heading?.offsetParent) {
      pendingFocus.current = null;
      heading.focus({ preventScroll: true });
    }
  });

  // A link to /#needs-you moves to the list. It also works when Home is already open.
  useEffect(() => {
    if (location.hash !== '#needs-you') return;
    const title = document.getElementById('needs-you-title');
    title?.scrollIntoView({ block: 'start' });
    title?.focus({ preventScroll: true });
  }, [search, navigations]);

  // ---- Actions -----------------------------------------------------------------------
  const alertsOf = (item: HomeItem): Alert[] => (item.type === 'alert' ? [item.alert] : item.alerts);

  /** Tells ACC that Dave opened the item's alerts. Opening a postponed alert moves it back up (spec section 6.9, item 11). */
  const opened = (item: HomeItem) => {
    const alerts = alertsOf(item);
    if (alerts.length === 0) return;
    void Promise.all(alerts.map((a) => api.openAlert(a.id))).then(
      () => reload(),
      (e: Error) => setError(e.message),
    );
  };
  const open = (item: HomeItem) => {
    navigate(itemHref(item));
    opened(item);
    pendingFocus.current = { key: item.key };
  };
  const openNext = () => {
    if (nextItems[0]) open(nextItems[0]);
  };

  // Later and Done leave nothing to watch, so the next item opens (spec section 6.9, item 7).
  const finish = (alert: Alert, request: () => Promise<unknown>) => {
    if (busy.current.has(alert.id)) return;
    busy.current.add(alert.id);
    const leaving = openAlerts.some((a) => a.id === alert.id);
    request()
      .then(async () => {
        setError(null);
        const fresh = await reload();
        if (!leaving || !fresh) return;
        // Another alert of the same conversation keeps it open.
        if (openAlerts.some((a) => a.id !== alert.id && fresh.needYou.some((x) => x.id === a.id))) return;
        const rest = buildHome(fresh, conversations, {}, new Map(), outside);
        // Reading results is its own round, so it never jumps to an item that needs an answer.
        const next = (needsAction(alert) ? rest.needsYou : rest.review).find((i) => i.key !== openKey);
        if (next) open(next);
        else if (needsAction(alert)) {
          setAuto(null);
          navigate('/');
        }
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => busy.current.delete(alert.id));
  };
  const dismissable = (a: Alert) => isPrompt(a) && (a.promptId === null || unanswerable.has(a.id));
  const later = (a: Alert) => finish(a, () => api.laterAlert(a.id));
  const resolve = (a: Alert) => finish(a, () => api.resolveAlert(a.id, { force: dismissable(a) }));
  // Dave stays in the conversation after an answer, and Next takes him onward (spec section 6.9, item 7).
  const answered = () => {
    pendingFocus.current = 'panel';
    void reload();
  };
  const setAnswerable = (id: number) => (ok: boolean) =>
    setUnanswerable((cur) => {
      if (ok !== cur.has(id)) return cur;
      const next = new Set(cur);
      if (ok) next.delete(id);
      else next.add(id);
      return next;
    });

  // ---- Keys -------------------------------------------------------------------------
  // The handler is re-added after every render, so it always sees fresh state.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const inField = isField(active);
      const inPage = !!(active && page.current?.contains(active));
      const idle = !active || active === document.body;
      const inList = !!active?.closest('.home-list');
      // A narrow window can hide the panel. Its prompt must not take a key that Dave cannot see it take.
      // A folded prompt follows the same rule (spec section 6.16, item 1.11).
      const handle = panel.current?.offsetParent && !dockFolded ? promptHandle.current : null;
      const option = optionKey(e, { inField, inBay: inPage || idle });
      if (option !== null) {
        if (!handle) return;
        handle.pick(option);
        e.preventDefault();
        return;
      }
      const action = queueKey(e, { inField, inBay: inList });
      if (!action || action === 'search') return;
      const at = cursor ?? openKey;
      const item = visible.find((i) => i.key === at) ?? null;
      const alert = at === openKey ? (dockFolded ? null : (openAlerts[0] ?? null)) : item ? (alertsOf(item)[0] ?? null) : null;
      switch (action) {
        case 'next':
        case 'prev': {
          const key = step(
            visible.map((i) => i.key),
            at,
            action === 'next' ? 1 : -1,
          );
          setCursor(key);
          if (key) rows.current.get(key)?.focus();
          break;
        }
        case 'nextNeed':
          openNext();
          break;
        case 'toggle':
          if (item) open(item);
          break;
        case 'later':
          if (alert && !alert.postponed && needsAction(alert)) later(alert);
          break;
        case 'resolve':
          if (alert && (!isPrompt(alert) || dismissable(alert))) resolve(alert);
          break;
        case 'allowOnce':
          if (at === openKey) handle?.allowOnce();
          break;
        case 'allowAlways':
          if (at === openKey) handle?.allowAlways();
          break;
        case 'deny':
          if (at === openKey) handle?.startDeny();
          break;
        case 'help':
          setHelp((h) => !h);
          break;
        case 'escape':
          if (help && !inField) setHelp(false);
          return;
      }
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // ---- The page ------------------------------------------------------------------------
  const projectName = (item: HomeItem) =>
    item.type === 'conversation'
      ? item.conversation.projectName
      : item.type === 'outside'
        ? item.entry.projectName
        : item.alert.projectId !== null ? (names.get(item.alert.projectId) ?? null) : null;
  const row = (item: HomeItem) => (
    <Row
      key={item.key}
      item={item}
      all={conversations}
      projectName={projectName(item)}
      current={item.key === openKey}
      onOpen={() => opened(item)}
      onFocus={() => setCursor(item.key)}
      rowRef={(el) => {
        if (el) {
          rows.current.set(item.key, el);
          if (movingFocus.current === item.key && document.activeElement !== el) el.focus();
        } else {
          if (document.activeElement === rows.current.get(item.key)) movingFocus.current = item.key;
          rows.current.delete(item.key);
        }
      }}
    />
  );

  const firstPrompt = openAlerts.find((a) => isPrompt(a) && !unanswerable.has(a.id));
  const cards = openAlerts.map((a) => (
    <AlertCard
      key={a.id}
      alert={a}
      projectName={selection?.type === 'alert' && a.projectId !== null ? (names.get(a.projectId) ?? null) : null}
      onLater={() => later(a)}
      onResolve={() => resolve(a)}
      onAnswered={answered}
      dismissable={dismissable(a)}
      onAnswerable={setAnswerable(a.id)}
      handle={a === firstPrompt ? promptHandle : null}
      links={
        selection?.type === 'alert' &&
        (a.taskId !== null ? (
          <Link className="btn btn-quiet" to={`/tasks/${a.taskId}`}>
            Open the task
          </Link>
        ) : (
          a.projectId !== null && (
            <Link className="btn btn-quiet" to={`/projects/${a.projectId}`}>
              Open the project
            </Link>
          )
        ))
      }
    />
  ));

  const dock = cards.length > 0 && (
    <AlertDock count={cards.length} folded={dockFolded} onFold={foldDock}>
      {cards}
    </AlertDock>
  );

  const back = (
    <Link to="/" className="btn btn-sm home-back" onClick={() => setAuto(null)}>
      Back to the list
    </Link>
  );
  const next = nextItems.length > 0 && (
    <button type="button" className={`btn btn-sm${openAlerts.length === 0 ? ' btn-primary' : ''}`} onClick={openNext} data-testid="next-need">
      Next: {plural(nextItems.length, selection ? 'more needs' : 'needs', selection ? 'more need' : 'need')} you <kbd>g</kbd>
    </button>
  );
  const draftTask = useTask(selection?.type === 'new' && selection.picked ? selection.taskId : null);

  const main = () => {
    if (selection?.type === 'conversation') {
      if (shown) {
        const place = shown.taskId !== null ? `/tasks/${shown.taskId}` : `/projects/${shown.projectId}`;
        return (
          <ConversationPanel
            key={openKey}
            projectId={shown.projectId}
            taskId={shown.taskId}
            conversationId={shown.id}
            title={<PanelTitle topic={topicOf(shown, conversations)} project={shown.projectName} />}
            tools={
              <>
                <Link className="btn btn-sm btn-quiet" to={`${place}?conversation=${shown.id}`}>
                  {shown.taskId !== null ? 'Open the task' : 'Open the project'}
                </Link>
                {next}
                {back}
              </>
            }
            alerts={dock}
          />
        );
      }
      if (missing !== selection.id) return <p className="panel muted">Loading the conversation…</p>;
    }
    if (selection?.type === 'outside') {
      return (
        <OutsidePanel
          key={openKey}
          projectId={selection.projectId}
          source={selection.source}
          sessionId={selection.sessionId}
          summary={shownOutside}
          title={(e) => (e ? <PanelTitle topic={outsideTopic(e)} project={e.projectName} /> : 'Outside conversation')}
          tools={
            <>
              <Link className="btn btn-sm btn-quiet" to={`/projects/${selection.projectId}`}>
                Open the project
              </Link>
              {next}
              {back}
            </>
          }
          alerts={dock}
          onContinued={(id) => {
            // The button that had the focus leaves with this panel, so the new conversation's heading takes it.
            pendingFocus.current = 'panel';
            navigate(selectionHref({ type: 'conversation', id }));
          }}
        />
      );
    }
    if (selection?.type === 'alert' && cards.length > 0) {
      return (
        <section className="panel home-alert" aria-labelledby="chat-title">
          <div className="panel-head">
            <h2 id="chat-title" tabIndex={-1}>
              {KIND_LABEL[openAlerts[0]!.kind]}
            </h2>
            <div className="panel-tools">
              {next}
              {back}
            </div>
          </div>
          {cards}
        </section>
      );
    }
    if (selection?.type === 'new') {
      const project = projects?.find((p) => p.id === selection.projectId) ?? null;
      if (!projects) return <p className="panel muted">Loading the projects…</p>;
      if (project && selection.picked) {
        return (
          <ConversationPanel
            key={`new-${project.id}-${selection.taskId ?? 'none'}`}
            projectId={project.id}
            taskId={selection.taskId}
            conversationId={null}
            title={<PanelTitle topic={draftTask ? `New conversation: ${draftTask.name}` : 'New conversation'} project={project.name} />}
            tools={
              <>
                {next}
                {back}
              </>
            }
            alerts={null}
          />
        );
      }
      return (
        <NewConversation
          projects={projects}
          projectId={project?.id ?? null}
          onStarted={(id) => {
            pendingFocus.current = 'panel';
            navigate(selectionHref({ type: 'conversation', id }));
          }}
          tools={
            <>
              {next}
              {back}
            </>
          }
        />
      );
    }
    const gone = selection?.type === 'alert' ? ready : selection?.type === 'conversation';
    return (
      <section className="panel home-empty" aria-labelledby="chat-title">
        <h2 id="chat-title" tabIndex={-1}>
          {gone ? (selection?.type === 'alert' ? 'This alert is closed' : 'ACC has no such conversation') : 'No conversation is open'}
        </h2>
        <p className="hint">Pick one from the list to read it, answer it, or send the agent a new instruction.</p>
        <div className="actions">
          {next}
          {back}
        </div>
      </section>
    );
  };

  const noProjects = projects !== null && projects.length === 0;
  return (
    <div className={`page page-home${picked ? ' is-picked' : ''}`} ref={page}>
      <section className="home-list" id="needs-you" aria-label="Conversations">
        <div className="home-list-head">
          <h1 id="needs-you-title" tabIndex={-1}>
            Needs you
          </h1>
          <span className="bay-count" data-testid="bay-count">
            {countsLabel(list.counts)}
          </span>
          <button type="button" className="btn btn-sm btn-quiet bay-keys" aria-expanded={help} aria-controls="shortcut-list" onClick={() => setHelp((h) => !h)}>
            <KeyboardIcon /> Keys <kbd>?</kbd>
          </button>
          <Link to="/?new=1" className="btn btn-sm">
            New conversation
          </Link>
        </div>
        {help && (
          <div className="shortcuts" id="shortcut-list">
            <p className="hint">These keys work anywhere on this page outside a text field.</p>
            <dl>
              {SHORTCUTS.map((s) => (
                <div key={s.does} className="shortcut">
                  <dt>
                    {s.keys.map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </dt>
                  <dd>{s.does}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {(error ?? listError ?? outsideError) && (
          <p role="alert" className="error">
            {error ?? listError ?? outsideError}
          </p>
        )}
        {!ready ? (
          <ul className="home-rows" aria-busy="true">
            <li className="strip strip--skeleton" />
            <li className="strip strip--skeleton" />
            <li className="strip strip--skeleton" />
          </ul>
        ) : home.needsYou.length === 0 ? (
          <div className="bay-empty">
            <p className="bay-empty-title">Nothing needs you right now.</p>
            <p className="hint">Questions, permission prompts, and sign-in problems appear here as soon as they happen.</p>
          </div>
        ) : (
          <ul className="home-rows" aria-label="Items that need you" data-testid="needs-you-list">
            {home.needsYou.map(row)}
          </ul>
        )}
        {home.review.length > 0 && (
          <div className="home-group">
            <h2 className="home-group-title home-group-title--count">
              Ready to review <span className="bay-count">{home.review.length}</span>
            </h2>
            <p className="hint">These agents finished a reply. Nothing is blocked, so read them when you like.</p>
            <ul className="home-rows" aria-label="Finished replies" data-testid="review-list">
              {home.review.map(row)}
            </ul>
          </div>
        )}
        {home.active.length > 0 && (
          <div className="home-group">
            <h2 className="home-group-title home-group-title--count">
              Active <span className="bay-count">{home.active.length}</span>
            </h2>
            <ul className="home-rows" aria-label="Conversations whose agent works now" data-testid="active-list">
              {home.active.map(row)}
            </ul>
          </div>
        )}
        {home.later.length > 0 && (
          <div className="home-group home-group--later">
            <h2 className="home-group-title">
              Later <span className="bay-count">{home.later.length}</span>
            </h2>
            <p className="hint">ACC does not open these by itself. Opening one moves it back up.</p>
            <ul className="home-rows" aria-label="Postponed items" data-testid="later-list">
              {home.later.map(row)}
            </ul>
          </div>
        )}
        {ready && home.groups.length > 0 && (
          <div className="home-projects" data-testid="project-groups">
            <h2 className="home-group-title home-group-title--count">Idle and finished</h2>
            {home.groups.map((g) => {
              const open = unfolded.has(g.projectId);
              const showing = expanded.has(g.projectId);
              const flip = (cur: ReadonlySet<number>) => {
                const next = new Set(cur);
                if (!next.delete(g.projectId)) next.add(g.projectId);
                return next;
              };
              const count = g.items.length > 0 ? plural(g.items.length, 'conversation', 'conversations') : `${g.finished} finished`;
              return (
                <div key={g.projectId} className="home-group home-project" data-testid="home-group">
                  <h3 className="home-group-title">
                    <button
                      type="button"
                      className="home-project-toggle"
                      aria-expanded={open}
                      aria-controls={open ? `project-rows-${g.projectId}` : undefined}
                      onClick={() => setUnfolded(flip)}
                    >
                      <ChevronIcon open={open} />
                      <span className="home-project-name">{g.name}</span>
                      <span className="bay-count">{count}</span>
                    </button>
                    <Link to={`/projects/${g.projectId}`} className="btn btn-sm btn-quiet">
                      Project page<span className="visually-hidden"> for {g.name}</span>
                    </Link>
                  </h3>
                  {open && (
                    <div id={`project-rows-${g.projectId}`} className="home-project-body">
                      {g.items.length > 0 && <ul className="home-rows">{g.items.map(row)}</ul>}
                      {g.finished > 0 && (
                        <button type="button" className="btn btn-sm btn-quiet home-finished-toggle" aria-expanded={showing} onClick={() => setExpanded(flip)}>
                          {showing ? 'Hide' : 'Show'} {g.finished} finished<span className="visually-hidden"> in {g.name}</span>
                        </button>
                      )}
                      {showing && (
                        <ul className="home-rows home-rows--finished" aria-label={`Finished conversations in ${g.name}`}>
                          {finishedItems(g.projectId).map(row)}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {ready && !noProjects && home.groups.length === 0 && home.needsYou.length === 0 && home.active.length === 0 && home.review.length === 0 && home.later.length === 0 && (
          <p className="hint home-none">No conversation is open. Start one with New conversation.</p>
        )}
        {noProjects && (
          <div className="bay-empty">
            <p className="bay-empty-title">You haven't added a project yet.</p>
            <p className="hint">ACC works only with the projects that you add. You can also create a new one there.</p>
            <div className="actions">
              <Link to="/projects/add" className="btn btn-primary">
                Add project
              </Link>
            </div>
          </div>
        )}
      </section>
      <div className="home-main" ref={panel}>
        {main()}
      </div>
    </div>
  );
}
