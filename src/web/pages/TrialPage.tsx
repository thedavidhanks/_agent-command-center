// Agent trials (milestone M16, spec section 6.20, items 18 and 20 to 30).
//
// 1. /review/trials/new starts a draft from a suggestion (?suggestion=<id>)
//    or from an agent definition that Dave writes. Dave picks up to five past
//    helper calls as cases and may edit each prompt. Calls that can't be cases
//    show the server's reason.
// 2. /review/trials/<id> shows one trial.
//    a. A draft lets Dave change the models, "today's way", and the cases.
//    b. "Show the cost estimate" asks the server for the estimate. Confirm
//       sends the estimate's plan key. A stale key gets 409 with the new
//       estimate, and nothing runs.
//    c. A running trial shows live progress from the trial.updated and
//       trial.run events, and a Stop button.
//    d. A finished trial shows the results table, the recommendation with
//       its reason, each run's grade and reason, and the denied calls.
//    e. A trial that passed offers Apply (item 19).
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { AgentSuggestion, CaseCandidate, Trial, TrialEstimate, TrialRun, TrialSettingsValue } from '../../shared/trials';
import { subscribeEvents } from '../api';
import { AdoptPanel } from '../components/AdoptPanel';
import { formatCost, formatDuration, formatTokens, localTime, plural, waited } from '../lib/format';
import {
  adoptionWhere,
  budgetSentence,
  canConfirm,
  caseProblems,
  casesFromTrial,
  casesPayload,
  checkDefinition,
  confirmLabel,
  defaultCases,
  EMPTY_DEFINITION,
  GRADE_TONE,
  modelLabel,
  modelProblems,
  outcomeLabel,
  pct,
  progressSentence,
  RUN_STATUS,
  shortSha,
  toggleCase,
  toggleModel,
  TRIAL_STATUS,
  trialProgress,
  variantLabel,
  verdict,
  type CaseDraft,
  type DefinitionDraft,
} from '../lib/trials-logic';
import { HttpError } from '../phase3-api';
import { Link, navigate, useSearch } from '../router';
import { trialsApi } from '../trials-api';
import { DefinitionView } from './ReviewAgents';

type Msg = { text: string; error: boolean } | null;

const CANDIDATES_SHOWN = 12;

function Message({ msg, testId }: { msg: Msg; testId?: string }) {
  if (!msg) return null;
  return (
    <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid={testId}>
      {msg.text}
    </p>
  );
}

// ---- Cases (items 22 and 23b) ------------------------------------------------------------

function candidateTitle(c: CaseCandidate): string {
  const t = c.description?.trim() || c.prompt.split('\n')[0]?.trim() || `Helper call ${c.usageRecordId}`;
  return t.length > 110 ? `${t.slice(0, 107)}...` : t;
}

function CaseEditor({ cases, setCases, candidates, max, loading }: { cases: CaseDraft[]; setCases: (c: CaseDraft[]) => void; candidates: CaseCandidate[]; max: number; loading: boolean }) {
  const [filter, setFilter] = useState('all');
  const [showAll, setShowAll] = useState(false);
  const [note, setNote] = useState<{ id: number; text: string } | null>(null);
  const id = useId();
  const types = useMemo(() => [...new Set(candidates.map((c) => c.agentType ?? 'general-purpose'))].sort(), [candidates]);
  const shown = candidates.filter((c) => filter === 'all' || (c.agentType ?? 'general-purpose') === filter);
  const visible = showAll ? shown : shown.slice(0, CANDIDATES_SHOWN);
  const usable = candidates.filter((c) => c.excluded === null).length;
  const problems = caseProblems(cases, max);

  const set = (i: number, patch: Partial<CaseDraft>) => setCases(cases.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <div className="case-editor" data-testid="case-editor">
      <fieldset className="field">
        <legend>
          Cases <span className="optional">{cases.length} of at most {max}</span>
        </legend>
        <p className="hint">
          A case is a past helper call with its prompt and the commit that the repo was at when it ran. ACC runs every case on every model. You can edit each
          prompt.
        </p>
        {cases.length === 0 ? (
          <p className="hint">No case is picked yet. Pick past helper calls below.</p>
        ) : (
          <ol className="case-list">
            {cases.map((c, i) => {
              const edited = c.prompt !== c.original;
              return (
                <li key={c.usageRecordId} className="case-item" data-testid="case">
                  <div className="case-head">
                    <span className="setting-name">Case {i + 1}</span>
                    <span className="hint">
                      {c.projectName ?? 'Unknown project'} at <span className="mono">{shortSha(c.commitSha)}</span>. It ran as {c.agentType ?? 'general-purpose'} on{' '}
                      {modelLabel(c.model)}.
                    </span>
                    {edited && <span className="tag tag--accent">edited</span>}
                  </div>
                  <label htmlFor={`${id}-p-${c.usageRecordId}`} className="visually-hidden">
                    Prompt for case {i + 1}
                  </label>
                  <textarea id={`${id}-p-${c.usageRecordId}`} rows={4} maxLength={20000} value={c.prompt} onChange={(e) => set(i, { prompt: e.target.value })} />
                  <div className="actions">
                    {edited && (
                      <button type="button" className="btn btn-sm btn-quiet" onClick={() => set(i, { prompt: c.original })}>
                        Use the original prompt
                      </button>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => setCases(cases.filter((_, j) => j !== i))}>
                      Remove case {i + 1}
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {problems.length > 0 && cases.length > 0 && (
          <ul className="error-list" data-testid="case-problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </fieldset>

      <div className="subsection" data-testid="candidates">
        <div className="subsection-head">
          <h3 id={`${id}-c`}>Past helper calls</h3>
          {types.length > 1 && (
            <label className="inline-select">
              <span className="visually-hidden">Show the calls of</span>
              <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show the calls of">
                <option value="all">Every agent type</option>
                {types.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <p className="hint">
          {loading
            ? 'Loading the past helper calls…'
            : `${plural(candidates.length, 'past call')} match. ${usable} of them can be cases. A call can be a case only in a git project, with a recorded commit, and with no uncommitted changes.`}
        </p>
        <ul className="candidate-list" aria-labelledby={`${id}-c`}>
          {visible.map((c) => {
            const picked = cases.some((x) => x.usageRecordId === c.usageRecordId);
            const noteId = `${id}-n-${c.usageRecordId}`;
            return (
              <li key={c.usageRecordId} className={`candidate${c.excluded ? ' is-excluded' : ''}${picked ? ' is-picked' : ''}`} data-testid="candidate" data-usage-id={c.usageRecordId}>
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={c.excluded !== null}
                    aria-describedby={c.excluded || note?.id === c.usageRecordId ? noteId : undefined}
                    onChange={() => {
                      const r = toggleCase(cases, c, max);
                      setCases(r.list);
                      setNote(r.error ? { id: c.usageRecordId, text: r.error } : null);
                    }}
                  />
                  <span className="candidate-text">
                    <span className="candidate-title">{candidateTitle(c)}</span>
                    <span className="strip-meta">
                      <span>{c.projectName ?? 'Unknown project'}</span>
                      <span>
                        {c.agentType ?? 'general-purpose'} on {modelLabel(c.model)}
                      </span>
                      <span className="mono">{shortSha(c.commitSha)}</span>
                      <span>{waited(c.createdAt)} ago</span>
                      <span className="tag">{outcomeLabel(c.outcome)}</span>
                    </span>
                  </span>
                </label>
                {c.excluded && (
                  <p className="hint candidate-why" id={noteId} data-testid="excluded-reason">
                    It can&rsquo;t be a case. {c.excluded}
                  </p>
                )}
                {!c.excluded && note?.id === c.usageRecordId && (
                  <p className="error candidate-why" id={noteId} role="alert">
                    {note.text}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {shown.length > CANDIDATES_SHOWN && (
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer calls' : `Show all ${shown.length} calls`}
          </button>
        )}
      </div>
    </div>
  );
}

// ---- New trial (item 21) ----------------------------------------------------------------------

function DefinitionForm({ draft, setDraft, showErrors }: { draft: DefinitionDraft; setDraft: (d: DefinitionDraft) => void; showErrors: boolean }) {
  const [touched, setTouched] = useState<Partial<Record<keyof DefinitionDraft, boolean>>>({});
  const id = useId();
  const { errors } = checkDefinition(draft);
  const err = (k: keyof DefinitionDraft) => ((showErrors || touched[k]) && errors[k] ? errors[k] : null);
  const field = (k: keyof DefinitionDraft, label: string, el: 'input' | 'textarea', hint: string, extra: { rows?: number; mono?: boolean } = {}) => {
    const e = err(k);
    const props = {
      id: `${id}-${k}`,
      value: draft[k],
      'aria-invalid': e ? true : undefined,
      'aria-describedby': `${id}-${k}-hint${e ? ` ${id}-${k}-err` : ''}`,
      onChange: (ev: { target: { value: string } }) => setDraft({ ...draft, [k]: ev.target.value }),
      onBlur: () => setTouched({ ...touched, [k]: true }),
      className: extra.mono ? 'mono' : undefined,
    };
    return (
      <div className="field">
        <label htmlFor={`${id}-${k}`}>{label}</label>
        {el === 'input' ? <input {...props} autoComplete="off" spellCheck={false} /> : <textarea {...props} rows={extra.rows ?? 3} />}
        <p className="hint" id={`${id}-${k}-hint`}>
          {hint}
        </p>
        {e && (
          <p className="error" id={`${id}-${k}-err`}>
            {e}
          </p>
        )}
      </div>
    );
  };
  return (
    <div className="definition-form" data-testid="definition-form">
      {field('name', 'Name', 'input', 'Lowercase letters, digits, and hyphens, such as ui-reviewer.', { mono: true })}
      {field('description', 'Description', 'textarea', 'Say when the lead should use this agent. The lead reads it to pick a helper.', { rows: 2 })}
      {field('tools', 'Tools', 'input', 'Optional. Separate tools with commas, such as Read, Grep, Bash(git diff:*). Leave it empty to allow every tool that the session allows.', { mono: true })}
      {field('prompt', 'Prompt', 'textarea', "The agent's system prompt. It says what the agent does and how it reports.", { rows: 8 })}
    </div>
  );
}

export function NewTrialPage() {
  const search = useSearch();
  const suggestionId = Number(new URLSearchParams(search).get('suggestion')) || null;
  const [suggestion, setSuggestion] = useState<AgentSuggestion | null>(null);
  const [definition, setDefinition] = useState<DefinitionDraft>(EMPTY_DEFINITION);
  const [settings, setSettings] = useState<TrialSettingsValue | null>(null);
  const [candidates, setCandidates] = useState<CaseCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [cases, setCases] = useState<CaseDraft[]>([]);
  const [compareToday, setCompareToday] = useState(true);
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();
  const max = settings?.maxCases ?? 5;

  useEffect(() => {
    setLoading(true);
    const fail = (e: Error) => setMsg({ text: e.message, error: true });
    const s = trialsApi.settings().then((x) => {
      setSettings(x);
      return x;
    }, fail);
    const list = suggestionId ? trialsApi.suggestionCases(suggestionId) : trialsApi.candidates();
    if (suggestionId) trialsApi.suggestion(suggestionId).then((r) => setSuggestion(r.suggestion), fail);
    Promise.all([s, list])
      .then(([st, c]) => {
        setCandidates(c);
        setCases(defaultCases(c, st?.maxCases ?? 5));
      }, fail)
      .finally(() => setLoading(false));
  }, [suggestionId]);

  const def = checkDefinition(definition);
  const problems = [...caseProblems(cases, max), ...(suggestionId ? [] : Object.values(def.errors))];

  const create = () => {
    setShowErrors(true);
    if (problems.length) {
      setMsg({ text: 'Fix the fields marked in red before you save the draft.', error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    trialsApi
      .create({ suggestionId, definition: suggestionId ? null : def.value, compareToday, cases: casesPayload(cases) })
      .then((t) => navigate(`/review/trials/${t.id}`), (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  return (
    <div className="page page-trial">
      <header className="page-head">
        <p className="page-path">
          <Link to="/review">Review</Link> / New trial
        </p>
        <div className="page-title">
          <h1>{suggestion ? `Try ${suggestion.name}` : 'Write an agent to try'}</h1>
        </div>
        <p className="page-desc">
          A trial runs one agent definition on several models, one case at a time, in disposable containers that hold no write credentials. ACC saves a draft
          first. Nothing runs until you confirm the cost estimate.
        </p>
      </header>
      <form
        className="trial-grid"
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
        noValidate
      >
        <div className="trial-main">
          <section className="panel" aria-labelledby={`${id}-def`}>
            <div className="panel-head">
              <h2 id={`${id}-def`}>The agent</h2>
              {suggestion && <span className="tag">from a suggestion</span>}
            </div>
            {suggestionId ? (
              suggestion ? (
                <DefinitionView name={suggestion.name} description={suggestion.description} tools={suggestion.tools} model={suggestion.model} prompt={suggestion.prompt} />
              ) : (
                <p className="muted">Loading the suggestion…</p>
              )
            ) : (
              <DefinitionForm draft={definition} setDraft={setDefinition} showErrors={showErrors} />
            )}
          </section>
          <section className="panel" aria-labelledby={`${id}-cases`}>
            <div className="panel-head">
              <h2 id={`${id}-cases`}>Test cases</h2>
            </div>
            <CaseEditor cases={cases} setCases={setCases} candidates={candidates} max={max} loading={loading} />
          </section>
        </div>
        <aside className="trial-side">
          <section className="panel trial-save" aria-labelledby={`${id}-save`}>
            <div className="panel-head">
              <h2 id={`${id}-save`}>Models and comparison</h2>
            </div>
            <p className="hint">The draft tries Haiku, Sonnet, and Opus, with the model IDs from ACC&rsquo;s settings. You can change the models on the draft.</p>
            <label className="choice">
              <input type="checkbox" checked={compareToday} onChange={(e) => setCompareToday(e.target.checked)} />
              <span>
                Also run today&rsquo;s way for comparison
                <span className="hint block">Today&rsquo;s way runs the work as it runs now, on the model of the original calls. It is for comparison only.</span>
              </span>
            </label>
            <Message msg={msg} testId="new-trial-message" />
            <div className="actions">
              <button type="submit" className="btn btn-primary" disabled={busy || loading} data-testid="save-draft">
                {busy ? 'Saving…' : `Save the draft with ${plural(cases.length, 'case')}`}
              </button>
              <Link to="/review" className="btn btn-quiet">
                Cancel
              </Link>
            </div>
            <p className="hint">Saving the draft runs nothing and costs nothing.</p>
          </section>
        </aside>
      </form>
    </div>
  );
}

// ---- One trial ------------------------------------------------------------------------------

function ModelEditor({ models, setModels, known, compareToday, setCompareToday, todayModel }: {
  models: string[];
  setModels: (m: string[]) => void;
  known: string[];
  compareToday: boolean;
  setCompareToday: (v: boolean) => void;
  todayModel: string | null;
}) {
  const [extra, setExtra] = useState('');
  const [added, setAdded] = useState<string[]>([]);
  const id = useId();
  const all = [...new Set([...known, ...added, ...models])];
  const problems = modelProblems(models);
  return (
    <div className="model-editor" data-testid="model-editor">
      <fieldset className="field">
        <legend>Models</legend>
        <ul className="plain-list model-list">
          {all.map((m) => (
            <li key={m}>
              <label className="choice">
                <input type="checkbox" checked={models.includes(m)} onChange={() => setModels(toggleModel(models, m))} />
                <span>
                  {modelLabel(m)} <span className="mono hint">{m}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="inline-add">
          <label htmlFor={`${id}-add`} className="visually-hidden">
            Another model ID
          </label>
          <input id={`${id}-add`} className="mono" placeholder="Another model ID" value={extra} onChange={(e) => setExtra(e.target.value)} spellCheck={false} />
          <button
            type="button"
            className="btn btn-sm"
            disabled={!extra.trim()}
            onClick={() => {
              const m = extra.trim();
              setAdded([...added, m]);
              if (!models.includes(m)) setModels([...models, m]);
              setExtra('');
            }}
          >
            Add the model
          </button>
        </div>
        <p className="hint">A trial tries at most four models. The defaults come from the model IDs in ACC&rsquo;s settings.</p>
        {problems.length > 0 && (
          <ul className="error-list" data-testid="model-problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </fieldset>
      <label className="choice">
        <input type="checkbox" checked={compareToday} onChange={(e) => setCompareToday(e.target.checked)} />
        <span>
          Also run today&rsquo;s way{todayModel ? ` on ${modelLabel(todayModel)}` : ''}
          <span className="hint block">Today&rsquo;s way runs the work as it runs now, for comparison only.</span>
        </span>
      </label>
    </div>
  );
}

function EstimateView({ e, stale }: { e: TrialEstimate; stale: boolean }) {
  const id = useId();
  return (
    <div className="estimate" data-testid="trial-estimate">
      {stale && (
        <p className="notice" role="status" data-testid="estimate-stale">
          The estimate changed after you saw it, so ACC ran nothing. This is the new estimate. Check it again before you confirm.
        </p>
      )}
      <dl className="meters estimate-meters">
        <div className="meter meter--main">
          <dt>Estimated cost</dt>
          <dd data-testid="estimate-total">{formatCost(e.totalUsd)}</dd>
        </div>
        <div className="meter">
          <dt>Runs</dt>
          <dd>{e.runs}</dd>
        </div>
        <div className="meter">
          <dt>Grading</dt>
          <dd>{formatCost(e.graderCostUsd)}</dd>
        </div>
        <div className="meter">
          <dt>Left today</dt>
          <dd>{formatCost(Math.max(0, e.dailyLimitUsd - e.spentTodayUsd))}</dd>
        </div>
      </dl>
      <div className="table-scroll" role="region" aria-label="Estimated cost by model" tabIndex={0}>
        <table className="table table--compact">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col" className="num">
                Runs
              </th>
              <th scope="col" className="num">
                Estimated cost
              </th>
            </tr>
          </thead>
          <tbody>
            {e.perModel.map((m) => (
              <tr key={`${m.variant}|${m.model}`}>
                <th scope="row" className="cell-name">
                  {variantLabel(m)} <span className="mono hint">{m.model}</span>
                </th>
                <td className="num">{m.runs}</td>
                <td className="num">{formatCost(m.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">{budgetSentence(e)}</p>
      <div className="subsection">
        <h3 id={`${id}-a`}>What the trial does</h3>
        <ol className="preview-actions" aria-labelledby={`${id}-a`}>
          {e.actions.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ol>
      </div>
      <details className="prompt-details">
        <summary>How ACC estimated the cost</summary>
        <ul className="plain-list">
          {e.basis.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      </details>
      {e.warnings.length > 0 && (
        <ul className="notice plain-list">
          {e.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {e.problems.length > 0 && (
        <div className="problems" role="alert" data-testid="estimate-problems">
          <h4>ACC can&rsquo;t start this trial</h4>
          <ul className="error-list">
            {e.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function DraftView({ trial, onTrial }: { trial: Trial; onTrial: (t: Trial) => void }) {
  const [candidates, setCandidates] = useState<CaseCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [max, setMax] = useState(5);
  const [models, setModels] = useState(trial.models);
  const [compareToday, setCompareToday] = useState(trial.compareToday);
  const [cases, setCases] = useState<CaseDraft[]>(() => casesFromTrial(trial, []));
  const [estimate, setEstimate] = useState<TrialEstimate | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const id = useId();

  useEffect(() => {
    setLoading(true);
    trialsApi.settings().then((s) => setMax(s.maxCases), () => {});
    const list = trial.suggestionId ? trialsApi.suggestionCases(trial.suggestionId) : trialsApi.candidates();
    list
      .then((c) => {
        setCandidates(c);
        setCases((cur) => {
          const byId = new Map(c.map((x) => [x.usageRecordId, x]));
          return cur.map((x) => ({ ...x, original: byId.get(x.usageRecordId)?.prompt ?? x.original, description: byId.get(x.usageRecordId)?.description ?? x.description }));
        });
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setLoading(false));
    // The candidates depend only on the trial's suggestion.
  }, [trial.suggestionId]);

  // The server trims an edited prompt, so the comparison trims too.
  const saved = JSON.stringify({ m: trial.models, c: trial.compareToday, k: trial.cases.map((c) => [c.usageRecordId, c.prompt.trim()]) });
  const current = JSON.stringify({ m: models, c: compareToday, k: cases.map((c) => [c.usageRecordId, c.prompt.trim()]) });
  const dirty = saved !== current;
  const problems = [...modelProblems(models), ...caseProblems(cases, max)];

  const save = () => {
    if (problems.length) {
      setMsg({ text: problems[0]!, error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    trialsApi
      .update(trial.id, { models, compareToday, cases: casesPayload(cases) })
      .then((t) => {
        onTrial(t);
        setEstimate(null);
        setStale(false);
        setMsg({ text: 'ACC saved the draft. Ask for a new cost estimate before you start it.', error: false });
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  const askEstimate = () => {
    setBusy(true);
    setMsg(null);
    trialsApi
      .estimate(trial.id)
      .then((e) => {
        setEstimate(e);
        setStale(false);
        requestAnimationFrame(() => document.getElementById(`${id}-est`)?.focus());
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (!estimate) return;
    setBusy(true);
    setMsg(null);
    trialsApi
      .confirm(trial.id, estimate.planKey)
      .then(onTrial, (e: Error) => {
        const fresh = e instanceof HttpError ? ((e.body?.estimate as TrialEstimate | undefined) ?? null) : null;
        if (fresh) {
          setEstimate(fresh);
          setStale(fresh.planKey !== estimate.planKey);
          if (fresh.planKey === estimate.planKey) setMsg({ text: e.message, error: true });
        } else setMsg({ text: e.message, error: true });
      })
      .finally(() => setBusy(false));
  };

  const remove = () => {
    setBusy(true);
    trialsApi
      .remove(trial.id)
      .then(() => navigate('/review'), (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  return (
    <div className="trial-grid">
      <div className="trial-main">
        <section className="panel" aria-labelledby={`${id}-cases`}>
          <div className="panel-head">
            <h2 id={`${id}-cases`}>Test cases</h2>
          </div>
          <CaseEditor cases={cases} setCases={setCases} candidates={candidates} max={max} loading={loading} />
        </section>
        <section className="panel" aria-labelledby={`${id}-def`}>
          <div className="panel-head">
            <h2 id={`${id}-def`}>The agent</h2>
          </div>
          <DefinitionView name={trial.name} description={trial.description} tools={trial.tools} model={null} prompt={trial.prompt} />
          {trial.agentType && <p className="hint">The original calls ran as {trial.agentType}.</p>}
        </section>
      </div>
      <aside className="trial-side">
        <section className="panel" aria-labelledby={`${id}-models`}>
          <div className="panel-head">
            <h2 id={`${id}-models`}>Models</h2>
          </div>
          <ModelEditor models={models} setModels={setModels} known={trial.models} compareToday={compareToday} setCompareToday={setCompareToday} todayModel={trial.todayModel} />
          <div className="actions">
            <button type="button" className="btn" disabled={busy || !dirty} onClick={save} data-testid="save-trial">
              Save the changes
            </button>
          </div>
        </section>
        <section className="panel trial-save" aria-labelledby={`${id}-cost`}>
          <div className="panel-head">
            <h2 id={`${id}-cost`}>Cost estimate</h2>
          </div>
          {dirty ? (
            <p className="hint" data-testid="estimate-needs-save">
              Save the changes first. The estimate covers the saved draft only.
            </p>
          ) : !estimate ? (
            <p className="hint">ACC prices each original call&rsquo;s tokens at each model&rsquo;s list price and adds one grading call per run. Nothing runs yet.</p>
          ) : (
            <div id={`${id}-est`} tabIndex={-1} className="preview-anchor" aria-label="The cost estimate">
              <EstimateView e={estimate} stale={stale} />
            </div>
          )}
          <Message msg={msg} testId="trial-message" />
          <div className="actions">
            {!estimate || dirty ? (
              <button type="button" className="btn btn-primary" disabled={busy || dirty} onClick={askEstimate} data-testid="show-estimate">
                Show the cost estimate
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-primary btn-start" disabled={busy || !canConfirm(estimate)} onClick={confirm} data-testid="confirm-trial">
                  {busy ? 'Starting…' : confirmLabel(estimate)}
                </button>
                <button type="button" className="btn btn-quiet" disabled={busy} onClick={askEstimate}>
                  Estimate again
                </button>
              </>
            )}
          </div>
          <div className="subsection">
            {!confirmDelete ? (
              <button type="button" className="btn btn-quiet" onClick={() => setConfirmDelete(true)}>
                Delete the draft…
              </button>
            ) : (
              <div className="actions">
                <span className="hint">ACC deletes this draft and its cases. Nothing else changes.</span>
                <button type="button" className="btn btn-danger" disabled={busy} onClick={remove}>
                  Delete the draft
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => setConfirmDelete(false)}>
                  Keep it
                </button>
              </div>
            )}
          </div>
        </section>
      </aside>
    </div>
  );
}

function ResultsTable({ trial }: { trial: Trial }) {
  const rec = trial.recommendation?.model ?? null;
  return (
    <div className="table-scroll" role="region" aria-label="Results by model" tabIndex={0}>
      <table className="table results-table" data-testid="results-table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col" className="num">
              Pass rate
            </th>
            <th scope="col" className="num">
              Pass, partial, fail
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
          </tr>
        </thead>
        <tbody>
          {trial.results.map((r) => {
            const picked = r.variant === 'agent' && r.model === rec;
            return (
              <tr key={`${r.variant}|${r.model}`} className={picked ? 'is-recommended' : undefined} data-testid="result-row" data-model={r.model} data-variant={r.variant}>
                <th scope="row" className="cell-name">
                  {r.label}
                  {picked && <span className="tag tag--accent">recommended</span>}
                  <span className="mono hint block">{r.model}</span>
                </th>
                <td className="num">{pct(r.passRate)}</td>
                <td className="num">
                  {r.passes}, {r.partials}, {r.fails}
                  {r.graded < r.runs ? <span className="hint block">{r.runs - r.graded} not graded</span> : null}
                </td>
                <td className="num">{r.medianCostUsd === null ? 'unknown' : formatCost(r.medianCostUsd)}</td>
                <td className="num">{r.medianDurationMs === null ? 'unknown' : formatDuration(r.medianDurationMs)}</td>
                <td className="num">{r.medianTokens === null ? 'unknown' : formatTokens(r.medianTokens)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function runTokens(r: TrialRun): number {
  return r.totalTokens ?? r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens;
}

function RunsByCase({ trial }: { trial: Trial }) {
  return (
    <div className="runs-by-case">
      {trial.cases.map((c) => {
        const runs = trial.runs.filter((r) => r.caseId === c.id);
        const denied = runs.filter((r) => r.denied.length > 0);
        return (
          <div key={c.id} className="subsection" data-testid="trial-case">
            <h3>
              Case {c.position}: {c.projectName ?? 'Unknown project'} at <span className="mono">{shortSha(c.commitSha)}</span>
            </h3>
            <details className="prompt-details">
              <summary>Show the prompt and the original result</summary>
              <blockquote className="proposal-text">{c.prompt}</blockquote>
              {c.originalOutput && (
                <>
                  <span className="prompt-label">The original helper answered</span>
                  <pre className="code-block">{c.originalOutput}</pre>
                </>
              )}
              <p className="hint">
                The original call ran as {c.originalAgentType ?? 'general-purpose'} on {modelLabel(c.originalModel)}. Its outcome was {c.originalOutcome ?? 'not decided'}.
              </p>
            </details>
            <div className="table-scroll" role="region" aria-label={`Runs of case ${c.position}`} tabIndex={0}>
              <table className="table table--compact">
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col">State</th>
                    <th scope="col">Grade and reason</th>
                    <th scope="col" className="num">
                      Cost
                    </th>
                    <th scope="col" className="num">
                      Time
                    </th>
                    <th scope="col" className="num">
                      Tokens
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} data-testid="trial-run" data-run-status={r.status}>
                      <th scope="row" className="cell-name">
                        {variantLabel(r)}
                      </th>
                      <td>
                        <span className={`tag${r.status === 'running' ? ' tag--accent' : r.status === 'failed' ? ' tag--danger' : ''}`}>{RUN_STATUS[r.status]}</span>
                      </td>
                      <td className="cell-detail">
                        {r.grade && <span className={`tag tag--${GRADE_TONE[r.grade]}`}>{r.grade}</span>} {r.gradeReason ?? r.error ?? (r.status === 'pending' ? 'Waits for its turn.' : '')}
                      </td>
                      <td className="num">{r.costUsd === null ? '' : formatCost(r.costUsd)}</td>
                      <td className="num">{r.durationMs === null ? '' : formatDuration(r.durationMs)}</td>
                      <td className="num">{r.status === 'done' || r.status === 'failed' ? formatTokens(runTokens(r)) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {denied.length > 0 && (
              <ul className="plain-list denied-list" data-testid="denied-calls">
                {denied.flatMap((r) =>
                  r.denied.map((d, i) => (
                    <li key={`${r.id}-${i}`}>
                      The trial denied {d.tool}
                      {d.command ? (
                        <>
                          {' '}
                          <code className="code-inline">{d.command}</code>
                        </>
                      ) : null}{' '}
                      in the run on {variantLabel(r)}. {d.reason}
                    </li>
                  )),
                )}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function TrialPage({ id: trialId }: { id: number }) {
  const [trial, setTrial] = useState<Trial | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [applyMsg, setApplyMsg] = useState<Msg>(null);
  const [stopping, setStopping] = useState(false);
  const [applying, setApplying] = useState(false);
  const [suggestion, setSuggestion] = useState<AgentSuggestion | null>(null);
  const id = useId();

  const load = useCallback(() => {
    trialsApi.trial(trialId).then(
      (t) => {
        setTrial(t);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [trialId]);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      const mine = (e.type === 'trial.updated' || e.type === 'trial.run') && e.data.trialId === trialId;
      if (!mine && e.type !== 'hello') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 100);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load, trialId]);

  const suggestionId = trial?.suggestionId ?? null;
  const finished = trial !== null && trial.status !== 'draft' && trial.status !== 'running';
  useEffect(() => {
    if (!suggestionId || !finished) return;
    trialsApi.suggestion(suggestionId).then((r) => setSuggestion(r.suggestion), () => {});
  }, [suggestionId, finished]);

  if (!trial) {
    return (
      <div className="page page-trial">
        <header className="page-head">
          <p className="page-path">
            <Link to="/review">Review</Link> / Trial {trialId}
          </p>
          <div className="page-title">
            <h1>Trial {trialId}</h1>
          </div>
        </header>
        {error ? (
          <p role="alert" className="error">
            {error}
          </p>
        ) : (
          <p className="muted">Loading the trial…</p>
        )}
      </div>
    );
  }

  const st = TRIAL_STATUS[trial.status];
  const v = verdict(trial);
  const p = trialProgress(trial);

  const stop = () => {
    setStopping(true);
    setMsg(null);
    trialsApi
      .stop(trial.id)
      .then((t) => {
        setTrial(t);
        setMsg({ text: 'ACC stopped the trial and removed its container. The runs that had not started were skipped.', error: false });
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setStopping(false));
  };

  return (
    <div className="page page-trial">
      <header className="page-head">
        <p className="page-path">
          <Link to="/review">Review</Link> / Trial {trial.id}
        </p>
        <div className="page-title">
          <h1>
            Trial {trial.id}: {trial.name}
          </h1>
          <span className={`tag tag--${st.tone}`} data-testid="trial-status">
            {st.label}
          </span>
          {v.tone !== 'neutral' && (
            <span className={`tag tag--${v.tone}`} data-testid="trial-verdict">
              {v.text}
            </span>
          )}
        </div>
        <p className="page-desc">
          {plural(trial.cases.length, 'case')} on {trial.models.map(modelLabel).join(', ')}
          {trial.compareToday ? `, with today's way on ${modelLabel(trial.todayModel)} for comparison` : ''}. Created {localTime(trial.createdAt)}.
        </p>
      </header>

      {trial.status === 'draft' && <DraftView key={trial.id} trial={trial} onTrial={setTrial} />}

      {trial.status !== 'draft' && (
        <div className="trial-grid">
          <div className="trial-main">
            {trial.status === 'running' && (
              <section className="panel" aria-labelledby={`${id}-prog`} data-testid="trial-progress">
                <div className="panel-head">
                  <h2 id={`${id}-prog`}>Progress</h2>
                  <div className="panel-tools">
                    <button type="button" className="btn btn-danger" disabled={stopping} onClick={stop} data-testid="stop-trial">
                      {stopping ? 'Stopping…' : 'Stop the trial: remove its container'}
                    </button>
                  </div>
                </div>
                <progress className="trial-progress" max={p.total || 1} value={p.finished} aria-label="Finished runs" />
                <p aria-live="polite" data-testid="progress-sentence">
                  {progressSentence(trial)}
                </p>
                <p className="hint">ACC runs one case on one model at a time. Each run gets a fresh scratch checkout and a disposable container, and ACC deletes both after the run.</p>
              </section>
            )}
            {finished && (
              <section className="panel" aria-labelledby={`${id}-res`} data-testid="trial-results">
                <div className="panel-head">
                  <h2 id={`${id}-res`}>Results</h2>
                  <span className="panel-sub">{progressSentence(trial)}</span>
                </div>
                <Message msg={msg} testId="trial-message" />
                {trial.error && <p className="notice">{trial.error}</p>}
                {trial.results.length > 0 && <ResultsTable trial={trial} />}
                {trial.recommendation && (
                  <div className="decision recommendation" data-testid="recommendation">
                    <h3>{trial.recommendation.label ? `ACC recommends ${trial.recommendation.label}` : 'ACC recommends no model'}</h3>
                    <ul className="plain-list">
                      {trial.recommendation.reason.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                    <p className="hint">ACC recommends the cheapest model whose pass rate matches the best one. When two models tie on cost, the faster one wins.</p>
                  </div>
                )}
                {trial.cleanedAt && <p className="hint">ACC deleted the trial&rsquo;s scratch folders and containers {localTime(trial.cleanedAt)}.</p>}
              </section>
            )}
            <section className="panel" aria-labelledby={`${id}-runs`} data-testid="trial-runs">
              <div className="panel-head">
                <h2 id={`${id}-runs`}>Runs by case</h2>
                <span className="panel-sub">{plural(trial.runs.length, 'run')}</span>
              </div>
              <RunsByCase trial={trial} />
            </section>
          </div>
          <aside className="trial-side">
            {finished && trial.passed && trial.suggestionId && (
              <section className="panel" aria-labelledby={`${id}-apply`} data-testid="trial-apply">
                <div className="panel-head">
                  <h2 id={`${id}-apply`}>Apply the agent</h2>
                </div>
                <p className="hint">The trial passed, so you can apply the agent. ACC shows a preview first and changes nothing until you confirm.</p>
                <Message msg={applyMsg} testId="trial-apply-message" />
                {applying && suggestion ? (
                  <AdoptPanel
                    suggestion={suggestion}
                    onClose={() => setApplying(false)}
                    onApplied={(a) => {
                      setApplying(false);
                      setApplyMsg({ text: `ACC applied ${a.agentName}. ${adoptionWhere(a)}`, error: false });
                    }}
                  />
                ) : (
                  <div className="actions">
                    <button type="button" className="btn btn-primary" disabled={!suggestion} onClick={() => setApplying(true)} data-testid="trial-apply-open">
                      Apply…
                    </button>
                  </div>
                )}
              </section>
            )}
            {finished && !trial.passed && (
              <section className="panel" aria-labelledby={`${id}-noapply`}>
                <div className="panel-head">
                  <h2 id={`${id}-noapply`}>Apply</h2>
                </div>
                <p className="hint">
                  This trial did not pass, so ACC can&rsquo;t apply its agent. A cheaper model that fails the task would cost you more time. Change the cases or the
                  models and run a new trial.
                </p>
                {trial.suggestionId && (
                  <Link to={`/review/trials/new?suggestion=${trial.suggestionId}`} className="btn">
                    Start a new trial
                  </Link>
                )}
              </section>
            )}
            {trial.status === 'running' && <Message msg={msg} />}
            <section className="panel" aria-labelledby={`${id}-def`}>
              <div className="panel-head">
                <h2 id={`${id}-def`}>The agent</h2>
              </div>
              <DefinitionView name={trial.name} description={trial.description} tools={trial.tools} model={null} prompt={trial.prompt} />
            </section>
            {trial.estimate && (
              <section className="panel" aria-labelledby={`${id}-est`}>
                <div className="panel-head">
                  <h2 id={`${id}-est`}>The estimate you confirmed</h2>
                </div>
                <p className="hint">
                  ACC estimated {formatCost(trial.estimate.totalUsd)} for {plural(trial.estimate.runs, 'run')}. You confirmed it {localTime(trial.confirmedAt)}.
                </p>
              </section>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
