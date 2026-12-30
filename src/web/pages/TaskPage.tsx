// The task page (spec section 6.16, item 3): the lead agent chat, the pending
// prompts, the helper and usage panel, and the branch's changed files, diff,
// and file tree (section 6.13).
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ChangesResult, DiffResult, FileContent, Task, TaskDoneReport, TreeResult, WorktreeInfo } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import { subscribeEvents } from '../api';
import { ChatPanel, PromptsPanel, UsagePanel } from '../components/SessionPanels';
import { FileIcon, FolderIcon, RefreshIcon } from '../components/icons';
import { plural } from '../lib/format';
import { Link, useSearch } from '../router';
import { clearFirstMessage, peekFirstMessage } from '../sessions/first-message';
import { useTaskSessions } from '../sessions/useTaskSessions';
import { tasksApi, type WorkingFolder } from '../tasks-api';
import { ModelPinFact } from '../components/ProjectEdits';

const STATUS_LETTER: Record<string, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  type_changed: 'T',
  unmerged: 'U',
  untracked: 'N',
  unknown: '?',
};

const STATUS_WORD: Record<string, string> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
  type_changed: 'type changed',
  unmerged: 'unmerged',
  untracked: 'new, not committed',
  unknown: 'unknown',
};

export function DiffView({ diff }: { diff: DiffResult }) {
  if (!diff.diff) return <p className="hint">No differences.</p>;
  return (
    <>
      {diff.truncated && <p className="notice">The diff is too large, so ACC shows only its start.</p>}
      <pre className="diff" tabIndex={0} aria-label="Diff">
        {diff.diff.split('\n').map((line, i) => {
          let cls = 'ctx';
          if (line.startsWith('+') && !line.startsWith('+++')) cls = 'add';
          else if (line.startsWith('-') && !line.startsWith('---')) cls = 'del';
          else if (line.startsWith('@@')) cls = 'hunk';
          else if (line.startsWith('diff --git') || line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ')) cls = 'file';
          return (
            <span key={i} className={`dl dl--${cls}`}>
              {line + '\n'}
            </span>
          );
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

  const show = useCallback(
    (path: string | null) => {
      setSelected(path);
      setDiff(null);
      tasksApi.diff(taskId, path ?? undefined).then(setDiff, (e: Error) => setError(e.message));
    },
    [taskId],
  );

  useEffect(() => {
    setError(null);
    tasksApi.changes(taskId).then(
      (c) => {
        setChanges(c);
        // Show every change at once, so the diff is never blank.
        if (c.files.length > 0) show(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [taskId, refreshKey, show]);

  if (error) return <p className="error">{error}</p>;
  if (!changes) return <p className="muted">Loading changes…</p>;
  const adds = changes.files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const dels = changes.files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  return (
    <div className="split">
      <div className="split-list">
        <p className="hint">
          {plural(changes.files.length, 'file')} changed against <code className="code-inline">{changes.base}</code> from commit{' '}
          <code className="code-inline">{changes.mergeBase.slice(0, 8)}</code>
          {changes.includesWorkingTree ? ', including uncommitted work.' : '.'}
        </p>
        {changes.files.length === 0 ? (
          <p className="hint">No changed files yet.</p>
        ) : (
          <>
            <button type="button" className={`file-row file-row--all${selected === null ? ' is-current' : ''}`} aria-pressed={selected === null} onClick={() => show(null)}>
              <span className="file-path">All changes</span>
              <span className="file-stat">
                <span className="add">+{adds}</span> <span className="del">−{dels}</span>
              </span>
            </button>
            <ul className="file-list" data-testid="changed-files">
              {changes.files.map((f) => (
                <li key={f.path}>
                  <button type="button" className={`file-row${selected === f.path ? ' is-current' : ''}`} aria-pressed={selected === f.path} onClick={() => show(f.path)}>
                    <span className={`file-status file-status--${f.status}`} title={STATUS_WORD[f.status]}>
                      <span aria-hidden="true">{STATUS_LETTER[f.status]}</span>
                      <span className="visually-hidden">{STATUS_WORD[f.status]}</span>
                    </span>
                    <span className="file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
                    <span className="file-stat">
                      {f.binary ? (
                        'binary'
                      ) : (
                        <>
                          <span className="add">+{f.additions ?? 0}</span> <span className="del">−{f.deletions ?? 0}</span>
                        </>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="split-view">{diff ? <DiffView diff={diff} /> : changes.files.length > 0 && <p className="muted">Loading the diff…</p>}</div>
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
    <div className="split">
      <div className="split-list">
        <nav aria-label="Folder" className="crumbs crumbs--small">
          <ol>
            <li>
              <button type="button" className="link" onClick={() => setDir('')}>
                {tree?.ref ?? 'root'}
              </button>
            </li>
            {parts.map((p, i) => (
              <li key={i}>
                <button type="button" className="link" onClick={() => setDir(parts.slice(0, i + 1).join('/'))}>
                  {p}
                </button>
              </li>
            ))}
          </ol>
        </nav>
        {error && <p className="error">{error}</p>}
        {tree && (
          <ul className="file-list" data-testid="file-tree">
            {tree.entries.map((e) => (
              <li key={e.path}>
                {e.type === 'dir' ? (
                  <button type="button" className="file-row" onClick={() => setDir(e.path)}>
                    <FolderIcon />
                    <span className="file-path">{e.name}/</span>
                  </button>
                ) : e.type === 'file' ? (
                  <button type="button" className={`file-row${file?.path === e.path ? ' is-current' : ''}`} aria-pressed={file?.path === e.path} onClick={() => open(e.path)}>
                    <FileIcon />
                    <span className="file-path">{e.name}</span>
                    {e.size !== null && <span className="file-stat">{e.size < 1024 ? `${e.size} B` : `${Math.round(e.size / 1024)} KB`}</span>}
                  </button>
                ) : (
                  <span className="file-row file-row--static">
                    <span className="file-path">{e.name}</span>
                    <span className="file-stat">{e.type}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="split-view">
        {file ? (
          <>
            <p className="file-title">
              <code className="code-inline">{file.path}</code> <span className="hint">read-only, at {file.ref}</span>
            </p>
            <pre className="file-view" tabIndex={0} aria-label={`Contents of ${file.path}`}>
              {file.content}
            </pre>
          </>
        ) : (
          <p className="hint">Pick a file to read it. ACC never changes the checked-out branch.</p>
        )}
      </div>
    </div>
  );
}

function Worktrees({ projectId, taskId }: { projectId: number; taskId: number }) {
  const [list, setList] = useState<WorktreeInfo[] | null>(null);
  useEffect(() => {
    tasksApi.worktrees(projectId).then(setList, () => setList([]));
  }, [projectId, taskId]);
  if (!list) return <p className="muted">Loading worktrees…</p>;
  return (
    <>
      <p className="hint">Helper agents can make worktrees of their own. They are not ACC tasks, but ACC lists them here.</p>
      <table className="table">
        <caption className="visually-hidden">Worktrees in this project</caption>
        <thead>
          <tr>
            <th scope="col">Folder</th>
            <th scope="col">Branch</th>
            <th scope="col">Kind</th>
          </tr>
        </thead>
        <tbody>
          {list.map((w) => (
            <tr key={w.path}>
              <td className="mono">{w.relPath ?? w.path}</td>
              <td className="mono">{w.branch ?? (w.detached ? 'detached' : '')}</td>
              <td>
                {w.kind === 'main' ? 'main checkout' : w.kind === 'task' ? (w.taskId === taskId ? 'this task' : <Link to={`/tasks/${w.taskId}`}>another task</Link>) : 'not an ACC task'}
                {w.prunable && <span className="tag tag--warn">prunable</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function DonePanel({ task, onChange }: { task: Task; onChange: () => void }) {
  const [report, setReport] = useState<TaskDoneReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (task.status === 'done') tasksApi.doneReport(task.id).then(setReport, (e: Error) => setError(e.message));
    else setReport(null);
  }, [task.id, task.status, task.worktreeRemovedAt]);

  const act = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .then(onChange, (e: Error) => setError(e.message))
      .finally(() => {
        setBusy(false);
        setConfirming(false);
      });
  };

  const unpushed = report?.unpushed && report.unpushed.count > 0 ? report.unpushed : null;
  return (
    <div className="task-actions">
      <div className="actions">
        {task.status === 'active' && (
          <button type="button" className="btn" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'waiting' }))}>
            Mark waiting on Dave
          </button>
        )}
        {task.status === 'waiting' && (
          <button type="button" className="btn" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'active' }))}>
            Mark active
          </button>
        )}
        {task.status !== 'done' ? (
          <button type="button" className="btn" disabled={busy} onClick={() => act(() => tasksApi.done(task.id))}>
            Mark done
          </button>
        ) : (
          <button type="button" className="btn" disabled={busy} onClick={() => act(() => tasksApi.update(task.id, { status: 'active' }))}>
            Reopen
          </button>
        )}
        {report?.canRemoveWorktree && !confirming && (
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(true)}>
            Remove the worktree…
          </button>
        )}
      </div>
      {task.branchRemovedAt && (
        <p className="notice" role="status" data-testid="worktree-removed">
          ACC removed this task&rsquo;s worktree and branch on {new Date(task.branchRemovedAt).toLocaleString()}, because the agent had changed nothing. Your next message creates them again.
        </p>
      )}
      {unpushed && (
        <div className="notice" role="status">
          <p>
            The branch {unpushed.branch} has {plural(unpushed.count, 'commit')} that no remote holds.
            {unpushed.hasRemotes ? '' : ' The repo has no remote.'}
          </p>
          <ul className="commit-list">
            {unpushed.commits.map((c) => (
              <li key={c.sha}>
                <code className="code-inline">{c.sha.slice(0, 8)}</code> {c.subject}
              </li>
            ))}
          </ul>
        </div>
      )}
      {confirming && (
        <div className="decision">
          <p>
            ACC will remove the folder <code className="code-inline">{task.worktreeRelPath}</code>. It keeps the branch and pushes nothing.
            {unpushed && ' The unpushed commits stay on the branch.'}
          </p>
          <div className="actions">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => act(() => tasksApi.removeWorktree(task.id))}>
              Remove the folder {task.worktreeRelPath}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

type FilesTab = 'changes' | 'tree' | 'worktrees';
const TABS: { id: FilesTab; label: string }[] = [
  { id: 'changes', label: 'Changed files' },
  { id: 'tree', label: 'File tree' },
  { id: 'worktrees', label: 'Worktrees' },
];

function FilesSection({ task, refreshKey, onRefresh }: { task: Task; refreshKey: number; onRefresh: () => void }) {
  const [tab, setTab] = useState<FilesTab>('changes');
  const tabRefs = useRef(new Map<FilesTab, HTMLButtonElement>());
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = TABS.findIndex((t) => t.id === tab);
    const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]!.id;
    setTab(next);
    tabRefs.current.get(next)?.focus();
  };
  return (
    <section className="panel files" aria-labelledby="files-title">
      <div className="panel-head">
        <h2 id="files-title">Branch files</h2>
        <div role="tablist" aria-label="Branch files" className="tabs" onKeyDown={onKey}>
          {TABS.map((t) => (
            <button
              key={t.id}
              ref={(el) => {
                if (el) tabRefs.current.set(t.id, el);
              }}
              type="button"
              role="tab"
              id={`tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`tabpanel-${t.id}`}
              tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="panel-tools">
          <button type="button" className="btn btn-sm btn-quiet" onClick={onRefresh}>
            <RefreshIcon /> Refresh
          </button>
        </div>
      </div>
      <div role="tabpanel" id={`tabpanel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'changes' && <Changes taskId={task.id} refreshKey={refreshKey} />}
        {tab === 'tree' && <FileBrowser taskId={task.id} refreshKey={refreshKey} />}
        {tab === 'worktrees' && <Worktrees projectId={task.projectId} taskId={task.id} />}
      </div>
    </section>
  );
}

/** `?conversation=<id>&message=<id>` selects a conversation and marks a message, as a Review link asks (spec section 6.19, item 22). */
function SessionArea({ task, conversationId, messageId }: { task: Task; conversationId: number | null; messageId: number | null }) {
  const s = useTaskSessions(task.projectId, task.id, conversationId);
  const [firstMessage] = useState(() => peekFirstMessage(task.id));
  return (
    <div className="task-grid">
      <ChatPanel s={s} firstMessage={firstMessage} onFirstSent={() => clearFirstMessage(task.id)} focusMessageId={messageId} />
      <div className="task-side">
        <PromptsPanel s={s} />
        <UsagePanel s={s} />
      </div>
    </div>
  );
}

export function TaskPage({ id }: { id: number }) {
  const [task, setTask] = useState<Task | null>(null);
  const [folder, setFolder] = useState<WorkingFolder | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const query = new URLSearchParams(useSearch());
  const positive = (v: string | null) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const conversationId = positive(query.get('conversation'));
  const messageId = positive(query.get('message'));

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

  useEffect(() => {
    if (task) tasksApi.project(task.projectId).then(setProject, () => {});
  }, [task?.projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !task) {
    return (
      <div className="page">
        <p role="alert" className="error">
          {error}
        </p>
        <Link to="/">Back to Home</Link>
      </div>
    );
  }
  if (!task || !folder) return <div className="page"><p className="muted">Loading the task…</p></div>;

  const hasGit = task.mode !== 'project_folder';
  return (
    <div className="page page-task">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link to="/projects">Projects</Link>
          </li>
          <li>
            <Link to={`/projects/${task.projectId}`}>{project?.name ?? 'Project'}</Link>
          </li>
          <li aria-current="page">{task.name}</li>
        </ol>
      </nav>
      <header className="page-head page-head--task">
        <div className="page-title">
          <h1>{task.name}</h1>
          <span className={`tag tag--task-${task.status}`}>{task.status === 'waiting' ? 'waiting on Dave' : task.status}</span>
        </div>
        <dl className="facts facts--inline">
          {task.branch && (
            <div className="facts-row">
              <dt>Branch</dt>
              <dd>
                <code className="code-inline">{task.branch}</code>
                {task.baseBranch && (
                  <>
                    {' '}
                    from <code className="code-inline">{task.baseBranch}</code>
                  </>
                )}
              </dd>
            </div>
          )}
          <div className="facts-row">
            <dt>Works in</dt>
            <dd>
              {folder.relPath ? <code className="code-inline">{folder.relPath}</code> : 'the project folder'}
              {task.mode === 'main_checkout' && ' (main checkout)'}
              {folder.worktreeRemoved && ' (worktree removed)'}
            </dd>
          </div>
          <ModelPinFact task={task} onSaved={load} />
          {task.issueUrl && (
            <div className="facts-row">
              <dt>Issue</dt>
              <dd>
                <a href={task.issueUrl} target="_blank" rel="noreferrer">
                  #{task.issueNumber}
                </a>
              </dd>
            </div>
          )}
          {task.asanaUrl && (
            <div className="facts-row">
              <dt>Asana</dt>
              <dd>
                <a href={task.asanaUrl} target="_blank" rel="noreferrer">
                  Asana task
                </a>
              </dd>
            </div>
          )}
        </dl>
        {task.doneCriteria && (
          <p className="done-criteria">
            <span className="prompt-label">Done looks like</span> {task.doneCriteria}
          </p>
        )}
        {task.description && <p className="page-desc">{task.description}</p>}
        <DonePanel
          task={task}
          onChange={() => {
            load();
            setRefreshKey((k) => k + 1);
          }}
        />
      </header>

      <SessionArea key={`${task.id}-${conversationId ?? 'latest'}`} task={task} conversationId={conversationId} messageId={messageId} />

      {hasGit ? (
        <FilesSection task={task} refreshKey={refreshKey} onRefresh={() => setRefreshKey((k) => k + 1)} />
      ) : (
        <section className="panel">
          <p className="hint">This project has no git repo, so ACC shows no branch changes or files.</p>
        </section>
      )}
    </div>
  );
}
