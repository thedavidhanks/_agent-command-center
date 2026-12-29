// Starts new work from Home (spec section 6.16, item 1). Dave picks a project,
// then a new task, an open task, or no task. A new task uses the same form and
// preview as the project page, so the agent still gets its own branch.
import { useEffect, useId, useState } from 'react';
import type { Task } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import { selectionHref } from '../lib/home-logic';
import { projectLabel } from '../lib/project-place';
import { Link, navigate } from '../router';
import { tasksApi } from '../tasks-api';
import { StartTaskForm } from './StartTaskForm';

type Work = 'new' | 'open' | 'none';

export function NewConversation({ projects, projectId, tools }: { projects: Project[]; projectId: number | null; tools: React.ReactNode }) {
  const id = useId();
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [work, setWork] = useState<Work>('new');
  const [taskId, setTaskId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((p) => p.id === projectId) ?? null;

  useEffect(() => {
    setTasks(null);
    setTaskId(null);
    setWork('new');
    setError(null);
    if (projectId === null) return;
    let live = true;
    tasksApi.list(projectId).then(
      (list) => live && setTasks(list.filter((t) => t.status !== 'done')),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  const open = (task: number | null) =>
    navigate(selectionHref({ type: 'new', projectId, taskId: task, picked: true }));
  const chosenTask = taskId ?? tasks?.[0]?.id ?? null;

  return (
    <div className="new-conversation" data-testid="new-conversation">
      <section className="panel" aria-labelledby="chat-title">
        <div className="panel-head">
          <h2 id="chat-title" tabIndex={-1}>
            New conversation
          </h2>
          <div className="panel-tools">{tools}</div>
        </div>
        {projects.length === 0 ? (
          <p>
            ACC has no project yet. <Link to="/projects/add">Add a project</Link> first.
          </p>
        ) : (
          <div className="field">
            <label htmlFor={`${id}-project`}>Project</label>
            <select
              id={`${id}-project`}
              value={projectId ?? ''}
              onChange={(e) => navigate(selectionHref({ type: 'new', projectId: Number(e.target.value) || null, taskId: null, picked: false }), { replace: true })}
            >
              <option value="">Pick a project</option>
              {[...projects]
                .sort((a, b) => projectLabel(a).localeCompare(projectLabel(b), undefined, { sensitivity: 'base' }))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {projectLabel(p)}
                  </option>
                ))}
            </select>
          </div>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {project && (
          <fieldset className="field">
            <legend>What the conversation belongs to</legend>
            <div className="choice-row">
              <label className="choice">
                <input type="radio" name={`${id}-work`} checked={work === 'new'} onChange={() => setWork('new')} />
                <span>A new task</span>
              </label>
              <label className="choice">
                <input type="radio" name={`${id}-work`} checked={work === 'open'} disabled={!tasks?.length} onChange={() => setWork('open')} />
                <span>An open task{tasks?.length === 0 ? ' (this project has none)' : ''}</span>
              </label>
              <label className="choice">
                <input type="radio" name={`${id}-work`} checked={work === 'none'} onChange={() => setWork('none')} />
                <span>No task</span>
              </label>
            </div>
          </fieldset>
        )}
        {project && work === 'open' && tasks && (
          <div className="field">
            <label htmlFor={`${id}-task`}>Open task</label>
            <select id={`${id}-task`} value={chosenTask ?? ''} onChange={(e) => setTaskId(Number(e.target.value))}>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {project && work === 'none' && (
          <p className="hint">
            {project.hasGit ? 'The agent works in the main checkout, on the branch that is checked out there.' : 'The agent works in the project folder.'}
          </p>
        )}
        {project && work !== 'new' && (
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={work === 'open' && chosenTask === null} onClick={() => open(work === 'open' ? chosenTask : null)}>
              Write the first message
            </button>
          </div>
        )}
      </section>
      {project && work === 'new' && <StartTaskForm key={project.id} project={project} onStarted={(t) => open(t.id)} />}
    </div>
  );
}
