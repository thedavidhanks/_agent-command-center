// The task page: the branch's changed files, a diff view, and a read-only
// file tree (spec sections 6.13 and 6.16 item 3). The chat, prompts, and
// helper panel arrive with the session manager. A later milestone redesigns
// this page with the impeccable skill, so it stays plain.
import { useCallback, useEffect, useState } from 'react';
import type { ChangesResult, DiffResult, FileContent, Task, TaskDoneReport, TreeResult, WorktreeInfo } from '../shared/tasks';
import { subscribeEvents } from './api';
import { Link } from './router';
import { tasksApi, type WorkingFolder } from './tasks-api';

const STATUS_LETTER: Record<string, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  type_changed: 'T',
  unmerged: 'U',
  untracked: '?',
  unknown: '·',
};

function DiffView({ diff }: { diff: DiffResult }) {
  if (!diff.diff) return <p className="muted">No differences.</p>;
  return (
    <>
      {diff.truncated && <p className="muted">The diff is too large, so ACC shows only its start.</p>}
      <pre className="diff">
        {diff.diff.split('\n').map((line, i) => {
          let cls = '';
          if (line.startsWith('+') && !line.startsWith('+++')) cls = 'add';
          else if (line.startsWith('-') && !line.startsWith('---')) cls = 'del';
          else if (line.startsWith('@@')) cls = 'hunk';
          else if (line.startsWith('diff --git')) cls = 'file';
          return <span key={i} className={cls}>{line + '\n'}</span>;
        })}
      </pre>
    </>
  );
}

function Changes({ taskId, refreshKey }: { taskId: number; refreshKey: number }) {
  const [changes, setChanges] = useState<ChangesResult | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    tasksApi.changes(taskId).then(setChanges, (e: Error) => setError(e.message));
  }, [taskId, refreshKey]);

  const show = (path: string | null) => {
    setSelected(path);
    setDiff(null);
    tasksApi.diff(taskId, path ?? undefined).then(setDiff, (e: Error) => setError(e.message));
  };

  if (error) return <p className="error">{error}</p>;
  if (!changes) return <p className="muted">Loading changes…</p>;
  return (
    <div>
      <p className="muted">
        Compared with {changes.base} from commit {changes.mergeBase.slice(0, 8)}
        {changes.includesWorkingTree ? ', including uncommitted work.' : '.'}
      </p>
      {changes.files.length === 0 ? (
        <p className="muted">No changed files.</p>
      ) : (
        <>
          <button type="button" onClick={() => show(null)} aria-pressed={selected === null && diff !== null}>
            Show all changes
          </button>
          <ul className="changed-files">
            {changes.files.map((f) => (
              <li key={f.path}>
                <button type="button" className="link" onClick={() => show(f.path)} aria-pressed={selected === f.path}>
                  <code title={f.status}>{STATUS_LETTER[f.status]}</code> {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                </button>{' '}
                <span className="muted">{f.binary ? 'binary' : `+${f.additions ?? 0} −${f.deletions ?? 0}`}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {diff && <DiffView diff={diff} />}
    </div>
  );
}

function FileBrowser({ taskId, refreshKey }: { taskId: number; refreshKey: number }) {
  const [dir, setDir] = useState('');
  const [tree, setTree] = useState<TreeResult | null>(null);
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    tasksApi.tree(taskId, dir).then(setTree, (e: Error) => setError(e.message));
  }, [taskId, dir, refreshKey]);

  const open = (path: string) => {
    setError(null);
    setFile(null);
    tasksApi.file(taskId, path).then(setFile, (e: Error) => setError(e.message));
  };

  const parts = dir ? dir.split('/') : [];
  return (
    <div>
      <p className="breadcrumbs">
        <button type="button" className="link" onClick={() => setDir('')}>{tree?.ref ?? 'root'}</button>
        {parts.map((p, i) => (
          <span key={i}>
            {' / '}
            <button type="button" className="link" onClick={() => setDir(parts.slice(0, i + 1).join('/'))}>{p}</button>
          </span>
        ))}
      </p>
      {error && <p className="error">{error}</p>}
      {tree && (
        <ul className="tree">
          {tree.entries.map((e) => (
            <li key={e.path}>
              {e.type === 'dir' ? (
                <button type="button" className="link" onClick={() => setDir(e.path)}>{e.name}/</button>
              ) : e.type === 'file' ? (
                <button type="button" className="link" onClick={() => open(e.path)}>{e.name}</button>
              ) : (
                <span className="muted">{e.name} ({e.type})</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {file && (
        <div>
          <h3>{file.path}</h3>
          <pre className="file">{file.content}</pre>
        </div>
      )}
    </div>
  );
}

function Worktrees({ projectId, taskId }: { projectId: number; taskId: number }) {
  const [list, setList] = useState<WorktreeInfo[] | null>(null);
  useEffect(() => {
    tasksApi.worktrees(projectId).then(setList, () => setList(null));
  }, [projectId, taskId]);
  if (!list || list.length <= 1) return null;
  return (
    <section>
      <h2>Worktrees in this project</h2>
      <p className="muted">Helper agents can make worktrees of their own. They are not ACC tasks.</p>
      <ul>
        {list.map((w) => (
          <li key={w.path}>
            <code>{w.relPath ?? w.path}</code> {w.branch ? `on ${w.branch}` : w.detached ? '(detached)' : ''}{' '}
            <span className="badge">{w.kind === 'main' ? 'main checkout' : w.kind === 'task' ? (w.taskId === taskId ? 'this task' : 'task') : 'not an ACC task'}</span>
            {w.prunable && <span className="badge">prunable</span>}
            {w.taskId !== null && w.taskId !== taskId && <> <Link to={`/tasks/${w.taskId}`}>open</Link></>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function DonePanel({ task, onChange }: { task: Task; onChange: () => void }) {
  const [report, setReport] = useState<TaskDoneReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (task.status === 'done') tasksApi.doneReport(task.id).then(setReport, (e: Error) => setError(e.message));
    else setReport(null);
  }, [task.id, task.status, task.worktreeRemovedAt]);

  const act = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn().then(onChange, (e: Error) => setError(e.message)).finally(() => setBusy(false));
  };

  const remove = () => {
    const warn =
      report?.unpushed && report.unpushed.count > 0
        ? `The branch ${report.unpushed.branch} has ${report.unpushed.count} commits that no remote holds. They stay on the branch. `
        : '';
    if (!window.confirm(`${warn}Remove the folder ${task.worktreeRelPath}? ACC keeps the branch and pushes nothing.`)) return;
    act(() => tasksApi.removeWorktree(task.id));
  };

  return (
    <div className="done-panel">
      {task.status !== 'done' ? (
        <>
          {task.status === 'active' ? (
            <button type="button" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'waiting' }))}>Mark waiting on Dave</button>
          ) : (
            <button type="button" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'active' }))}>Mark active</button>
          )}{' '}
          <button type="button" disabled={busy} onClick={() => act(() => tasksApi.done(task.id))}>Mark done</button>
        </>
      ) : (
        <>
          <button type="button" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'active' }))}>Reopen</button>
          {report?.unpushed && report.unpushed.count > 0 && (
            <div className="warning" role="status">
              <p>
                The branch {report.unpushed.branch} has {report.unpushed.count} commits that no remote holds.
                {report.unpushed.hasRemotes ? '' : ' The repo has no remote.'}
              </p>
              <ul>{report.unpushed.commits.map((c) => <li key={c.sha}><code>{c.sha.slice(0, 8)}</code> {c.subject}</li>)}</ul>
            </div>
          )}
          {report?.canRemoveWorktree && (
            <button type="button" disabled={busy} onClick={remove}>Remove the worktree folder</button>
          )}
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

export function TaskPage({ id }: { id: number }) {
  const [task, setTask] = useState<Task | null>(null);
  const [folder, setFolder] = useState<WorkingFolder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const load = useCallback(() => {
    tasksApi.task(id).then(
      (r) => {
        setTask(r.task);
        setFolder(r.workingFolder);
      },
      (e: Error) => setError(e.message),
    );
  }, [id]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type.startsWith('task.') && (e.data as { taskId?: number }).taskId === id) load();
    });
  }, [id, load]);

  if (error) return <main><p><Link to="/">Home</Link></p><p role="alert" className="error">{error}</p></main>;
  if (!task || !folder) return <main><p className="muted">Loading…</p></main>;

  const hasGit = task.mode !== 'project_folder';
  return (
    <main>
      <p>
        <Link to="/">Home</Link> / <Link to={`/projects/${task.projectId}`}>Project</Link>
      </p>
      <header>
        <h1>{task.name}</h1>
        <span className={`badge status-${task.status}`}>{task.status === 'waiting' ? 'waiting on Dave' : task.status}</span>
      </header>
      <dl className="facts">
        {task.branch && (<><dt>Branch</dt><dd><code>{task.branch}</code>{task.baseBranch && <> from <code>{task.baseBranch}</code></>}</dd></>)}
        <dt>Works in</dt>
        <dd>
          {folder.relPath ? <code>{folder.relPath}</code> : 'the project folder'}
          {task.mode === 'main_checkout' && ' (main checkout)'}
          {folder.worktreeRemoved && ' (worktree removed)'}
          {task.mode === 'worktree' && !folder.worktreeRemoved && (task.worktreeRelative ? ', relative paths' : ', absolute paths')}
        </dd>
        {task.doneCriteria && (<><dt>Done looks like</dt><dd>{task.doneCriteria}</dd></>)}
        {task.modelPin && (<><dt>Model pin</dt><dd><code>{task.modelPin}</code></dd></>)}
        {task.issueUrl && (<><dt>Issue</dt><dd><a href={task.issueUrl} target="_blank" rel="noreferrer">#{task.issueNumber}</a></dd></>)}
        {task.asanaUrl && (<><dt>Asana</dt><dd><a href={task.asanaUrl} target="_blank" rel="noreferrer">Asana task</a></dd></>)}
      </dl>
      {task.description && <p className="task-desc">{task.description}</p>}

      <DonePanel task={task} onChange={() => { load(); setRefreshKey((k) => k + 1); }} />

      {hasGit ? (
        <>
          <section>
            <h2>Changed files</h2>
            <button type="button" onClick={() => setRefreshKey((k) => k + 1)}>Refresh</button>
            <Changes taskId={task.id} refreshKey={refreshKey} />
          </section>
          <section>
            <h2>Files</h2>
            <FileBrowser taskId={task.id} refreshKey={refreshKey} />
          </section>
          <Worktrees projectId={task.projectId} taskId={task.id} />
        </>
      ) : (
        <p className="muted">This project has no git repo, so ACC shows no changes or branch files.</p>
      )}
    </main>
  );
}
