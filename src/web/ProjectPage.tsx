// The project page: its tasks and the task start form (spec sections 6.13,
// 6.16 item 2, and 6.20 item 2). A later milestone redesigns this page with
// the impeccable skill, so it stays plain.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { BranchList, GitHubIssue, Task, TaskPreview } from '../shared/tasks';
import type { Project } from '../shared/types';
import { subscribeEvents } from './api';
import { Link, navigate } from './router';
import { ApiError, tasksApi, type StartForm } from './tasks-api';

const STATUS_LABEL: Record<Task['status'], string> = { active: 'active', waiting: 'waiting on Dave', done: 'done' };

function startLabel(p: TaskPreview | null): string {
  if (!p) return 'Start task';
  if (p.mode === 'worktree' && p.branch) {
    return p.branchExists
      ? `Start: check out ${p.branch} in ${p.folder}`
      : `Start: create branch ${p.branch} in ${p.folder}`;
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
  const [branches, setBranches] = useState<BranchList | null>(null);
  const [preview, setPreview] = useState<TaskPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    tasksApi.branches(project.id).then(setBranches, () => setBranches(null));
  }, [project.id]);

  const form: StartForm = {
    name,
    description: description || null,
    doneCriteria: doneCriteria || null,
    mode,
    branch: branchEdited && branch ? branch : null,
    base: base || null,
    modelPin: modelPin || null,
    asanaUrl: asanaUrl || null,
    issue: issue ? { number: issue.number, title: issue.title, url: issue.url || null, body: issue.body || null } : null,
  };
  const formKey = JSON.stringify(form);

  useEffect(() => {
    if (!name.trim()) {
      setPreview(null);
      return;
    }
    const mine = ++seq.current;
    const handle = setTimeout(() => {
      tasksApi.preview(project.id, JSON.parse(formKey) as StartForm).then(
        (p) => {
          if (mine !== seq.current) return;
          setPreview(p);
          if (!branchEdited && p.branch) setBranch(p.branch);
        },
        (e: Error) => mine === seq.current && setError(e.message),
      );
    }, 250);
    return () => clearTimeout(handle);
  }, [formKey, project.id, name, branchEdited]);

  const loadIssues = () => {
    setIssueError(null);
    tasksApi.issues(project.id).then(setIssues, (e: Error) => setIssueError(e.message));
  };

  const pickIssue = (i: GitHubIssue) => {
    setIssue(i);
    setName(i.title);
    setBranchEdited(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview || preview.problems.length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const task = await tasksApi.create(project.id, form, preview.planKey);
      onStarted(task);
    } catch (err) {
      if (err instanceof ApiError && err.body?.details?.preview) setPreview(err.body.details.preview);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isGit = branches !== null;
  return (
    <form className="start-form" onSubmit={submit}>
      <h2>Start a task</h2>
      {project.gitRemote?.includes('github.com') && (
        <div className="issues">
          <button type="button" onClick={loadIssues}>Pick a GitHub issue</button>
          {issueError && <span className="error"> {issueError}</span>}
          {issue && (
            <span>
              {' '}Issue #{issue.number}{' '}
              <button type="button" onClick={() => setIssue(null)}>Clear</button>
            </span>
          )}
          {issues && (
            <ul className="issue-list">
              {issues.length === 0 && <li className="muted">No open issues.</li>}
              {issues.map((i) => (
                <li key={i.number}>
                  <button type="button" onClick={() => pickIssue(i)}>#{i.number} {i.title}</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
      </label>
      <label>
        Description (optional)
        <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </label>
      <label>
        What does done look like?
        <textarea value={doneCriteria} onChange={(e) => setDoneCriteria(e.target.value)} rows={2} />
      </label>
      {isGit && (
        <fieldset>
          <legend>Where the task works</legend>
          <label className="inline">
            <input type="radio" checked={mode === 'worktree'} onChange={() => setMode('worktree')} /> A new worktree on its own branch
          </label>
          <label className="inline">
            <input type="radio" checked={mode === 'main_checkout'} onChange={() => setMode('main_checkout')} /> The main checkout
          </label>
        </fieldset>
      )}
      {isGit && mode === 'worktree' && (
        <label>
          Branch
          <input
            value={branch}
            onChange={(e) => {
              setBranch(e.target.value);
              setBranchEdited(e.target.value.trim() !== '');
            }}
            maxLength={100}
          />
        </label>
      )}
      {isGit && (
        <label>
          Base
          <select value={base} onChange={(e) => setBase(e.target.value)}>
            <option value="">Default branch ({branches.defaultBranch ?? 'none'})</option>
            {branches.local.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            {branches.remote.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
          </select>
        </label>
      )}
      <details>
        <summary>More options</summary>
        <label>
          Model pin (optional)
          <input value={modelPin} onChange={(e) => setModelPin(e.target.value)} placeholder="claude-opus-5-5" maxLength={100} />
        </label>
        <label>
          Asana link (optional)
          <input value={asanaUrl} onChange={(e) => setAsanaUrl(e.target.value)} placeholder="https://app.asana.com/..." />
        </label>
      </details>

      {preview && (
        <div className="preview" aria-live="polite">
          <h3>What start will do</h3>
          <ol>{preview.actions.map((a) => <li key={a}>{a}</li>)}</ol>
          {preview.problems.length > 0 && (
            <ul className="error">{preview.problems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy || !preview || preview.problems.length > 0}>
        {busy ? 'Starting…' : startLabel(preview)}
      </button>
    </form>
  );
}

export function ProjectPage({ id }: { id: number }) {
  const [project, setProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    tasksApi.project(id).then(setProject, (e: Error) => setError(e.message));
    tasksApi.list(id).then(setTasks, (e: Error) => setError(e.message));
  }, [id]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type.startsWith('task.') && (e.data as { projectId?: number }).projectId === id) load();
    });
  }, [id, load]);

  if (error) return <main><p><Link to="/">Home</Link></p><p role="alert" className="error">{error}</p></main>;
  if (!project) return <main><p className="muted">Loading…</p></main>;

  return (
    <main>
      <p><Link to="/">Home</Link></p>
      <header>
        <h1>{project.name}</h1>
        <span className={`badge kind-${project.kind}`}>{project.kind}</span>
      </header>
      <p className="muted">{project.relPath}</p>
      {project.description && <p>{project.description}</p>}

      <section>
        <h2>Tasks</h2>
        {tasks.length === 0 && <p className="muted">No tasks yet.</p>}
        <ul className="tasks">
          {tasks.map((t) => (
            <li key={t.id} className="task">
              <Link to={`/tasks/${t.id}`}>{t.name}</Link>{' '}
              <span className={`badge status-${t.status}`}>{STATUS_LABEL[t.status]}</span>{' '}
              {t.branch && <code>{t.branch}</code>}
            </li>
          ))}
        </ul>
      </section>

      <StartTaskForm project={project} onStarted={(t) => navigate(`/tasks/${t.id}`)} />
    </main>
  );
}
