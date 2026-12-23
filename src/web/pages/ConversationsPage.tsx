// The conversations page at /conversations (spec section 6.15). It gathers
// what moves between ACC and VS Code in one place.
//
// 1. "In VS Code now" lists every ACC conversation that Dave handed to VS Code,
//    across all projects. Each opens in place with its link and the "Bring
//    back to ACC" button.
// 2. "Host conversations" lists one project's outside conversations. Dave
//    picks the project, and `?project=<id>` keeps the choice in the address.
import { useCallback, useEffect, useId, useState } from 'react';
import type { Conversation } from '../../shared/sessions';
import type { Project } from '../../shared/types';
import { api, subscribeEvents } from '../api';
import { HostConversations } from '../components/HostConversations';
import { InVscodePanel } from '../components/VscodeHandoff';
import { localTime } from '../lib/format';
import { historyApi } from '../review-api';
import { Link, navigate, useSearch } from '../router';

function chatHref(c: Conversation): string {
  return c.taskId !== null ? `/tasks/${c.taskId}?conversation=${c.id}` : `/projects/${c.projectId}?conversation=${c.id}`;
}

function InVscodeList({ projects }: { projects: Map<number, Project> }) {
  const [list, setList] = useState<Conversation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const id = useId();
  const load = useCallback(() => {
    historyApi.inVscode().then(
      (l) => {
        setList(l);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type === 'conversation.state' || e.type === 'hello') load();
    });
  }, [load]);

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="in-vscode-list">
      <div className="panel-head">
        <h2 id={`${id}-t`}>In VS Code now</h2>
        {list && <span className="panel-sub">{list.length}</span>}
      </div>
      <p className="hint">ACC conversations that you moved to VS Code. Bring one back when you are done there, so ACC stores what happened in VS Code.</p>
      {error && <p className="error">{error}</p>}
      {list && list.length === 0 && <p className="hint">No conversation is in VS Code. Press Continue in VS Code under any chat to move one there.</p>}
      {list && list.length > 0 && (
        <ul className="strips">
          {list.map((c) => {
            const open = openId === c.id;
            return (
              <li key={c.id} className={`strip strip--permission${open ? ' is-open' : ''}`} data-testid="in-vscode-entry">
                <span className="strip-kind">VS Code</span>
                <button type="button" className="strip-main" aria-expanded={open} aria-controls={`vscode-${c.id}`} onClick={() => setOpenId(open ? null : c.id)}>
                  <span className="strip-title">{c.title ?? c.firstPrompt ?? `Conversation ${c.id}`}</span>
                  <span className="strip-meta">
                    <span>{projects.get(c.projectId)?.name ?? `Project ${c.projectId}`}</span>
                    {c.runtimeContainer && <code className="code-inline">{c.runtimeContainer}</code>}
                  </span>
                </button>
                <span className="strip-time">{localTime(c.lastActivityAt ?? c.updatedAt)}</span>
                {open && (
                  <div className="strip-body" id={`vscode-${c.id}`}>
                    <InVscodePanel conversation={c} onBack={() => navigate(chatHref(c))} />
                    <div className="actions">
                      <Link className="btn btn-quiet" to={chatHref(c)}>
                        Open the chat
                      </Link>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ConversationsPage() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const search = useSearch();
  const chosen = Number(new URLSearchParams(search).get('project')) || null;
  const id = useId();

  useEffect(() => {
    api.projects().then(
      (p) => setProjects([...p].sort((a, b) => a.relPath.localeCompare(b.relPath))),
      (e: Error) => setError(e.message),
    );
  }, []);

  const byId = new Map((projects ?? []).map((p) => [p.id, p]));
  const project = chosen !== null ? (byId.get(chosen) ?? null) : null;

  return (
    <div className="page page-conversations">
      <header className="page-head">
        <div className="page-title">
          <h1>Conversations</h1>
        </div>
        <p className="page-desc">Move conversations between ACC and VS Code, and continue conversations that started outside ACC.</p>
      </header>
      <div className="conversations-grid">
        <InVscodeList projects={byId} />
        <div className="conversations-host">
          <div className="panel">
            <div className="field">
              <label htmlFor={`${id}-project`}>Project</label>
              <select
                id={`${id}-project`}
                value={chosen ?? ''}
                onChange={(e) => navigate(e.target.value ? `/conversations?project=${e.target.value}` : '/conversations', { replace: true })}
              >
                <option value="">Pick a project to list its host conversations</option>
                {(projects ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.relPath}
                  </option>
                ))}
              </select>
            </div>
            {error && <p className="error">{error}</p>}
          </div>
          {project ? (
            <HostConversations key={project.id} projectId={project.id} projectName={project.name} />
          ) : (
            <p className="hint">Each project page also lists its own host conversations.</p>
          )}
        </div>
      </div>
    </div>
  );
}
