// Starts new work from Home in one step (spec section 6.16, item 1.6). Dave
// picks a project, types a prompt, and presses Start. By default the agent gets
// its own task, branch, and worktree. "More options" holds the other ways.
import { useEffect, useId, useRef, useState } from 'react';
import type { Task, TaskPreview } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import { selectionHref } from '../lib/home-logic';
import { isModeKey } from '../lib/permission-mode';
import { projectLabel } from '../lib/project-place';
import { accCommand } from '../lib/slash-logic';
import { startPlanText, taskNameFrom } from '../lib/start-logic';
import { Link, navigate } from '../router';
import { sessionsApi } from '../sessions/api';
import { useDraftText } from '../sessions/useDraftText';
import { useTaskSessions } from '../sessions/useTaskSessions';
import { ApiError, tasksApi } from '../tasks-api';
import { SessionPickers } from './SessionPanels';
import { StartTaskForm } from './StartTaskForm';

/** Tasks that ACC created before Start failed, by project. They outlive the panel, so the next Start uses them. */
const unstarted = new Map<number, Task>();

const LAST_PROJECT = 'acc.lastStartProject';

function lastProject(): number | null {
  try {
    return Number(localStorage.getItem(LAST_PROJECT)) || null;
  } catch {
    return null;
  }
}

function rememberProject(id: number): void {
  try {
    localStorage.setItem(LAST_PROJECT, String(id));
  } catch {
    // Storage may be turned off. The list then starts without a choice.
  }
}

export function NewConversation({
  projects,
  projectId,
  tools,
  onStarted,
}: {
  projects: Project[];
  projectId: number | null;
  tools: React.ReactNode;
  onStarted: (conversationId: number) => void;
}) {
  const id = useId();
  const [prompt, setPrompt] = useDraftText('home-new');
  const [fullForm, setFullForm] = useState(false);
  const [remembered] = useState(lastProject);
  const [busy, setBusy] = useState(false);
  const project = projects.find((p) => p.id === (projectId ?? remembered)) ?? null;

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
              value={project?.id ?? ''}
              disabled={busy}
              onChange={(e) => navigate(selectionHref({ type: 'new', projectId: Number(e.target.value) || null, taskId: null, picked: false }), { replace: true })}
            >
              {!project && <option value="">Pick a project</option>}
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
        {projects.length > 0 && !project && <PromptBox value={prompt} onChange={setPrompt} />}
        {project && fullForm && (
          <div className="actions">
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setFullForm(false)}>
              Back to the short form
            </button>
          </div>
        )}
        {project && !fullForm && (
          <StartPanel
            key={project.id}
            project={project}
            prompt={prompt}
            setPrompt={setPrompt}
            busy={busy}
            setBusy={setBusy}
            onFullForm={() => setFullForm(true)}
            onStarted={onStarted}
          />
        )}
      </section>
      {project && fullForm && (
        <StartTaskForm
          key={project.id}
          project={project}
          initialDescription={prompt}
          onStarted={(t) => {
            rememberProject(project.id);
            setPrompt('');
            navigate(selectionHref({ type: 'new', projectId: project.id, taskId: t.id, picked: true }));
          }}
        />
      )}
    </div>
  );
}

function PromptBox({ value, onChange, onKeyDown, readOnly = false }: { value: string; readOnly?: boolean; onChange: (text: string) => void; onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>Prompt</label>
      <textarea
        id={id}
        rows={5}
        value={value}
        readOnly={readOnly}
        placeholder="Describe what the agent should do. Enter starts, Shift+Enter adds a line."
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

type Place = 'worktree' | 'main';

function StartPanel({
  project,
  prompt,
  setPrompt,
  busy,
  setBusy,
  onFullForm,
  onStarted,
}: {
  project: Project;
  prompt: string;
  setPrompt: (text: string | ((cur: string) => string)) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onFullForm: () => void;
  onStarted: (conversationId: number) => void;
}) {
  const id = useId();
  const [place, setPlace] = useState<Place>('worktree');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskId, setTaskId] = useState<number | null>(null);
  const [checkout, setCheckout] = useState<string | null>(null);
  /** The plan for one task name. A plan for another name does not count. */
  const [plan, setPlan] = useState<{ name: string; preview: TaskPreview } | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const shown = useRef(true);
  const [error, setError] = useState<string | null>(null);
  const modelRef = useRef<HTMLButtonElement>(null);

  const name = taskNameFrom(prompt);
  const openTask = tasks.find((t) => t.id === taskId) ?? null;
  const left = unstarted.get(project.id);
  const task = openTask ?? (place === 'worktree' && left?.name === name ? left : null);
  const newTask = !task && project.hasGit && place === 'worktree';
  // The pickers for the mode and the model of the conversation that Start creates.
  const s = useTaskSessions(project.id, task?.id ?? null, null, true);

  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    tasksApi.list(project.id).then(
      (list) => live && setTasks(list.filter((t) => t.status !== 'done')),
      (e: Error) => live && setError(e.message),
    );
    if (project.hasGit) tasksApi.branches(project.id).then((b) => live && setCheckout(b.current?.branch ?? null), () => {});
    return () => {
      live = false;
    };
  }, [project.id, project.hasGit]);

  useEffect(() => {
    if (!newTask || !name) return;
    let live = true;
    setPlanError(null);
    const timer = setTimeout(() => {
      tasksApi.preview(project.id, { name }).then(
        (preview) => live && setPlan({ name, preview }),
        (e: Error) => live && setPlanError(e.message),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [newTask, name, project.id]);

  const preview = plan && plan.name === name ? plan.preview : null;
  const problems = newTask && name ? (preview?.problems ?? []) : [];
  const ready = !busy && prompt.trim() !== '' && (!newTask || (preview !== null && problems.length === 0));

  const start = async () => {
    // ACC runs /model and /clear itself, as in the chat.
    const own = accCommand(prompt);
    if (own) {
      setPrompt('');
      if (own.run === 'model') own.model ? s.model.choose(own.model) : modelRef.current?.click();
      return;
    }
    if (!ready) return;
    setBusy(true);
    setError(null);
    let made: Task | null = null;
    try {
      if (newTask) {
        made = await tasksApi.create(project.id, { name }, preview!.planKey);
        unstarted.set(project.id, made);
      }
      const target = made ?? task;
      const r = await sessionsApi.create(project.id, {
        ...(target ? { taskId: target.id } : {}),
        ...(s.model.draft ? { model: s.model.draft } : {}),
        permissionMode: s.mode.mode,
        message: prompt.trim(),
      });
      if (target && target.id === unstarted.get(project.id)?.id) unstarted.delete(project.id);
      rememberProject(project.id);
      setPrompt((cur) => (cur === prompt ? '' : cur));
      setBusy(false);
      // Dave may have opened something else meanwhile, and he stays there.
      if (shown.current) onStarted(r.conversation.id);
    } catch (e) {
      const fresh = e instanceof ApiError ? e.body?.details?.preview : undefined;
      if (fresh) setPlan({ name, preview: fresh });
      setError((e as Error).message);
      setBusy(false);
    }
  };

  let planText: string;
  if (openTask) planText = `The conversation joins the task “${openTask.name}”${openTask.branch ? ` on the branch ${openTask.branch}` : ''}.`;
  else if (!project.hasGit) planText = 'This project has no git repo, so the agent works in the project folder.';
  else if (place === 'main') planText = `The agent works in the main checkout${checkout ? `, on the branch ${checkout}` : ''}. It can still edit the files there. Start creates no task, branch, or worktree.`;
  else if (task) planText = `ACC already created the task “${task.name}” on the branch ${task.branch}. Start sends the prompt there and creates no second task.`;
  else if (!name) planText = 'Type a prompt to see the branch and the folder that Start will create.';
  else planText = preview ? startPlanText(preview) : 'ACC is checking what Start will create…';

  return (
    <form
      className="start-now"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <PromptBox
        value={prompt}
        readOnly={busy}
        onChange={setPrompt}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void start();
          } else if (isModeKey(e)) {
            e.preventDefault();
            if (!e.repeat) s.mode.cycle();
          } else if (e.key === 'Escape') e.currentTarget.blur();
        }}
      />
      <SessionPickers s={s} modelRef={modelRef} />
      {project.hasGit && !openTask && (
        <fieldset className="field">
          <legend>Where the agent works</legend>
          <div className="choice-row">
            <label className="choice">
              <input type="radio" name={`${id}-place`} checked={place === 'worktree'} onChange={() => setPlace('worktree')} />
              <span>A new worktree on its own branch</span>
            </label>
            <label className="choice">
              <input type="radio" name={`${id}-place`} checked={place === 'main'} onChange={() => setPlace('main')} />
              <span>Work in the main checkout</span>
            </label>
          </div>
        </fieldset>
      )}
      <p className="hint" aria-live="polite" data-testid="start-plan">
        {planText}
      </p>
      {problems.length > 0 && (
        <ul className="error-list">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {(error ?? (newTask ? planError : null)) && (
        <p role="alert" className="error">
          {error ?? planError}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={!ready} data-testid="start-now">
          {busy ? 'Starting…' : 'Start'}
        </button>
      </div>
      <details className="more">
        <summary>More options</summary>
        {tasks.length > 0 && (
          <div className="field">
            <label htmlFor={`${id}-task`}>Continue in an open task</label>
            <select id={`${id}-task`} value={taskId ?? ''} onChange={(e) => setTaskId(Number(e.target.value) || null)}>
              <option value="">No, start something new</option>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={onFullForm}>
            Open the full form
          </button>
          <span className="hint">It sets a branch, a base, done criteria, an Asana task, or a GitHub issue.</span>
        </div>
      </details>
    </form>
  );
}
