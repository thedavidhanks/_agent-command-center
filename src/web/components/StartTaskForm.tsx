// The task start form with its preview (spec sections 6.13, items 2 to 4, and
// 6.20, item 2). The project page shows it, and Home's New conversation opens it from More options.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AsanaTask } from '../../shared/asana';
import type { BranchList, GitHubIssue, Task, TaskPreview } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import { asanaApi } from '../phase3-api';
import { Link } from '../router';
import { saveFirstMessage } from '../sessions/first-message';
import { ApiError, tasksApi, type StartForm } from '../tasks-api';

export function startLabel(p: TaskPreview | null): string {
  if (!p) return 'Start task';
  if (p.mode === 'worktree' && p.branch) {
    return p.branchExists ? `Start: check out ${p.branch} in ${p.folder}` : `Start: create branch ${p.branch} in ${p.folder}`;
  }
  if (p.mode === 'main_checkout') return 'Start in the main checkout';
  return 'Start in the project folder';
}

export function StartTaskForm({ project, onStarted, initialDescription = '' }: { project: Project; onStarted: (t: Task) => void; initialDescription?: string }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState(initialDescription);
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
    if (!project.hasGit) return;
    tasksApi.branches(project.id).then(setBranches, () => setBranches(null));
  }, [project.id, project.hasGit]);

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

  // Dave's open Asana tasks in the workspace of the project's Asana account (spec section 6.13, item 1.2).
  const loadAsana = () => {
    setAsanaError(null);
    setIssues(null);
    if (project.asanaAccountId === null) {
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
              This project has no Asana account, so ACC can&rsquo;t list any tasks.{' '}
              <Link to={`/projects/${project.id}/settings`}>Pick one in the project settings</Link>.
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
      {!project.hasGit && <p className="hint">This project has no git repo, so the task works in the project folder.</p>}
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
                <p className="hint">The task's chat starts with this text. You can edit it before you send it.</p>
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
