// The usage records (milestone M16, spec section 6.20, items 1, 12, and 13).
// The page lives at /review/usage, under the Review page.
//
// 1. Helper calls grouped by agent type and model, with their medians, their
//    outcomes, and how many can be trial cases.
// 2. Finished tasks with their tokens, cost, time, and Dave's interactions.
// 3. Recent helper calls with what happened next: the lead used the result,
//    ran the helper again, or drew a correction from Dave.
import { useCallback, useEffect, useId, useState } from 'react';
import type { HelperGroup, HelperOutcome, HelperRecord, TaskRecord } from '../../shared/trials';
import type { Project } from '../../shared/types';
import { api, subscribeEvents } from '../api';
import { formatCost, formatDuration, formatTokens, localTime, plural } from '../lib/format';
import { helperTokens, modelLabel, OUTCOME_TONE, outcomeLabel, usedShare } from '../lib/trials-logic';
import { Link } from '../router';
import { usageApi } from '../trials-api';

type OutcomeFilter = 'all' | HelperOutcome | 'none';

const OUTCOME_FILTERS: { value: OutcomeFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'used', label: 'Used' },
  { value: 'rerun', label: 'Run again' },
  { value: 'corrected', label: 'Corrected' },
  { value: 'none', label: 'Not decided' },
];

const RELOAD_ON = new Set(['hello', 'usage.task', 'usage.outcomes', 'usage.helper']);

function GroupsPanel({ groups }: { groups: HelperGroup[] | null }) {
  const id = useId();
  const sorted = [...(groups ?? [])].sort((a, b) => b.count - a.count || a.agentType.localeCompare(b.agentType));
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="usage-groups">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Helper calls by agent type and model</h2>
        <span className="panel-sub">{plural(sorted.length, 'group')}</span>
      </div>
      <p className="hint">ACC estimates each helper call&rsquo;s cost from list prices, because the SDK reports tokens but no cost for a helper.</p>
      {groups === null ? (
        <p className="muted">Loading the helper calls…</p>
      ) : sorted.length === 0 ? (
        <p className="hint">ACC has recorded no helper call yet.</p>
      ) : (
        <div className="table-scroll" role="region" aria-label="Helper calls by agent type and model" tabIndex={0}>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Agent type</th>
                <th scope="col">Model</th>
                <th scope="col" className="num">
                  Calls
                </th>
                <th scope="col" className="num">
                  Median cost
                </th>
                <th scope="col" className="num">
                  Median time
                </th>
                <th scope="col" className="num">
                  Median tokens
                </th>
                <th scope="col">What happened next</th>
                <th scope="col" className="num">
                  Can be cases
                </th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((g) => (
                <tr key={`${g.agentType}|${g.model ?? ''}`} data-testid="usage-group">
                  <th scope="row" className="cell-name">
                    {g.agentType}
                  </th>
                  <td>
                    {modelLabel(g.model)}
                    {g.model && <span className="mono hint block">{g.model}</span>}
                  </td>
                  <td className="num">{g.count}</td>
                  <td className="num">{g.medianCostUsd === null ? 'unknown' : formatCost(g.medianCostUsd)}</td>
                  <td className="num">{g.medianDurationMs === null ? 'unknown' : formatDuration(g.medianDurationMs)}</td>
                  <td className="num">{g.medianTokens === null ? 'unknown' : formatTokens(g.medianTokens)}</td>
                  <td className="cell-detail">
                    {usedShare(g.outcomes)}. {g.outcomes.rerun} run again, {g.outcomes.corrected} corrected, {g.outcomes.unknown} not decided.
                  </td>
                  <td className="num">{g.reproducible}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function TasksPanel({ records }: { records: TaskRecord[] | null }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="usage-tasks">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Finished tasks</h2>
        <span className="panel-sub">{plural(records?.length ?? 0, 'task')}</span>
      </div>
      <p className="hint">ACC writes one record when you mark a task done. The time runs from the task&rsquo;s start to the time you marked it done.</p>
      {records === null ? (
        <p className="muted">Loading the finished tasks…</p>
      ) : records.length === 0 ? (
        <p className="hint">No task is finished yet.</p>
      ) : (
        <div className="table-scroll" role="region" aria-label="Finished tasks" tabIndex={0}>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Task</th>
                <th scope="col">Project</th>
                <th scope="col" className="num">
                  Your interactions
                </th>
                <th scope="col" className="num">
                  Helper calls
                </th>
                <th scope="col" className="num">
                  Tokens
                </th>
                <th scope="col" className="num">
                  Cost
                </th>
                <th scope="col" className="num">
                  Time
                </th>
                <th scope="col">Finished</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r) => (
                <tr key={r.id} data-testid="usage-task">
                  <th scope="row" className="cell-name">
                    <Link to={`/tasks/${r.taskId}`}>{r.title ?? `Task ${r.taskId}`}</Link>
                  </th>
                  <td>{r.projectName ?? 'No project'}</td>
                  <td className="num">{r.interactions}</td>
                  <td className="num">{r.helperCalls}</td>
                  <td className="num">{formatTokens(r.totalTokens)}</td>
                  <td className="num">{formatCost(r.costUsd)}</td>
                  <td className="num">{r.durationMs === null ? 'unknown' : formatDuration(r.durationMs)}</td>
                  <td>{localTime(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function HelpersPanel({ records }: { records: HelperRecord[] | null }) {
  const [filter, setFilter] = useState<OutcomeFilter>('all');
  const id = useId();
  const shown = (records ?? []).filter((r) => filter === 'all' || (filter === 'none' ? r.outcome === null : r.outcome === filter));
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="usage-helpers">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Recent helper calls</h2>
        <span className="panel-sub">{plural(shown.length, 'call')}</span>
        <div className="panel-tools">
          <div className="segmented" role="group" aria-label="Show calls by what happened next">
            {OUTCOME_FILTERS.map((f) => (
              <button key={f.value} type="button" aria-pressed={filter === f.value} onClick={() => setFilter(f.value)}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="hint">
        ACC decides what happened after each call. The lead used the result, ran the helper again, or drew a correction from you. Each outcome carries the
        reason in a full sentence.
      </p>
      {records === null ? (
        <p className="muted">Loading the helper calls…</p>
      ) : shown.length === 0 ? (
        <p className="hint">No helper call matches.</p>
      ) : (
        <div className="table-scroll" role="region" aria-label="Recent helper calls" tabIndex={0}>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Call</th>
                <th scope="col">Agent type and model</th>
                <th scope="col" className="num">
                  Tokens
                </th>
                <th scope="col" className="num">
                  Cost
                </th>
                <th scope="col" className="num">
                  Time
                </th>
                <th scope="col">What happened next</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} data-testid="usage-helper" data-outcome={r.outcome ?? 'none'}>
                  <th scope="row" className="cell-name">
                    {r.description ?? `Helper call ${r.id}`}
                    <span className="hint block">
                      {r.projectName ?? 'No project'}, {localTime(r.createdAt)}
                    </span>
                  </th>
                  <td>
                    {r.agentType ?? 'general-purpose'} on {modelLabel(r.model)}
                  </td>
                  <td className="num">{formatTokens(helperTokens(r))}</td>
                  <td className="num">{r.costUsd === null ? 'unknown' : formatCost(r.costUsd)}</td>
                  <td className="num">{r.durationMs === null ? 'unknown' : formatDuration(r.durationMs)}</td>
                  <td className="cell-detail">
                    <span className={`tag${r.outcome ? ` tag--${OUTCOME_TONE[r.outcome]}` : ''}`}>{outcomeLabel(r.outcome)}</span> {r.outcomeReason ?? ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function UsagePage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [groups, setGroups] = useState<HelperGroup[] | null>(null);
  const [tasks, setTasks] = useState<TaskRecord[] | null>(null);
  const [helpers, setHelpers] = useState<HelperRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const load = useCallback(() => {
    const fail = (e: Error) => setError(e.message);
    usageApi.groups(projectId).then(setGroups, fail);
    usageApi.tasks(projectId).then(setTasks, fail);
    usageApi.helpers({ projectId, limit: 100 }).then(setHelpers, fail);
  }, [projectId]);

  useEffect(() => {
    api.projects().then(setProjects, () => {});
  }, []);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      if (!RELOAD_ON.has(e.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 200);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  return (
    <div className="page page-usage">
      <header className="page-head">
        <p className="page-path">
          <Link to="/review">Review</Link> / Usage records
        </p>
        <div className="page-title">
          <h1>Usage records</h1>
          <label className="inline-select">
            <span className="visually-hidden">Show the records of</span>
            <select value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value ? Number(e.target.value) : null)} aria-label="Show the records of" id={`${id}-p`}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="page-desc">
          ACC records the tokens, cost, and time of every helper call and every finished task. The advisor reads these records to suggest agents, and trials take
          their cases from them.
        </p>
      </header>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <GroupsPanel groups={groups} />
      <TasksPanel records={tasks} />
      <HelpersPanel records={helpers} />
    </div>
  );
}
