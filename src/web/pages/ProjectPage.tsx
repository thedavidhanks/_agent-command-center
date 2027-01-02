// The project page (spec section 6.16, item 2): its tasks, the task start form
// with its preview (sections 6.13 items 2 to 4, and 6.20 item 2), the runtime
// status and capability check (section 6.4), the conversations without a task,
// and the host conversations (section 6.15). `?conversation=<id>` opens a
// conversation without a task in a chat at the top, and `&message=<id>` marks
// the message that a Review link names (section 6.19, item 22).
import { useCallback, useEffect, useState } from 'react';
import type { Task } from '../../shared/tasks';
import type { CapabilityItem, Project, RuntimeStatus } from '../../shared/types';
import type { Conversation } from '../../shared/sessions';
import { api, subscribeEvents } from '../api';
import { StartTaskForm } from '../components/StartTaskForm';
import { AccountTag } from '../components/AccountTag';
import { HostConversations } from '../components/HostConversations';
import { NasPanel } from '../components/NasPanel';
import { AccOffer, DefinitionPicker, FailedChecks } from '../components/RuntimeChoice';
import { RefreshIcon } from '../components/icons';
import { ChatPanel, PromptsPanel } from '../components/SessionPanels';
import { localTime, plural } from '../lib/format';
import { projectPlace, volumeOpenHint } from '../lib/project-place';
import { RemoveProjectPanel } from '../components/RemoveProjectPanel';
import { failureHeadline, offersAccContainer } from '../lib/runtime-logic';
import { Link, navigate, useSearch } from '../router';
import { sessionsApi } from '../sessions/api';
import { useTaskSessions } from '../sessions/useTaskSessions';
import { tasksApi } from '../tasks-api';

const STATUS_LABEL: Record<Task['status'], string> = { active: 'Active', waiting: 'Waiting on Dave', done: 'Done' };

const STATE_LABEL: Record<RuntimeStatus['state'], string> = {
  unknown: 'Unknown',
  missing: 'Not built',
  stopped: 'Stopped',
  starting: 'Starting',
  building: 'Building',
  running: 'Running',
  failed: 'Failed',
};

function CapabilityList({ items }: { items: CapabilityItem[] }) {
  return (
    <ul className="checks">
      {items.map((i) => (
        <li key={i.id} className={`check check--${i.status}`}>
          <span className={`tag tag--${i.status === 'pass' ? 'ok' : i.status === 'warn' ? 'warn' : 'danger'}`}>
            {i.status === 'pass' ? 'Pass' : i.status === 'warn' ? 'Warning' : 'Failed'}
          </span>
          <div>
            <p className="check-title">{i.title}</p>
            <p className="check-reason">{i.reason}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function RuntimePanel({ project }: { project: Project }) {
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.runtime(project.id).then(
      (s) => {
        setStatus(s);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [project.id]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      const data = e.data as { projectId?: number | null };
      if (e.type.startsWith('runtime.') && (data.projectId === undefined || data.projectId === project.id)) load();
    });
  }, [load, project.id]);

  const run = (p: Promise<unknown>) => {
    setBusy(true);
    p.then(
      () => {
        setError(null);
        load();
      },
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };

  const cap = status?.capability ?? null;
  const failed = cap?.items.filter((i) => i.status === 'fail') ?? [];
  const warned = cap?.items.filter((i) => i.status === 'warn') ?? [];

  return (
    <section className="panel" aria-labelledby="runtime-title" data-testid="runtime-panel">
      <div className="panel-head">
        <h2 id="runtime-title">Runtime</h2>
        {status && <span className={`tag tag--state-${status.state}`}>{STATE_LABEL[status.state]}</span>}
        <div className="panel-tools">
          <button type="button" className="btn btn-sm btn-quiet" onClick={load} aria-label="Refresh the runtime status">
            <RefreshIcon />
          </button>
        </div>
      </div>
      {error && <p className="notice">ACC could not read the runtime: {error}</p>}
      {!status && !error && <p className="muted">Loading the runtime…</p>}
      {status && (
        <>
          <dl className="facts">
            <div className="facts-row">
              <dt>Container</dt>
              <dd>{status.choice === 'devcontainer' ? "The repo's own dev container" : 'An ACC container'}</dd>
            </div>
            <div className="facts-row">
              <dt>Name</dt>
              <dd>{status.containerName ? <code className="code-inline">{status.containerName}</code> : 'Not created yet'}</dd>
            </div>
            {status.lastActivityAt && (
              <div className="facts-row">
                <dt>Last activity</dt>
                <dd>{localTime(status.lastActivityAt)}</dd>
              </div>
            )}
          </dl>
          {project.storage === 'volume' && (
            <p className="hint" data-testid="volume-open-hint">
              {volumeOpenHint(status.containerName ?? "the project's ACC container", project.containerPath)}
            </p>
          )}
          {status.lastError && <p className="error">{status.lastError}</p>}
          {status.hint && <p className="notice">{status.hint}</p>}
          {offersAccContainer(status) && <AccOffer projectId={project.id} status={status} onChanged={load} />}

          {status.choicePending && (
            <div className="decision" data-testid="container-choice">
              <h3>Choose the container for this project</h3>
              <p>This repo now has its own dev container. ACC can keep using its own container or switch to the repo's.</p>
              {failed.length > 0 && (
                <>
                  <p>{failureHeadline(status)}</p>
                  <FailedChecks items={failed} />
                  <p>ACC recommends keeping the ACC container until the repo's container is fixed.</p>
                </>
              )}
              <div className="actions">
                <button type="button" className={`btn${status.recommended === 'devcontainer' ? ' btn-primary' : ''}`} disabled={busy} onClick={() => run(api.chooseRuntime(project.id, 'devcontainer'))}>
                  Use the repo's dev container{status.recommended === 'devcontainer' && ' (recommended)'}
                </button>
                <button type="button" className={`btn${status.recommended === 'acc' ? ' btn-primary' : ''}`} disabled={busy} onClick={() => run(api.chooseRuntime(project.id, 'acc'))}>
                  Keep the ACC container{status.recommended === 'acc' && ' (recommended)'}
                </button>
              </div>
            </div>
          )}

          <div className="subsection">
            <div className="subsection-head">
              <h3>Capability check</h3>
              {project.hasDevcontainer && project.storage !== 'volume' && (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => run(api.checkCapability(project.id))}>
                  Check now
                </button>
              )}
            </div>
            {!cap ? (
              <p className="hint">
                {project.storage === 'volume'
                  ? "This project lives in an ACC volume, so it always uses an ACC container. ACC doesn't use the repo's own dev container."
                  : project.hasDevcontainer
                    ? 'ACC runs the check on the first start of the repo dev container.'
                  : 'The check applies only to a repo dev container. This project uses an ACC container.'}
              </p>
            ) : (
              <>
                <p className={failed.length ? 'error' : 'hint'} data-testid="capability-summary">
                  {failed.length > 0
                    ? `${plural(failed.length, 'item')} failed: ${failed.map((f) => f.title).join(', ')}.`
                    : warned.length > 0
                      ? `Every item passed, with ${plural(warned.length, 'warning')}.`
                      : 'Every item passed.'}{' '}
                  Checked {localTime(cap.checkedAt)} on <code className="code-inline">{cap.containerName}</code>.
                </p>
                <CapabilityList items={cap.items} />
              </>
            )}
          </div>
          <DefinitionPicker project={project} status={status} onChanged={load} />
          {(status.state === 'stopped' || status.state === 'missing' || status.state === 'failed') && (
            <div className="actions">
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => run(api.startRuntime(project.id))}>
                Start the container
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

const CONV_STATE_LABEL: Record<Conversation['state'], string> = {
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  needs_signin: 'Sign-in',
  error: 'Error',
  interrupted: 'Stopped',
  in_vscode: 'VS Code',
};

const CONV_STATE_TONE: Record<Conversation['state'], string> = {
  running: 'task-active',
  waiting: 'question',
  idle: 'history',
  needs_signin: 'signin',
  error: 'failure',
  interrupted: 'history',
  in_vscode: 'permission',
};

/** The project's conversations without a task (spec section 6.16, item 2). Each opens in the chat at the top of the page. */
function LooseConversations({ projectId, current }: { projectId: number; current: number | null }) {
  const [list, setList] = useState<Conversation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    sessionsApi.conversations({ projectId, taskId: 'none' }).then(
      (l) => setList([...l].sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt))),
      (e: Error) => setError(e.message),
    );
  }, [projectId]);
  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type === 'conversation.created' || e.type === 'conversation.state' || e.type === 'conversation.history_imported' || e.type === 'hello') load();
    });
  }, [load]);
  return (
    <section className="panel" aria-labelledby="loose-title" data-testid="loose-conversations">
      <div className="panel-head">
        <h2 id="loose-title">Conversations without a task</h2>
        {list && <span className="panel-sub">{list.length}</span>}
      </div>
      {error && <p className="error">{error}</p>}
      {list && list.length === 0 && <p className="hint">None yet. A host conversation that you continue in ACC lands here.</p>}
      {list && list.length > 0 && (
        <ul className="strips">
          {list.map((c) => (
            <li key={c.id} className={`strip strip--${CONV_STATE_TONE[c.state]}${c.id === current ? ' is-selected' : ''}`}>
              <span className="strip-kind">{CONV_STATE_LABEL[c.state]}</span>
              <Link className="strip-main" to={`/projects/${projectId}?conversation=${c.id}`} aria-current={c.id === current ? 'true' : undefined}>
                <span className="strip-title">{c.title ?? c.firstPrompt ?? `Conversation ${c.id}`}</span>
                <span className="strip-meta">
                  {c.origin === 'imported' && <span>continued from outside ACC</span>}
                  {c.state === 'in_vscode' && <span className="tag tag--warn">in VS Code</span>}
                </span>
              </Link>
              <span className="strip-time">{localTime(c.lastActivityAt ?? c.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The chat for a conversation without a task, with its prompts. */
function LooseChat({ projectId, conversationId, messageId }: { projectId: number; conversationId: number; messageId: number | null }) {
  // The page keys this part by the conversation, so a new address starts fresh with that conversation selected.
  const s = useTaskSessions(projectId, null, conversationId);
  return (
    <div className="loose-chat" data-testid="loose-chat">
      <ChatPanel
        s={s}
        title="Conversation"
        focusMessageId={messageId}
        tools={
          <Link to={`/projects/${projectId}`} className="btn btn-sm btn-quiet">
            Close the conversation
          </Link>
        }
      />
      {s.prompts.length > 0 && <PromptsPanel s={s} />}
    </div>
  );
}

export function ProjectPage({ id }: { id: number }) {
  const [project, setProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const query = new URLSearchParams(useSearch());
  const convParam = Number(query.get('conversation'));
  const conversationId = Number.isInteger(convParam) && convParam > 0 ? convParam : null;
  const msgParam = Number(query.get('message'));
  const messageId = Number.isInteger(msgParam) && msgParam > 0 ? msgParam : null;

  const load = useCallback(() => {
    tasksApi.project(id).then(setProject, (e: Error) => setError(e.message));
    tasksApi.list(id).then(setTasks, (e: Error) => setError(e.message));
  }, [id]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if ((e.type.startsWith('task.') || e.type === 'project.updated') && (e.data as { projectId?: number }).projectId === id) load();
    });
  }, [id, load]);

  if (error && !project) {
    return (
      <div className="page">
        <p role="alert" className="error">
          {error}
        </p>
        <Link to="/">Back to Home</Link>
      </div>
    );
  }
  if (!project) return <div className="page"><p className="muted">Loading the project…</p></div>;

  const open = (tasks ?? []).filter((t) => t.status !== 'done');
  const done = (tasks ?? []).filter((t) => t.status === 'done');
  const isVolume = project.storage === 'volume';
  const top = !isVolume && project.relPath.includes('/') ? project.relPath.split('/').slice(0, -1).join('/') : null;

  return (
    <div className="page page-project">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link to="/projects">Projects</Link>
          </li>
          {top && <li>{top}</li>}
          <li aria-current="page">{project.name}</li>
        </ol>
      </nav>
      <header className="page-head">
        <div className="page-title">
          <h1>{project.name}</h1>
          <span className="tag">{project.kind}</span>
          <AccountTag project={project} />
          {project.hasGit && <span className="tag">git</span>}
        </div>
        <p className="page-path" data-testid="project-place">
          {isVolume ? <span>{projectPlace(project)}</span> : <code className="code-inline">{project.relPath}</code>}
          {project.gitRemote && (
            <>
              {' '}
              from <code className="code-inline">{project.gitRemote}</code>
            </>
          )}
        </p>
        {project.description && <p className="page-desc">{project.description}</p>}
        {project.accountProblem && (
          <p className="notice" role="status" data-testid="account-problem">
            {project.accountProblem} <Link to={`/projects/${project.id}/settings#accounts`}>Pick another account</Link>
          </p>
        )}
        <div className="page-actions">
          <Link className="btn" to={`/projects/${project.id}/settings`}>
            Project settings
          </Link>
        </div>
      </header>

      <div className="project-grid">
        <div className="project-main">
          {conversationId !== null && <LooseChat key={conversationId} projectId={project.id} conversationId={conversationId} messageId={messageId} />}
          <section className="panel" aria-labelledby="tasks-title">
            <div className="panel-head">
              <h2 id="tasks-title">Tasks</h2>
              <span className="panel-sub">{plural(open.length, 'open task')}</span>
            </div>
            {tasks === null ? (
              <p className="muted">Loading tasks…</p>
            ) : open.length === 0 ? (
              <p className="hint">
                {isVolume
                  ? "No open tasks. Start one below. Each task works in the project folder inside the project's container."
                  : 'No open tasks. Start one below. Each task in a git project gets its own branch and worktree.'}
              </p>
            ) : (
              <ul className="strips" data-testid="task-list">
                {open.map((t) => (
                  <TaskStrip key={t.id} task={t} />
                ))}
              </ul>
            )}
            {done.length > 0 && (
              <div className="subsection">
                <button type="button" className="btn btn-sm btn-quiet" aria-expanded={showDone} onClick={() => setShowDone((s) => !s)}>
                  {showDone ? 'Hide' : 'Show'} {plural(done.length, 'finished task')}
                </button>
                {showDone && (
                  <ul className="strips strips--later">
                    {done.map((t) => (
                      <TaskStrip key={t.id} task={t} />
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
          <StartTaskForm project={project} onStarted={(t) => navigate(`/tasks/${t.id}`)} />
        </div>
        <aside className="project-side" aria-label="Project details">
          <RuntimePanel project={project} />
          <NasPanel key={project.id} projectId={project.id} />
          <LooseConversations projectId={project.id} current={conversationId} />
          {isVolume ? (
            <section className="panel" aria-labelledby="host-convs-none">
              <div className="panel-head">
                <h2 id="host-convs-none">Conversations outside ACC</h2>
              </div>
              <p className="hint">This project has no folder on the host, so no conversation outside ACC can belong to it.</p>
            </section>
          ) : (
            <HostConversations projectId={project.id} projectName={project.name} />
          )}
          <RemoveProjectPanel project={project} />
        </aside>
      </div>
    </div>
  );
}

export function TaskStrip({ task }: { task: Task }) {
  return (
    <li className={`strip strip--task strip--task-${task.status}`}>
      <span className="strip-kind">{STATUS_LABEL[task.status]}</span>
      <Link className="strip-main" to={`/tasks/${task.id}`}>
        <span className="strip-title">{task.name}</span>
        <span className="strip-meta">
          {task.branch ? (
            <code className="code-inline">{task.branch}</code>
          ) : (
            <span>{task.mode === 'main_checkout' ? 'main checkout' : 'project folder'}</span>
          )}
          {task.baseBranch && <span>from {task.baseBranch}</span>}
          {task.issueNumber && <span>issue #{task.issueNumber}</span>}
        </span>
      </Link>
      <span className="strip-time">{localTime(task.updatedAt)}</span>
    </li>
  );
}
