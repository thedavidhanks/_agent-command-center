// The project page (spec section 6.16, item 2): its tasks, the task start form
// with its preview (sections 6.13 items 2 to 4, and 6.20 item 2), the runtime
// status and capability check (section 6.4), the conversations without a task,
// and the host conversations (section 6.15). `?conversation=<id>` opens a
// conversation without a task in a chat at the top, and `&message=<id>` marks
// the message that a Review link names (section 6.19, item 22).
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AsanaTask } from '../../shared/asana';
import type { BranchList, GitHubIssue, Task, TaskPreview } from '../../shared/tasks';
import type { CapabilityItem, Project, RuntimeStatus } from '../../shared/types';
import type { Conversation } from '../../shared/sessions';
import { api, subscribeEvents } from '../api';
import { HostConversations } from '../components/HostConversations';
import { AccOffer, DefinitionPicker, FailedChecks } from '../components/RuntimeChoice';
import { RefreshIcon } from '../components/icons';
import { ChatPanel, PromptsPanel } from '../components/SessionPanels';
import { localTime, plural } from '../lib/format';
import { projectPlace, volumeOpenHint } from '../lib/project-place';
import { RemoveProjectPanel } from '../components/RemoveProjectPanel';
import { failureHeadline, offersAccContainer } from '../lib/runtime-logic';
import { Link, navigate, useSearch } from '../router';
import { asanaApi } from '../phase3-api';
import { sessionsApi } from '../sessions/api';
import { saveFirstMessage } from '../sessions/first-message';
import { useTaskSessions } from '../sessions/useTaskSessions';
import { ApiError, tasksApi, type StartForm } from '../tasks-api';

const STATUS_LABEL: Record<Task['status'], string> = { active: 'Active', waiting: 'Waiting on Dave', done: 'Done' };

export function startLabel(p: TaskPreview | null): string {
  if (!p) return 'Start task';
  if (p.mode === 'worktree' && p.branch) {
    return p.branchExists ? `Start: check out ${p.branch} in ${p.folder}` : `Start: create branch ${p.branch} in ${p.folder}`;
  }
  if (p.mode === 'main_checkout') return 'Start in the main checkout';
  return 'Start in the project folder';
}

function StartTaskForm({ project, onStarted }: { project: Project; onStarted: (t: Task) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [doneCriteria, setDoneCriteria] = useState('');
  const [mode, setMode] = useState<'worktree' | 'main_checkout'>('worktree');
  const [branch, setBranch] = useState('');
  const [branchEdited, setBranchEdited] = useState(false);
  const [base, setBase] = useState('');
  const [modelPin, setModelPin] = useState('');
  const [asanaUrl, setAsanaUrl] = useState('');
  const [issue, setIssue] = useState<GitHubIssue | null>(null);
  const [issues, setIssues] = useState<GitHubIssue[] | null>(null);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [asanaTask, setAsanaTask] = useState<AsanaTask | null>(null);
  const [asanaTasks, setAsanaTasks] = useState<AsanaTask[] | null>(null);
  const [asanaWorkspace, setAsanaWorkspace] = useState<string | null>(null);
  const [asanaError, setAsanaError] = useState<string | null>(null);
  const [asanaLoading, setAsanaLoading] = useState(false);
  const [branches, setBranches] = useState<BranchList | null>(null);
  const [preview, setPreview] = useState<TaskPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const id = useId();

  useEffect(() => {
    if (!project.hasGit || project.storage === 'volume') return;
    tasksApi.branches(project.id).then(setBranches, () => setBranches(null));
  }, [project.id, project.hasGit, project.storage]);

  const form: StartForm = {
    name,
    description: description || null,
    doneCriteria: doneCriteria || null,
    mode,
    branch: branchEdited && branch ? branch : null,
    base: base || null,
    modelPin: modelPin || null,
    asanaUrl: asanaTask ? null : asanaUrl || null,
    issue: issue ? { number: issue.number, title: issue.title, url: issue.url || null, body: issue.body || null } : null,
    asanaTaskGid: asanaTask?.gid ?? null,
  };
  const formKey = JSON.stringify(form);

  useEffect(() => {
    if (!name.trim()) {
      setPreview(null);
      return;
    }
    const mine = ++seq.current;
    setPreviewing(true);
    const handle = setTimeout(() => {
      tasksApi.preview(project.id, JSON.parse(formKey) as StartForm).then(
        (p) => {
          if (mine !== seq.current) return;
          setPreview(p);
          setPreviewing(false);
          setError(null);
          if (!branchEdited && p.branch) setBranch(p.branch);
        },
        (e: Error) => {
          if (mine !== seq.current) return;
          setPreviewing(false);
          setError(e.message);
        },
      );
    }, 250);
    return () => clearTimeout(handle);
  }, [formKey, project.id, name, branchEdited]);

  const loadIssues = () => {
    setIssueError(null);
    setAsanaTasks(null);
    tasksApi.issues(project.id).then(setIssues, (e: Error) =>
      setIssueError(
        e instanceof ApiError && e.status === 503
          ? `ACC can't list GitHub issues until the project's runtime is ready. ${e.message} Start the container in the Runtime panel, then try again.`
          : e.message,
      ),
    );
  };

  // Dave's open Asana tasks in the workspace of the project's account (spec section 6.13, item 1.2).
  const loadAsana = () => {
    setAsanaError(null);
    setIssues(null);
    if (project.account === 'none') {
      setAsanaError('none');
      return;
    }
    setAsanaLoading(true);
    asanaApi
      .projectTasks(project.id)
      .then(
        (r) => {
          setAsanaTasks(r.tasks);
          setAsanaWorkspace(r.workspace.name || null);
        },
        (e: Error) => setAsanaError(e.message),
      )
      .finally(() => setAsanaLoading(false));
  };

  const pickAsana = (t: AsanaTask) => {
    setAsanaTask(t);
    setIssue(null);
    setName(t.name);
    setDescription(t.notes);
    setBranchEdited(false);
    setAsanaTasks(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview || preview.problems.length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const task = await tasksApi.create(project.id, form, preview.planKey);
      saveFirstMessage(task.id, preview.firstMessageSeed);
      onStarted(task);
    } catch (err) {
      if (err instanceof ApiError && err.body?.details?.preview) setPreview(err.body.details.preview);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isGit = branches !== null;
  const blocked = !preview || preview.problems.length > 0 || previewing;
  return (
    <form className="panel start-form" onSubmit={submit} aria-labelledby={`${id}-title`}>
      <div className="panel-head">
        <h2 id={`${id}-title`}>Start a task</h2>
        <div className="panel-tools">
          <button type="button" className="btn btn-sm" onClick={loadAsana} disabled={asanaLoading} aria-expanded={asanaTasks !== null}>
            {asanaLoading ? 'Loading Asana tasks…' : 'Pick an Asana task'}
          </button>
          {project.gitRemote?.includes('github.com') && (
            <button type="button" className="btn btn-sm" onClick={loadIssues} aria-expanded={issues !== null}>
              Pick a GitHub issue
            </button>
          )}
        </div>
      </div>
      {asanaError && (
        <p className="notice" role="status" data-testid="asana-error">
          {asanaError === 'none' ? (
            <>
              This project has the account "none", so it has no Asana workspace.{' '}
              <Link to={`/projects/${project.id}/settings`}>Set its account in project settings</Link>.
            </>
          ) : (
            <>
              {asanaError}
              {/settings page/.test(asanaError) && (
                <>
                  {' '}
                  <Link to="/settings">Open Settings</Link>.
                </>
              )}
            </>
          )}
        </p>
      )}
      {asanaTasks && (
        <div className="picker" data-testid="asana-picker">
          <div className="picker-head">
            <span className="hint">
              {asanaTasks.length === 0
                ? `You have no open Asana tasks${asanaWorkspace ? ` in ${asanaWorkspace}` : ''}.`
                : `Your open Asana tasks${asanaWorkspace ? ` in ${asanaWorkspace}` : ''}. ACC only reads them.`}
            </span>
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setAsanaTasks(null)}>
              Close the list
            </button>
          </div>
          {asanaTasks.length > 0 && (
            <ul className="issue-list" aria-label="Open Asana tasks">
              {asanaTasks.map((t) => (
                <li key={t.gid}>
                  <button type="button" className="btn btn-quiet btn-sm picker-row" aria-pressed={asanaTask?.gid === t.gid} onClick={() => pickAsana(t)}>
                    <span className="picker-title">{t.name}</span>
                    {t.dueOn && <span className="hint">due {t.dueOn}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {asanaTask && (
        <p className="hint" data-testid="asana-picked">
          From the Asana task "{asanaTask.name}". The first message carries its notes and link.{' '}
          <button type="button" className="link" onClick={() => setAsanaTask(null)}>
            Clear the Asana task
          </button>
        </p>
      )}
      {issueError && (
        <p className="notice" role="status" data-testid="issue-error">
          {issueError}
        </p>
      )}
      {issues && (
        <ul className="issue-list" aria-label="Open GitHub issues">
          {issues.length === 0 && <li className="muted">No open issues.</li>}
          {issues.map((i) => (
            <li key={i.number}>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                aria-pressed={issue?.number === i.number}
                onClick={() => {
                  setIssue(i);
                  setAsanaTask(null);
                  setName(i.title);
                  setBranchEdited(false);
                }}
              >
                #{i.number} {i.title}
              </button>
            </li>
          ))}
        </ul>
      )}
      {issue && (
        <p className="hint">
          From issue #{issue.number}.{' '}
          <button type="button" className="link" onClick={() => setIssue(null)}>
            Clear the issue
          </button>
        </p>
      )}

      <div className="field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-desc`}>
          Description <span className="optional">optional</span>
        </label>
        <textarea id={`${id}-desc`} value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-done`}>What does done look like?</label>
        <textarea
          id={`${id}-done`}
          value={doneCriteria}
          onChange={(e) => setDoneCriteria(e.target.value)}
          rows={2}
          aria-describedby={`${id}-done-hint`}
        />
        <p className="hint" id={`${id}-done-hint`}>
          The lead agent checks its work against this answer before it reports that the task is done.
        </p>
      </div>

      {isGit && (
        <fieldset className="field">
          <legend>Where the task works</legend>
          <div className="choice-row">
            <label className="choice">
              <input type="radio" name={`${id}-mode`} checked={mode === 'worktree'} onChange={() => setMode('worktree')} />
              <span>A new worktree on its own branch</span>
            </label>
            <label className="choice">
              <input type="radio" name={`${id}-mode`} checked={mode === 'main_checkout'} onChange={() => setMode('main_checkout')} />
              <span>The main checkout</span>
            </label>
          </div>
        </fieldset>
      )}
      {isGit && (
        <div className="field-row">
          {mode === 'worktree' && (
            <div className="field">
              <label htmlFor={`${id}-branch`}>Proposed branch</label>
              <input
                id={`${id}-branch`}
                className="mono"
                value={branch}
                placeholder="ACC proposes one from the name"
                onChange={(e) => {
                  setBranch(e.target.value);
                  setBranchEdited(e.target.value.trim() !== '');
                }}
                maxLength={100}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor={`${id}-base`}>Base</label>
            <select id={`${id}-base`} value={base} onChange={(e) => setBase(e.target.value)}>
              <option value="">Default branch ({branches.defaultBranch ?? 'none'})</option>
              {branches.local.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
              {branches.remote.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {project.storage === 'volume' ? (
        <p className="hint">
          This project lives in an ACC volume, so the task works in the project folder inside its container. ACC creates no branch and no worktree for
          it yet.
        </p>
      ) : (
        !project.hasGit && <p className="hint">This project has no git repo, so the task works in the project folder.</p>
      )}
      <details className="more">
        <summary>More options</summary>
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${id}-model`}>
              Model pin <span className="optional">optional</span>
            </label>
            <input id={`${id}-model`} className="mono" value={modelPin} onChange={(e) => setModelPin(e.target.value)} placeholder="claude-opus-5-5" maxLength={100} />
          </div>
          {!asanaTask && (
            <div className="field">
              <label htmlFor={`${id}-asana`}>
                Asana link <span className="optional">optional</span>
              </label>
              <input id={`${id}-asana`} value={asanaUrl} onChange={(e) => setAsanaUrl(e.target.value)} placeholder="https://app.asana.com/…" />
            </div>
          )}
        </div>
      </details>

      <div className={`preview${preview ? '' : ' preview--empty'}`} aria-live="polite" data-testid="task-preview">
        <h3>What the start button will do</h3>
        {!preview ? (
          <p className="hint">Type a name to see the plan. ACC changes nothing until you press the start button.</p>
        ) : (
          <>
            <ol className="preview-actions">
              {preview.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
            {preview.firstMessageSeed && (
              <details className="preview-seed" data-testid="first-message-seed">
                <summary>The first message to the agent</summary>
                <p className="hint">The chat on the task page starts with this text. You can edit it before you send it.</p>
                <pre className="code-block">{preview.firstMessageSeed}</pre>
              </details>
            )}
            {preview.changesGitConfig && (
              <p className="notice">The repo's git config will change, because the worktree uses relative paths.</p>
            )}
            {preview.problems.length > 0 && (
              <ul className="error-list">
                {preview.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn-primary btn-start" disabled={busy || blocked} data-testid="start-task">
          {busy ? 'Starting…' : startLabel(preview)}
        </button>
      </div>
    </form>
  );
}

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
            <Link to="/">Home</Link>
          </li>
          {top && <li>{top}</li>}
          <li aria-current="page">{project.name}</li>
        </ol>
      </nav>
      <header className="page-head">
        <div className="page-title">
          <h1>{project.name}</h1>
          <span className="tag">{project.kind}</span>
          {project.account !== 'none' && <span className="tag">{project.account} account</span>}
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
