// Home (spec section 6.16, item 1): the search bar in the rail, the "needs
// you" bay, and projects grouped with their active tasks.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '../../shared/tasks';
import type { IndexStatus, Project } from '../../shared/types';
import { api, subscribeEvents } from '../api';
import { NeedsYou } from '../components/NeedsYou';
import { localTime, plural } from '../lib/format';
import { projectLabel, VOLUME_GROUP } from '../lib/project-place';
import { Link, useNavigationCount, useSearch } from '../router';
import { tasksApi } from '../tasks-api';
import { PlaceholderWarning } from './PlaceholderWarning';

const STATUS_LABEL: Record<Task['status'], string> = { active: 'active', waiting: 'waiting on Dave', done: 'done' };

/**
 * Groups projects by their top folder. Single top-level projects share the
 * "Workspace" group. Projects that ACC keeps in its own volumes share the
 * "ACC volumes" group at the end.
 */
export function groupProjects(projects: Project[]): [string, Project[]][] {
  const byTop = new Map<string, Project[]>();
  const volumes: Project[] = [];
  for (const p of projects) {
    if (p.storage === 'volume') {
      volumes.push(p);
      continue;
    }
    const top = p.relPath.split('/')[0]!;
    byTop.set(top, [...(byTop.get(top) ?? []), p]);
  }
  const loose: Project[] = [];
  const groups: [string, Project[]][] = [];
  for (const [top, list] of byTop) {
    if (list.length === 1 && !list[0]!.relPath.includes('/')) loose.push(list[0]!);
    else groups.push([top, list.sort((a, b) => a.relPath.localeCompare(b.relPath))]);
  }
  groups.sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  if (loose.length) groups.unshift(['Workspace', loose.sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' }))]);
  if (volumes.length) groups.push([VOLUME_GROUP, volumes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))]);
  return groups;
}

/** Runs promise-returning jobs with a small concurrency limit. */
async function pool<T>(items: T[], limit: number, job: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await job(queue.shift()!);
  });
  await Promise.all(workers);
}

function ProjectRow({ project, tasks, label }: { project: Project; tasks: Task[]; label: string }) {
  return (
    <li className="proj" data-testid="project-row">
      <div className="proj-head">
        <Link className="proj-name" to={`/projects/${project.id}`}>
          {label}
        </Link>
        {project.kind !== 'repo' && <span className="tag">{project.kind}</span>}
        {project.storage === 'volume' && <span className="tag">ACC volume</span>}
        {project.hasDevcontainer && <span className="tag">dev container</span>}
        {project.account !== 'none' && <span className="tag">{project.account}</span>}
        {project.containerChoicePending && <span className="tag tag--warn">container choice</span>}
      </div>
      {project.description ? (
        <p className="proj-desc">{project.description}</p>
      ) : (
        <p className="proj-desc muted">{project.indexError ? 'Not described yet. The indexer could not run.' : 'Not described yet.'}</p>
      )}
      {tasks.length > 0 && (
        <ul className="proj-tasks" aria-label={`Active tasks in ${project.name}`}>
          {tasks.map((t) => (
            <li key={t.id} className={`task-line task-line--${t.status}`}>
              <span className="task-dot" aria-hidden="true" />
              <Link to={`/tasks/${t.id}`}>{t.name}</Link>
              <span className="task-line-status">{STATUS_LABEL[t.status]}</span>
              {t.branch && <code className="code-inline">{t.branch}</code>}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function HomePage() {
  const search = useSearch();
  const query = (new URLSearchParams(search).get('q') ?? '').trim();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [tasks, setTasks] = useState<Map<number, Task[]>>(new Map());
  const [results, setResults] = useState<Project[] | null>(null);
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [onlyActive, setOnlyActive] = useState(false);
  const projectsRef = useRef<Project[]>([]);

  const loadTasks = useCallback((ids: number[]) => {
    void pool(ids, 8, async (id) => {
      const list = await tasksApi.list(id).catch(() => [] as Task[]);
      const open = list.filter((t) => t.status !== 'done');
      setTasks((m) => {
        const next = new Map(m);
        if (open.length) next.set(id, open);
        else next.delete(id);
        return next;
      });
    });
  }, []);

  const load = useCallback(() => {
    api.projects().then(
      (list) => {
        projectsRef.current = list;
        setProjects(list);
        setError(null);
        loadTasks(list.map((p) => p.id));
      },
      (e: Error) => setError(e.message),
    );
    api.indexStatus().then(setStatus, () => {});
  }, [loadTasks]);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const reloadSoon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 400);
    };
    const stop = subscribeEvents((e) => {
      if (e.type === 'index.progress') setProgress(`Checking ${e.data.done} of ${e.data.total} projects`);
      if (e.type === 'index.started') setProgress('Checking descriptions now');
      if (e.type === 'index.finished' || e.type === 'index.failed') setProgress('');
      if (e.type === 'project.updated' || e.type === 'index.finished' || e.type === 'index.failed') reloadSoon();
      if (e.type === 'task.created' || e.type === 'task.updated' || e.type === 'task.done' || e.type === 'task.worktree_removed') {
        loadTasks([e.data.projectId]);
      }
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load, loadTasks]);

  useEffect(() => {
    if (!query) {
      setResults(null);
      return;
    }
    // A response for an older query must not replace the current results.
    let live = true;
    const handle = setTimeout(() => {
      api.search(query).then(
        (r) => {
          if (live) setResults(r.map((x) => x.project));
        },
        (e: Error) => {
          if (live) setError(e.message);
        },
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(handle);
    };
  }, [query, projects]);

  // A link to /#needs-you scrolls to the bay and moves focus to its heading.
  // It also works when Home is already open.
  const navigations = useNavigationCount();
  useEffect(() => {
    if (location.hash !== '#needs-you') return;
    const title = document.getElementById('needs-you-title');
    title?.scrollIntoView({ block: 'start' });
    title?.focus({ preventScroll: true });
  }, [search, navigations]);

  const byId = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p])), [projects]);
  const visible = useMemo(() => {
    const list = projects ?? [];
    return onlyActive ? list.filter((p) => tasks.has(p.id)) : list;
  }, [projects, tasks, onlyActive]);
  const groups = useMemo(() => groupProjects(visible), [visible]);
  const activeCount = [...tasks.values()].reduce((n, l) => n + l.length, 0);

  const indexLine =
    progress ||
    (status?.running ? 'Checking descriptions now' : status?.lastRunAt ? `Descriptions checked ${localTime(status.lastRunAt)}` : 'Descriptions not checked yet');

  return (
    <div className="page page-home">
      <PlaceholderWarning />
      <NeedsYou projects={byId} />

      <section className="panel projects-panel" aria-labelledby="projects-title">
        <div className="panel-head">
          <h2 id="projects-title">{results ? `Projects matching “${query}”` : 'Projects'}</h2>
          <span className="panel-sub" data-testid="project-count">
            {results ? plural(results.length, 'match', 'matches') : projects ? `${plural(projects.length, 'project')}, ${plural(activeCount, 'open task')}` : ''}
          </span>
          <div className="panel-tools">
            {!results && (
              <div className="segmented" role="group" aria-label="Which projects to show">
                <button type="button" aria-pressed={!onlyActive} onClick={() => setOnlyActive(false)}>
                  All
                </button>
                <button type="button" aria-pressed={onlyActive} onClick={() => setOnlyActive(true)}>
                  With open tasks
                </button>
              </div>
            )}
            <span className="hint" aria-live="polite">
              {indexLine}
            </span>
            <Link to="/projects/add" className="btn btn-sm" data-testid="home-add-project">
              Add project
            </Link>
            <Link to="/projects/new" className="btn btn-sm">
              New project
            </Link>
          </div>
        </div>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {status?.lastError && !progress && <p className="notice">The last description check failed: {status.lastError}</p>}

        {projects === null ? (
          <ul className="proj-list" aria-busy="true">
            {[0, 1, 2, 3].map((i) => (
              <li key={i} className="proj proj--skeleton" />
            ))}
          </ul>
        ) : results ? (
          results.length === 0 ? (
            <div className="empty">
              <p>No project matches “{query}”.</p>
              <p className="hint">Search looks at names, descriptions, and keywords. Try a shorter or related word.</p>
            </div>
          ) : (
            <ul className="proj-list" data-testid="search-results">
              {results.map((p) => (
                <ProjectRow key={p.id} project={p} tasks={tasks.get(p.id) ?? []} label={projectLabel(p)} />
              ))}
            </ul>
          )
        ) : groups.length === 0 ? (
          <div className="empty">
            {onlyActive ? (
              <p>No project has an open task. Start one from a project's page.</p>
            ) : (
              <>
                <p>You haven't added a project yet.</p>
                <p className="hint">
                  ACC works only with the projects that you add. Use Add project to point ACC at a folder or a git origin. Use New project to start a
                  new one.
                </p>
                <div className="actions">
                  <Link to="/projects/add" className="btn btn-primary">
                    Add project
                  </Link>
                  <Link to="/projects/new" className="btn">
                    New project
                  </Link>
                </div>
              </>
            )}
          </div>
        ) : (
          groups.map(([group, list]) => (
            <div key={group} className="proj-group">
              <h3 className="proj-group-title">
                {group} <span className="panel-sub">{list.length}</span>
              </h3>
              <ul className="proj-list">
                {list.map((p) => (
                  <ProjectRow
                    key={p.id}
                    project={p}
                    tasks={tasks.get(p.id) ?? []}
                    label={
                      group === VOLUME_GROUP ? projectLabel(p) : group === 'Workspace' || p.relPath === group ? p.relPath : p.relPath.slice(group.length + 1)
                    }
                  />
                ))}
              </ul>
            </div>
          ))
        )}
      </section>
    </div>
  );
}
