// The home page: a search bar, the "needs you" list, and the project list
// (spec sections 6.9 and 6.16).
// A later milestone redesigns every page with the impeccable skill, so this
// page stays plain.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { IndexStatus, Project } from '../shared/types';
import { AlertCountBadge, NeedsYou, SigninPanel, useAlerts } from './alerts';
import { api, subscribeEvents } from './api';
import { Link } from './router';

function groupByTopFolder(projects: Project[]): [string, Project[]][] {
  const groups = new Map<string, Project[]>();
  for (const p of projects) {
    const top = p.relPath.split('/')[0]!;
    const list = groups.get(top) ?? [];
    list.push(p);
    groups.set(top, list);
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
}

function ProjectItem({ project }: { project: Project }) {
  return (
    <li className="project">
      <div className="project-head">
        <Link className="project-path" to={`/projects/${project.id}`}>{project.relPath}</Link>
        <span className={`badge kind-${project.kind}`}>{project.kind}</span>
        {project.hasDevcontainer && <span className="badge">dev container</span>}
        {project.account !== 'none' && <span className="badge">{project.account}</span>}
        {project.descriptionLocked && <span className="badge">edited</span>}
      </div>
      {project.description ? (
        <p className="project-desc">{project.description}</p>
      ) : (
        <p className="project-desc muted">{project.indexError ? `Not indexed: ${project.indexError}` : 'Not indexed yet.'}</p>
      )}
      {project.keywords.length > 0 && <p className="keywords">{project.keywords.join(', ')}</p>}
    </li>
  );
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Project[] | null>(null);
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [progress, setProgress] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const alerts = useAlerts(subscribeEvents);

  const load = useCallback(() => {
    api.projects().then(setProjects, (e: Error) => setError(e.message));
    api.indexStatus().then(setStatus, () => {});
  }, []);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const reloadSoon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 500);
    };
    const stop = subscribeEvents((e) => {
      if (e.type === 'index.progress') setProgress(`Indexing ${e.data.done} of ${e.data.total}`);
      if (e.type === 'index.started') setProgress('Indexing started');
      if (e.type === 'index.finished' || e.type === 'index.failed') setProgress('');
      if (e.type === 'project.updated' || e.type === 'index.finished' || e.type === 'index.failed') reloadSoon();
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults(null);
      return;
    }
    const handle = setTimeout(() => {
      api.search(q).then((r) => setResults(r.map((x) => x.project)), (e: Error) => setError(e.message));
    }, 150);
    return () => clearTimeout(handle);
  }, [query, projects]);

  const groups = useMemo(() => groupByTopFolder(projects), [projects]);

  return (
    <main>
      <header>
        <h1>Agent Command Center</h1>
        <AlertCountBadge counts={alerts.list.counts} />
        <button type="button" onClick={() => api.reindex().then(load, (e: Error) => setError(e.message))}>
          Re-index
        </button>
        <span className="muted">
          {progress || (status?.lastRunAt ? `Last indexed ${new Date(status.lastRunAt).toLocaleTimeString()}` : '')}
        </span>
      </header>

      <label className="search">
        <span className="visually-hidden">Search projects</span>
        <input
          type="search"
          placeholder="Search projects by name or related words"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      </label>

      {error && <p role="alert" className="error">{error}</p>}
      {alerts.error && <p role="alert" className="error">{alerts.error}</p>}

      <NeedsYou list={alerts.list} reload={alerts.reload} />

      {results ? (
        <section>
          <h2>{results.length} matching projects</h2>
          <ul className="projects">{results.map((p) => <ProjectItem key={p.id} project={p} />)}</ul>
        </section>
      ) : (
        <section>
          <h2>{projects.length} projects</h2>
          {groups.map(([top, list]) => (
            <div key={top} className="group">
              <h3>{top}</h3>
              <ul className="projects">{list.map((p) => <ProjectItem key={p.id} project={p} />)}</ul>
            </div>
          ))}
        </section>
      )}

      <SigninPanel />
    </main>
  );
}
