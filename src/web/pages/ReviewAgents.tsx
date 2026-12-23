// The Phase 6 panels of the Review page (milestone M16, spec section 6.20,
// items 14 to 32).
//
// 1. Agent suggestions list the advisor's proposals with their evidence. Dave
//    can run the advisor now, dismiss or reopen a suggestion, start a trial,
//    and apply a suggestion whose trial passed.
// 2. Adopted agents show the live numbers from real tasks next to the trial's
//    numbers, with the server's comparison sentence.
// 3. Trials list the recent trials with their state and verdict.
// 4. The usage panel links to the usage records page.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { AdoptedAgent, AdvisorStatus, AgentSuggestion, HelperGroup, Trial } from '../../shared/trials';
import { subscribeEvents } from '../api';
import { AdoptPanel } from '../components/AdoptPanel';
import { formatCost, formatDuration, formatTokens, localTime, plural, waited } from '../lib/format';
import {
  adoptionDrift,
  adoptionRows,
  adoptionWhere,
  advisorRunning,
  advisorSentences,
  modelLabel,
  suggestionHolder,
  suggestionRacks,
  suggestionSentences,
  suggestionTitle,
  suggestionTrialSentence,
  TRIAL_STATUS,
  upsertSuggestion,
  verdict,
} from '../lib/trials-logic';
import { Link } from '../router';
import { trialsApi, usageApi } from '../trials-api';

type Msg = { text: string; error: boolean } | null;

const RELOAD_ON = new Set(['hello', 'suggestion.updated', 'advisor.finished', 'adoption.updated', 'trial.updated', 'usage.outcomes', 'usage.task']);

/** The Phase 6 data of the Review page. It reloads on the Phase 6 events. */
export function usePhase6() {
  const [suggestions, setSuggestions] = useState<AgentSuggestion[] | null>(null);
  const [advisor, setAdvisor] = useState<AdvisorStatus | null>(null);
  const [adoptions, setAdoptions] = useState<AdoptedAgent[] | null>(null);
  const [trials, setTrials] = useState<Trial[] | null>(null);
  const [groups, setGroups] = useState<HelperGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    const fail = (e: Error) => setError(e.message);
    trialsApi.suggestions().then(setSuggestions, fail);
    trialsApi.advisor().then(setAdvisor, fail);
    trialsApi.adoptions().then(setAdoptions, fail);
    trialsApi.trials({ limit: 8 }).then(setTrials, fail);
    usageApi.groups().then(setGroups, fail);
  }, []);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      if (e.type === 'suggestion.updated') setSuggestions((cur) => (cur ? upsertSuggestion(cur, e.data.suggestion) : cur));
      if (!RELOAD_ON.has(e.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 150);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  return { suggestions, setSuggestions, advisor, setAdvisor, adoptions, trials, groups, error, reload: load };
}

// ---- Agent suggestions (items 14 to 19) -----------------------------------------------

function EvidenceView({ s }: { s: AgentSuggestion }) {
  const e = s.evidence;
  return (
    <div className="evidence" data-testid="suggestion-evidence">
      <span className="prompt-label">Evidence that ACC computed from the cited calls</span>
      <dl className="meters evidence-meters">
        <div className="meter">
          <dt>Calls</dt>
          <dd>{e.count}</dd>
        </div>
        <div className="meter">
          <dt>Median cost</dt>
          <dd>{e.medianCostUsd === null ? 'unknown' : formatCost(e.medianCostUsd)}</dd>
        </div>
        <div className="meter">
          <dt>Median time</dt>
          <dd>{e.medianDurationMs === null ? 'unknown' : formatDuration(e.medianDurationMs)}</dd>
        </div>
        <div className="meter">
          <dt>Median tokens</dt>
          <dd>{e.medianTokens === null ? 'unknown' : formatTokens(e.medianTokens)}</dd>
        </div>
        <div className="meter">
          <dt>Projects</dt>
          <dd>{e.projects}</dd>
        </div>
      </dl>
      {e.sentences.length > 0 && (
        <ul className="plain-list evidence-sentences">
          {e.sentences.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** An agent definition: its facts and its prompt. */
export function DefinitionView({ name, description, tools, model, prompt }: { name: string; description: string; tools: string[] | null; model: string | null; prompt: string }) {
  return (
    <div className="definition">
      <dl className="facts">
        <div className="facts-row">
          <dt>Name</dt>
          <dd className="mono">{name}</dd>
        </div>
        <div className="facts-row">
          <dt>Description</dt>
          <dd>{description}</dd>
        </div>
        <div className="facts-row">
          <dt>Tools</dt>
          <dd>{tools && tools.length ? <span className="mono">{tools.join(', ')}</span> : 'All tools that the session allows'}</dd>
        </div>
        {model !== undefined && (
          <div className="facts-row">
            <dt>Model</dt>
            <dd>{model ? `${modelLabel(model)} (${model})` : 'Not set'}</dd>
          </div>
        )}
      </dl>
      <details className="prompt-details">
        <summary>Show the agent&rsquo;s prompt</summary>
        <blockquote className="proposal-text">{prompt}</blockquote>
      </details>
    </div>
  );
}

function SuggestionBody({ s, onChanged, onMessage }: { s: AgentSuggestion; onChanged: (s: AgentSuggestion) => void; onMessage: (m: Msg) => void }) {
  const [mode, setMode] = useState<'idle' | 'dismiss' | 'apply'>('idle');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const dismissRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  useEffect(() => {
    if (mode === 'dismiss') dismissRef.current?.focus();
  }, [mode]);

  const run = <T,>(p: Promise<T>, ok: (v: T) => void) => {
    setBusy(true);
    setMsg(null);
    p.then(ok, (e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const dismissed = s.status === 'dismissed';
  return (
    <div className="strip-body" id={`suggestion-body-${s.id}`}>
      {suggestionSentences(s).map((x) => (
        <p key={x}>{x}</p>
      ))}
      {s.rationale && s.rationale !== 'Dave wrote this definition for a trial.' && (
        <p>
          <span className="prompt-label">Why the advisor proposes it</span>
          {s.rationale}
        </p>
      )}
      {s.evidence.count > 0 && <EvidenceView s={s} />}
      <DefinitionView name={s.name} description={s.description} tools={s.tools} model={s.model} prompt={s.prompt} />
      <p className="hint" data-testid="suggestion-trial">
        {suggestionTrialSentence(s)}
        {s.latestTrial && (
          <>
            {' '}
            <Link to={`/review/trials/${s.latestTrial.id}`}>Open trial {s.latestTrial.id}</Link>
          </>
        )}
      </p>
      {dismissed && s.dismissReason && (
        <p>
          <span className="prompt-label">Why you dismissed it</span>
          {s.dismissReason}
        </p>
      )}

      {mode === 'dismiss' && (
        <form
          className="prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            run(trialsApi.dismiss(s.id, reason.trim() || null), (x) => {
              onMessage({ text: `ACC dismissed the suggestion ${s.name}. The advisor sees the reason next time.`, error: false });
              onChanged(x);
            });
          }}
        >
          <label htmlFor={`${id}-why`}>
            Why dismiss it? <span className="optional">optional</span>
          </label>
          <textarea
            id={`${id}-why`}
            ref={dismissRef}
            rows={2}
            maxLength={1000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setMode('idle')}
          />
          <p className="hint">The advisor reads dismissed suggestions and their reasons, so it repeats fewer of them.</p>
          <div className="actions">
            <button type="submit" className="btn btn-danger" disabled={busy}>
              Dismiss the suggestion
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setMode('idle')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {mode === 'apply' && (
        <AdoptPanel
          suggestion={s}
          onClose={() => setMode('idle')}
          onApplied={(a) => {
            setMode('idle');
            onMessage({ text: `ACC applied ${a.agentName}. ${adoptionWhere(a)}`, error: false });
          }}
        />
      )}

      {msg && (
        <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'}>
          {msg.text}
        </p>
      )}

      {mode === 'idle' && (
        <div className="actions">
          {!dismissed && (
            <Link to={`/review/trials/new?suggestion=${s.id}`} className={`btn${s.trialPassed ? '' : ' btn-primary'}`}>
              {s.latestTrial ? 'Try it in a new trial' : 'Try it in a trial'}
            </Link>
          )}
          {!dismissed && s.trialPassed && (
            <button type="button" className="btn btn-primary" onClick={() => setMode('apply')} data-testid="suggestion-apply">
              Apply…
            </button>
          )}
          {!dismissed && s.status !== 'applied' && (
            <button type="button" className="btn" disabled={busy} onClick={() => setMode('dismiss')}>
              Dismiss…
            </button>
          )}
          {dismissed && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                run(trialsApi.reopen(s.id), (x) => {
                  onMessage({ text: `ACC reopened the suggestion ${s.name}.`, error: false });
                  onChanged(x);
                })
              }
            >
              Reopen
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SuggestionStrip({ s, open, onToggle, onChanged, onMessage }: { s: AgentSuggestion; open: boolean; onToggle: () => void; onChanged: (s: AgentSuggestion) => void; onMessage: (m: Msg) => void }) {
  const h = suggestionHolder(s);
  return (
    <li className={`strip strip--${h.tone}${open ? ' is-open' : ''}`} data-testid="suggestion" data-suggestion-id={s.id}>
      <span className="strip-kind">{h.label}</span>
      <button type="button" className="strip-main" aria-expanded={open} aria-controls={`suggestion-body-${s.id}`} onClick={onToggle}>
        <span className="strip-title">{suggestionTitle(s)}</span>
        <span className="strip-meta">
          <span className="tag">{s.kind === 'model_change' ? 'Model change' : 'New agent'}</span>
          {s.evidence.count > 0 && (
            <span>
              {plural(s.evidence.count, 'call')}, median {s.evidence.medianCostUsd === null ? 'cost unknown' : formatCost(s.evidence.medianCostUsd)}
            </span>
          )}
          {s.model && <span>on {modelLabel(s.model)}</span>}
        </span>
      </button>
      <span className="strip-time" title={`Suggested ${new Date(s.createdAt).toLocaleString()}`}>
        {waited(s.createdAt)}
      </span>
      {open && <SuggestionBody s={s} onChanged={onChanged} onMessage={onMessage} />}
    </li>
  );
}

export function AgentSuggestionsPanel({
  suggestions,
  advisor,
  onSuggestion,
  onAdvisor,
}: {
  suggestions: AgentSuggestion[] | null;
  advisor: AdvisorStatus | null;
  onSuggestion: (s: AgentSuggestion) => void;
  onAdvisor: (a: AdvisorStatus) => void;
}) {
  const [openIds, setOpenIds] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<Msg>(null);
  const [starting, setStarting] = useState(false);
  const id = useId();
  const running = advisorRunning(advisor) || starting;

  const toggle = (sid: number) =>
    setOpenIds((cur) => {
      const next = new Set(cur);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });

  const runAdvisor = () => {
    setStarting(true);
    setMsg(null);
    trialsApi
      .runAdvisor()
      .then(
        () => {
          setMsg({ text: 'The advisor is running. Its suggestions appear here when it finishes.', error: false });
          return trialsApi.advisor().then(onAdvisor);
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setStarting(false));
  };

  const racks = suggestionRacks(suggestions ?? []);
  const open = racks.now.filter((s) => s.status === 'open').length;
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="agent-suggestions">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Agent suggestions</h2>
        <span className="panel-sub">{plural(open, 'open suggestion')}</span>
        <div className="panel-tools">
          <Link to="/review/trials/new" className="btn btn-sm">
            Write an agent to try
          </Link>
          <button type="button" className="btn btn-sm" disabled={running} onClick={runAdvisor} data-testid="run-advisor">
            {running ? 'The advisor is running…' : 'Run the advisor now'}
          </button>
        </div>
      </div>
      <p className="hint">
        The advisor reads the usage records and helper prompts of every project. It looks for repeated helper work and for agents that run on a costlier model
        than their work needs. Every suggestion must pass a trial before you can apply it.
      </p>
      {advisor && (
        <div className="advisor-status" data-testid="advisor-status" aria-live="polite">
          {advisorSentences(advisor, localTime).map((x) => (
            <p key={x} className="hint">
              {x}
            </p>
          ))}
          {advisor.lastRun?.status === 'failed' && advisor.lastRun.error && <p className="error">{advisor.lastRun.error}</p>}
        </div>
      )}
      {msg && (
        <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid="suggestions-message">
          {msg.text}
        </p>
      )}
      {suggestions === null ? (
        <p className="muted">Loading the suggestions…</p>
      ) : racks.now.length === 0 && racks.dismissed.length === 0 ? (
        <div className="empty">
          <p className="bay-empty-title">No agent suggestions</p>
          <p className="hint">The advisor runs once a week. Press Run the advisor now to read the usage records at once.</p>
        </div>
      ) : (
        <>
          {racks.now.length > 0 && (
            <ul className="strips">
              {racks.now.map((s) => (
                <SuggestionStrip key={s.id} s={s} open={openIds.has(s.id)} onToggle={() => toggle(s.id)} onChanged={onSuggestion} onMessage={setMsg} />
              ))}
            </ul>
          )}
          {racks.dismissed.length > 0 && (
            <>
              <p className="rack-title">Dismissed</p>
              <ul className="strips strips--later">
                {racks.dismissed.map((s) => (
                  <SuggestionStrip key={s.id} s={s} open={openIds.has(s.id)} onToggle={() => toggle(s.id)} onChanged={onSuggestion} onMessage={setMsg} />
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

// ---- Adopted agents (items 31 and 32) -------------------------------------------------------

export function AdoptedAgentsPanel({ adoptions }: { adoptions: AdoptedAgent[] | null }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="adopted-agents">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Adopted agents</h2>
        <span className="panel-sub">{plural(adoptions?.length ?? 0, 'agent')}</span>
      </div>
      <p className="hint">
        Each adopted agent shows its live numbers from real tasks next to its trial numbers. A live call passes when the lead used its result without a rerun or
        a correction. ACC raises a finding when the live pass rate falls more than ten points below the trial.
      </p>
      {adoptions === null ? (
        <p className="muted">Loading the adopted agents…</p>
      ) : adoptions.length === 0 ? (
        <p className="hint">You have adopted no agent yet. Apply a suggestion after its trial passes.</p>
      ) : (
        <ul className="adoption-list">
          {adoptions.map((a) => {
            const rows = adoptionRows(a);
            const drift = adoptionDrift(a);
            return (
              <li key={a.id} className="adoption" data-testid="adoption" data-adoption-id={a.id}>
                <div className="adoption-head">
                  <span className="setting-name mono">{a.agentName}</span>
                  {a.model && <span className="tag">{modelLabel(a.model)}</span>}
                  {drift && <span className="tag tag--warn">below its trial</span>}
                  <span className="hint">
                    {adoptionWhere(a)} Adopted {localTime(a.adoptedAt)}.
                  </span>
                </div>
                <div className="table-scroll" role="region" aria-label={`Trial and live numbers of ${a.agentName}`} tabIndex={0}>
                  <table className="table table--compact">
                    <thead>
                      <tr>
                        <th scope="col">Numbers from</th>
                        <th scope="col" className="num">
                          Pass rate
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
                        <th scope="col">Based on</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.label} data-testid={`adoption-${r.label.toLowerCase()}`}>
                          <th scope="row" className="cell-name">
                            {r.label}
                          </th>
                          <td className="num">{r.passRate}</td>
                          <td className="num">{r.cost}</td>
                          <td className="num">{r.time}</td>
                          <td className="num">{r.tokens}</td>
                          <td className="cell-detail">
                            {r.label === 'Trial' && a.trialId ? <Link to={`/review/trials/${a.trialId}`}>{r.calls}</Link> : r.calls}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="hint" data-testid="adoption-comparison">
                  {a.comparison}
                </p>
                {a.findingId && <p className="hint">ACC raised a finding about this agent. It waits under Open findings in its project.</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---- Trials and usage (side column) ----------------------------------------------------------

export function TrialsPanel({ trials }: { trials: Trial[] | null }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="trials">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Agent trials</h2>
        <div className="panel-tools">
          <Link to="/review/trials/new" className="btn btn-sm">
            New trial
          </Link>
        </div>
      </div>
      <p className="hint">A trial runs one agent definition on several models in disposable containers and grades each run.</p>
      {trials === null ? (
        <p className="muted">Loading the trials…</p>
      ) : trials.length === 0 ? (
        <p className="hint">No trial has run yet.</p>
      ) : (
        <ul className="setting-list">
          {trials.map((t) => {
            const st = TRIAL_STATUS[t.status];
            const v = verdict(t);
            return (
              <li key={t.id} className="setting-row" data-testid="trial-row">
                <div className="setting-main">
                  <Link to={`/review/trials/${t.id}`} className="setting-name">
                    Trial {t.id}: {t.name}
                  </Link>
                  <span className="hint">
                    {plural(t.cases.length, 'case')} on {t.models.map(modelLabel).join(', ')}
                    {t.compareToday ? ", with today's way" : ''}. {t.recommendation?.label ? `ACC recommends ${t.recommendation.label}.` : ''}
                  </span>
                </div>
                <span className="sign-tags">
                  <span className={`tag tag--${st.tone}`}>{st.label}</span>
                  {v.tone !== 'neutral' && <span className={`tag tag--${v.tone}`}>{v.text}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function UsageSummaryPanel({ groups }: { groups: HelperGroup[] | null }) {
  const id = useId();
  const calls = (groups ?? []).reduce((n, g) => n + g.count, 0);
  const top = [...(groups ?? [])].sort((a, b) => b.count - a.count).slice(0, 3);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="usage-summary">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Usage records</h2>
        <span className="panel-sub">{plural(calls, 'helper call')}</span>
      </div>
      <p className="hint">ACC records every helper call and every finished task. The advisor reads these records, and trials take their cases from them.</p>
      {top.length > 0 && (
        <ul className="plain-list usage-top">
          {top.map((g) => (
            <li key={`${g.agentType}|${g.model ?? ''}`}>
              {g.agentType} on {modelLabel(g.model)} ran {plural(g.count, 'time')}.
            </li>
          ))}
        </ul>
      )}
      <p>
        <Link to="/review/usage">Open the usage records</Link>
      </p>
    </section>
  );
}
