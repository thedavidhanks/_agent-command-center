// The Review page (spec sections 6.16 item 8, 6.19 items 22 to 25, and 6.20
// items 1 and 3).
//
// 1. Interactions per finished task is the main number, for each project and
//    by week.
// 2. Open findings wait here, grouped by project and newest first. They never
//    enter the needs-you list. Each finding links to the messages that show it.
// 3. Apply always shows a preview first and sends its plan key. A changed plan
//    answers 409, and the page shows the new preview. A change to Dave's
//    global files shows the exact manual change and a Check button.
// 4. Dismiss takes an optional reason. Later moves the finding to a lower rack.
// 5. The side column lists applied changes with their before and after sign
//    rates, the judge's status, and today's judge cost.
// 6. Milestone M16 adds the Phase 6 panels from ReviewAgents.tsx: agent
//    suggestions, adopted agents, recent trials, and a link to the usage
//    records (spec section 6.20, items 12 to 32).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ApplyPreview, Finding, FindingGroup, FlaggedConversation, InteractionsReport, JudgeStatus, ManualChange, AppliedChange } from '../../shared/review';
import { subscribeEvents } from '../api';
import { CopyButton } from '../components/CopyButton';
import { formatCost, localTime, plural, waited } from '../lib/format';
import {
  applyLabel,
  canApply,
  CAUSE_SENTENCE,
  effectVerdict,
  evidenceLabel,
  findingHolder,
  findingSourceLabel,
  findingStateSentence,
  formatPerTask,
  isGlobalKind,
  racks,
  replaceFinding,
  sideText,
  SIGN_LABEL,
  splitFindings,
  TARGET_LABEL,
  weekLabel,
} from '../lib/review-logic';
import { HttpError } from '../phase3-api';
import { reviewApi, type ReviewOverview } from '../review-api';
import { Link } from '../router';
import { AdoptedAgentsPanel, AgentSuggestionsPanel, TrialsPanel, UsageSummaryPanel, usePhase6 } from './ReviewAgents';

const RELOAD_ON = new Set(['hello', 'finding.created', 'finding.updated', 'findings.count', 'judge.finished', 'review.signs']);

type Msg = { text: string; error: boolean } | null;

// ---- The proposed change ------------------------------------------------------------

function ProposalView({ f }: { f: Finding }) {
  const p = f.proposal;
  if (!p) return null;
  return (
    <div className="proposal">
      <span className="prompt-label">Proposed change: {TARGET_LABEL[p.kind]}</span>
      <p>{p.summary}</p>
      {(p.kind === 'project_permission_rule' || p.kind === 'permission_bundle') && p.rule && (
        <p>
          <span className={`tag tag--${p.behavior === 'deny' ? 'danger' : 'ok'}`}>{p.behavior ?? 'allow'}</span> <code className="code-inline">{p.rule}</code>
          {p.kind === 'permission_bundle' && p.name && <span className="hint"> in the bundle {p.name}</span>}
        </p>
      )}
      {(p.kind === 'project_agent' || p.kind === 'project_skill') && (
        <dl className="facts">
          {p.name && (
            <div className="facts-row">
              <dt>Name</dt>
              <dd>{p.name}</dd>
            </div>
          )}
          {p.description && (
            <div className="facts-row">
              <dt>Description</dt>
              <dd>{p.description}</dd>
            </div>
          )}
          {p.tools && p.tools.length > 0 && (
            <div className="facts-row">
              <dt>Tools</dt>
              <dd>{p.tools.join(', ')}</dd>
            </div>
          )}
          {p.model && (
            <div className="facts-row">
              <dt>Model</dt>
              <dd className="mono">{p.model}</dd>
            </div>
          )}
        </dl>
      )}
      {p.text && p.kind !== 'project_permission_rule' && p.kind !== 'permission_bundle' && <blockquote className="proposal-text">{p.text}</blockquote>}
      {p.replaceText && (
        <p className="hint">
          It replaces this text: <q>{p.replaceText}</q>
        </p>
      )}
    </div>
  );
}

function ManualChangeView({ m }: { m: ManualChange }) {
  return (
    <div className="manual-change" data-testid="manual-change">
      <h4>Make this change yourself</h4>
      <p className="hint">
        ACC can&rsquo;t write your global {m.file}, because its container mounts the file read-only.
        {m.hostPath ? (
          <>
            {' '}
            The file on your computer is <code className="code-inline">{m.hostPath}</code>.
          </>
        ) : null}
      </p>
      <ol className="setup-steps">
        {m.instructions.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {m.action === 'replace' && m.find && (
        <div className="manual-text">
          <div className="subsection-head">
            <span className="prompt-label">Find this text</span>
            <CopyButton text={m.find} what="the text to find" />
          </div>
          <pre className="code-block">{m.find}</pre>
        </div>
      )}
      <div className="manual-text">
        <div className="subsection-head">
          <span className="prompt-label">{m.action === 'replace' ? 'Put this text in its place' : 'Add this text at the end of the file'}</span>
          <CopyButton text={m.text} what="the exact text" />
        </div>
        <pre className="code-block" data-testid="manual-text">
          {m.text}
        </pre>
      </div>
    </div>
  );
}

function PreviewView({ preview, stale }: { preview: ApplyPreview; stale: boolean }) {
  return (
    <div className="change-preview" data-testid="finding-preview">
      {stale && (
        <p className="notice" role="status" data-testid="stale-plan">
          Something changed after you saw the preview, so ACC changed nothing. This is the new preview. Check it again before you apply.
        </p>
      )}
      <ol className="preview-actions">
        {preview.description.map((d) => (
          <li key={d}>{d}</li>
        ))}
      </ol>
      {preview.problems.length > 0 && (
        <div className="problems" role="alert">
          <h4>ACC can&rsquo;t apply this change</h4>
          <ul className="error-list">
            {preview.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {preview.warnings.length > 0 && (
        <ul className="notice plain-list">
          {preview.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {(preview.before !== null || preview.after !== null) && (
        <div className="before-after">
          <div>
            <span className="prompt-label">Now</span>
            <pre className="code-block">{preview.before ?? 'Nothing yet.'}</pre>
          </div>
          <div>
            <span className="prompt-label">After the change</span>
            <pre className="code-block">{preview.after ?? 'Nothing.'}</pre>
          </div>
        </div>
      )}
      {preview.manualChange && <ManualChangeView m={preview.manualChange} />}
      {preview.taskOffer && (
        <div className="scope-note">
          <p>
            ACC starts a task in {preview.taskOffer.projectName}, because that project is the plugin&rsquo;s source repo. The installed plugin copy stays
            unchanged.
          </p>
          <p>
            <strong>{preview.taskOffer.task.name}</strong>
          </p>
          <p className="rule-text">{preview.taskOffer.task.description}</p>
          {preview.taskOffer.taskPreviewError && <p className="error">{preview.taskOffer.taskPreviewError}</p>}
        </div>
      )}
    </div>
  );
}

// ---- One finding ----------------------------------------------------------------------

function FindingBody({ f, onChanged, onMessage }: { f: Finding; onChanged: (f: Finding) => void; onMessage: (m: Msg) => void }) {
  const [preview, setPreview] = useState<ApplyPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [mode, setMode] = useState<'idle' | 'dismiss'>('idle');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const dismissRef = useRef<HTMLTextAreaElement>(null);
  const previewHead = useRef<HTMLDivElement>(null);
  const id = useId();
  const state = findingStateSentence(f);
  const awaiting = f.status === 'awaiting_check';

  // A finding that waits for a manual change shows that change again.
  useEffect(() => {
    if (!awaiting || preview) return;
    reviewApi.preview(f.id).then(setPreview, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [awaiting, f.id, preview]);

  useEffect(() => {
    if (mode === 'dismiss') dismissRef.current?.focus();
  }, [mode]);

  const run = <T,>(p: Promise<T>, ok: (v: T) => void) => {
    setBusy(true);
    setMsg(null);
    p.then(ok, (e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const showPreview = () =>
    run(reviewApi.preview(f.id), (p) => {
      setPreview(p);
      setStale(false);
      requestAnimationFrame(() => previewHead.current?.focus());
    });

  const apply = () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    reviewApi.apply(f.id, preview.planKey).then(
      (r) => {
        if (r.status === 'applied') {
          onMessage({ text: `ACC applied the change for: ${f.summary}`, error: false });
        } else {
          setMsg({ text: 'ACC now waits for your manual change. Make it, then press Check.', error: false });
        }
        onChanged(r.finding);
      },
      (e: Error) => {
        const fresh = e instanceof HttpError ? e.preview<ApplyPreview>() : null;
        if (fresh) {
          setPreview(fresh);
          setStale(true);
        } else {
          setMsg({ text: e.message, error: true });
        }
      },
    ).finally(() => setBusy(false));
  };

  const check = () =>
    run(reviewApi.check(f.id), (r) => {
      if (r.done) {
        onMessage({ text: r.message, error: false });
        onChanged(r.finding);
      } else {
        setMsg({ text: r.message, error: true });
      }
    });

  return (
    <div className="strip-body" id={`finding-body-${f.id}`}>
      {f.reason && (
        <p>
          <span className="prompt-label">{f.source === 'adoption' ? 'Live and trial numbers' : f.source === 'dave' ? 'Your reason' : 'Reason'}</span>
          {f.reason}
        </p>
      )}
      {f.evidence.length > 0 && (
        <div>
          <span className="prompt-label">Evidence</span>
          <ul className="evidence-list">
            {f.evidence.map((e) => (
              <li key={e.messageId}>
                <Link to={e.href}>{evidenceLabel(e.seq, e.messageId, f.conversationTitle)}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {f.cause && <p>{CAUSE_SENTENCE[f.cause]}</p>}
      {state && <p className="hint">{state}</p>}
      <ProposalView f={f} />

      {preview && (
        <div ref={previewHead} tabIndex={-1} className="preview-anchor" aria-label="Preview of the change">
          <PreviewView preview={preview} stale={stale} />
        </div>
      )}

      {mode === 'dismiss' && (
        <form
          className="prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            run(reviewApi.dismiss(f.id, reason.trim() || null), (x) => {
              onMessage({ text: 'ACC dismissed the finding. The judge sees it as context next time.', error: false });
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
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setMode('idle')}
          />
          <p className="hint">The judge receives dismissed findings for this project, so it repeats fewer of them.</p>
          <div className="actions">
            <button type="submit" className="btn btn-danger" disabled={busy}>
              Dismiss the finding
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setMode('idle')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {msg && (
        <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'}>
          {msg.text}
        </p>
      )}

      {mode === 'idle' && (
        <div className="actions">
          {f.proposal && !awaiting && !preview && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={showPreview}>
              Apply…
            </button>
          )}
          {preview && !awaiting && (
            <button type="button" className="btn btn-primary btn-start" disabled={busy || !canApply(preview)} onClick={apply} data-testid="apply-finding">
              {busy ? 'Applying…' : applyLabel(preview, f)}
            </button>
          )}
          {awaiting && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={check} data-testid="check-manual">
              Check that I made the change
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => setMode('dismiss')}>
            Dismiss…
          </button>
          {!f.laterAt && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                run(reviewApi.later(f.id), (x) => {
                  onChanged(x);
                })
              }
            >
              Later
            </button>
          )}
          {preview && !awaiting && (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                setPreview(null);
                setStale(false);
              }}
            >
              Close the preview
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FindingStrip({ f, open, onToggle, onChanged, onMessage }: { f: Finding; open: boolean; onToggle: () => void; onChanged: (f: Finding) => void; onMessage: (m: Msg) => void }) {
  const h = findingHolder(f);
  return (
    <li className={`strip strip--${h.tone}${open ? ' is-open' : ''}`} data-testid="finding" data-finding-id={f.id}>
      <span className="strip-kind">{h.label}</span>
      <button type="button" className="strip-main" aria-expanded={open} aria-controls={`finding-body-${f.id}`} onClick={onToggle}>
        <span className="strip-title">{f.summary}</span>
        <span className="strip-meta">
          {f.conversationTitle && <span>{f.conversationTitle}</span>}
          {f.signKind && <span className="tag">{SIGN_LABEL[f.signKind]}</span>}
          {f.proposal && <span className="tag">{TARGET_LABEL[f.proposal.kind]}</span>}
          {isGlobalKind(f.proposal?.kind) && <span className="tag tag--warn">you edit it by hand</span>}
          <span data-testid="finding-source">{findingSourceLabel(f.source)}</span>
        </span>
      </button>
      <span className="strip-time" title={`Found ${new Date(f.createdAt).toLocaleString()}`}>
        {waited(f.createdAt)}
      </span>
      {open && <FindingBody f={f} onChanged={onChanged} onMessage={onMessage} />}
    </li>
  );
}

function FindingList({ findings, openIds, toggle, onChanged, onMessage, later }: {
  findings: Finding[];
  openIds: Set<number>;
  toggle: (id: number) => void;
  onChanged: (f: Finding) => void;
  onMessage: (m: Msg) => void;
  later?: boolean;
}) {
  if (findings.length === 0) return null;
  return (
    <ul className={`strips${later ? ' strips--later' : ''}`}>
      {findings.map((f) => (
        <FindingStrip key={f.id} f={f} open={openIds.has(f.id)} onToggle={() => toggle(f.id)} onChanged={onChanged} onMessage={onMessage} />
      ))}
    </ul>
  );
}

// ---- Side panels -----------------------------------------------------------------------

function InteractionsPanel({ report }: { report: InteractionsReport }) {
  const [scope, setScope] = useState<string>('all');
  const id = useId();
  const project = report.projects.find((p) => String(p.projectId) === scope) ?? null;
  const weeks = [...(project ? project.weekly : report.weekly)].sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const projects = [...report.projects].sort((a, b) => b.tasks - a.tasks || a.projectName.localeCompare(b.projectName));
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="interactions">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Interactions per finished task</h2>
      </div>
      <p className="hint">An interaction is a message you send or a prompt you answer. Fewer interactions per finished task means less of your time per task.</p>
      {projects.length === 0 ? (
        <p className="hint">No task is finished yet, so ACC has nothing to count.</p>
      ) : (
        <table className="table">
          <caption className="visually-hidden">Interactions per finished task by project</caption>
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col" className="num">
                Finished tasks
              </th>
              <th scope="col" className="num">
                Interactions
              </th>
              <th scope="col" className="num">
                Per task
              </th>
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => (
              <tr key={p.projectId}>
                <th scope="row" className="cell-name">
                  <Link to={`/projects/${p.projectId}`}>{p.projectName}</Link>
                </th>
                <td className="num">{p.tasks}</td>
                <td className="num">{p.interactions}</td>
                <td className="num">{formatPerTask(p.perTask)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="subsection">
        <div className="subsection-head">
          <h3 id={`${id}-w`}>By week</h3>
          <label className="inline-select">
            <span className="visually-hidden">Show the weeks of</span>
            <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Show the weeks of">
              <option value="all">All projects</option>
              {projects.map((p) => (
                <option key={p.projectId} value={String(p.projectId)}>
                  {p.projectName}
                </option>
              ))}
            </select>
          </label>
        </div>
        {weeks.every((w) => w.tasks === 0) ? (
          <p className="hint">No week has a finished task yet.</p>
        ) : (
          <table className="table table--compact" aria-labelledby={`${id}-w`}>
            <thead>
              <tr>
                <th scope="col">Week of</th>
                <th scope="col" className="num">
                  Finished tasks
                </th>
                <th scope="col" className="num">
                  Interactions
                </th>
                <th scope="col" className="num">
                  Per task
                </th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((w) => (
                <tr key={w.weekStart}>
                  <th scope="row" className="cell-name">
                    {weekLabel(w.weekStart)}
                  </th>
                  <td className="num">{w.tasks}</td>
                  <td className="num">{w.interactions}</td>
                  <td className="num">{formatPerTask(w.perTask)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

function AppliedPanel({ changes }: { changes: AppliedChange[] }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="applied-changes">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Did the change help?</h2>
        <span className="panel-sub">{plural(changes.length, 'applied change')}</span>
      </div>
      <p className="hint">
        For each applied change, ACC compares the rate of its warning sign in the project before and after the change. Each side uses up to 20 conversations.
      </p>
      {changes.length === 0 ? (
        <p className="hint">You have applied no change yet.</p>
      ) : (
        <ul className="setting-list">
          {changes.map((c) => {
            const v = effectVerdict(c);
            return (
              <li key={c.id} className="setting-row applied-row" data-testid="applied-change">
                <div className="setting-main">
                  <span className="setting-name">{c.description}</span>
                  <span className="hint">
                    {c.projectName ?? 'No project'}. Applied {localTime(c.appliedAt)}.{c.signKind ? ` The sign is ${SIGN_LABEL[c.signKind].toLowerCase()}.` : ''}
                  </span>
                  {c.signKind && !c.effect.tooFew && (
                    <dl className="facts">
                      <div className="facts-row">
                        <dt>Before</dt>
                        <dd>{sideText(c.effect.before)}</dd>
                      </div>
                      <div className="facts-row">
                        <dt>After</dt>
                        <dd>{sideText(c.effect.after)}</dd>
                      </div>
                    </dl>
                  )}
                  <span className="hint">{c.effect.message}</span>
                </div>
                <span className={`tag tag--${v.tone}`}>{v.text}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function JudgePanel({ judge }: { judge: JudgeStatus }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="judge-status">
      <div className="panel-head">
        <h2 id={`${id}-t`}>The judge</h2>
        {judge.limitReached && <span className="tag tag--warn">daily limit reached</span>}
      </div>
      <dl className="meters">
        <div className="meter">
          <dt>Runs today</dt>
          <dd>
            {judge.runsToday} of {judge.dailyLimit}
          </dd>
        </div>
        <div className="meter">
          <dt>Cost today</dt>
          <dd data-testid="judge-cost">{formatCost(judge.costTodayUsd)}</dd>
        </div>
        <div className="meter">
          <dt>Waiting</dt>
          <dd>{judge.due.length}</dd>
        </div>
      </dl>
      {judge.limitReached && <p className="notice">The judge reached today&rsquo;s limit. Conversations that wait run tomorrow.</p>}
      <p className="hint">
        The judge runs on Claude Opus, 30 minutes after a conversation with a warning sign or a flag goes idle.
        {judge.lastRun
          ? ` Its last run ${judge.lastRun.status === 'done' ? 'finished' : judge.lastRun.status === 'failed' ? 'failed' : 'started'} ${localTime(judge.lastRun.startedAt)}.`
          : ' It has not run yet.'}
      </p>
      {judge.lastRun?.error && <p className="error">{judge.lastRun.error}</p>}
      <p className="hint">
        <Link to="/settings#judge-limit">Change the daily limit in Settings</Link>
      </p>
    </section>
  );
}

const JUDGE_STATE: Record<string, string> = {
  none: 'not scheduled',
  due: 'judge due',
  running: 'judge running',
  done: 'judged',
  failed: 'judge failed',
};

function SignsPanel({ conversations }: { conversations: FlaggedConversation[] }) {
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="signs">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Conversations with warning signs</h2>
        <span className="panel-sub">{plural(conversations.length, 'conversation')}</span>
      </div>
      <p className="hint">ACC counts warning signs in every conversation that it runs. The judge reviews only these conversations.</p>
      {conversations.length === 0 ? (
        <p className="hint">No conversation has a warning sign or a flag yet.</p>
      ) : (
        <ul className="setting-list">
          {conversations.map((c) => {
            const counts = new Map<string, number>();
            for (const s of c.signs) counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
            const href = c.taskId ? `/tasks/${c.taskId}?conversation=${c.conversationId}` : `/projects/${c.projectId}?conversation=${c.conversationId}`;
            return (
              <li key={c.conversationId} className="setting-row">
                <div className="setting-main">
                  <Link to={href} className="setting-name">
                    {c.title ?? `Conversation ${c.conversationId}`}
                  </Link>
                  <span className="sign-tags">
                    <span className="hint">{c.projectName ?? 'No project'}</span>
                    {[...counts].map(([k, n]) => (
                      <span key={k} className="tag">
                        {SIGN_LABEL[k as keyof typeof SIGN_LABEL] ?? k}
                        {n > 1 ? ` ×${n}` : ''}
                      </span>
                    ))}
                    {c.flags.length > 0 && <span className="tag tag--danger">{plural(c.flags.length, 'flag')}</span>}
                  </span>
                </div>
                <span className="tag">{JUDGE_STATE[c.judgeStatus] ?? c.judgeStatus}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---- The page ----------------------------------------------------------------------------

export function ReviewPage() {
  const [data, setData] = useState<ReviewOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();
  const phase6 = usePhase6();

  const load = useCallback(() => {
    reviewApi.overview().then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e) => {
      if (e.type === 'findings.count') setData((d) => (d ? { ...d, openFindings: e.data.openFindings } : d));
      if (!RELOAD_ON.has(e.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 150);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  const toggle = (fid: number) =>
    setOpenIds((cur) => {
      const next = new Set(cur);
      if (next.has(fid)) next.delete(fid);
      else next.add(fid);
      return next;
    });

  const onChanged = (f: Finding) => setData((d) => (d ? { ...d, groups: replaceFinding(d.groups, f) } : d));

  if (!data) {
    return (
      <div className="page page-review">
        <header className="page-head">
          <div className="page-title">
            <h1>Review</h1>
          </div>
        </header>
        {error ? (
          <p role="alert" className="error">
            {error}
          </p>
        ) : (
          <p className="muted">Loading the Review page…</p>
        )}
      </div>
    );
  }

  const { groups, alwaysAllow } = splitFindings(data.groups);
  const overall = data.interactions.overall;
  const shown = groups.reduce((n, g) => n + g.findings.length, 0);

  return (
    <div className="page page-review">
      <header className="page-head">
        <div className="page-title">
          <h1>Review</h1>
          <span className="tag" data-testid="review-count">
            {plural(data.openFindings, 'open finding')}
          </span>
        </div>
        <p className="page-desc">
          Findings wait here until you choose to review them. They never enter the needs-you list. Every change shows a preview first, and nothing
          changes until you confirm it.
        </p>
      </header>

      <dl className="meters review-meters" aria-label="Review numbers">
        <div className="meter meter--main">
          <dt>Interactions per finished task</dt>
          <dd data-testid="per-task">{formatPerTask(overall.perTask)}</dd>
        </div>
        <div className="meter">
          <dt>Finished tasks</dt>
          <dd>{overall.tasks}</dd>
        </div>
        <div className="meter">
          <dt>Your interactions</dt>
          <dd>{overall.interactions}</dd>
        </div>
        <div className="meter">
          <dt>Open findings</dt>
          <dd>{data.openFindings}</dd>
        </div>
        <div className="meter">
          <dt>Judge cost today</dt>
          <dd>{formatCost(data.judge.costTodayUsd)}</dd>
        </div>
      </dl>

      <div className="review-grid">
        <div className="review-main">
          <section className="panel" aria-labelledby={`${id}-open`} data-testid="open-findings">
            <div className="panel-head">
              <h2 id={`${id}-open`}>Open findings</h2>
              <span className="panel-sub">{plural(shown, 'finding')}</span>
            </div>
            {msg && (
              <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid="review-message">
                {msg.text}
              </p>
            )}
            {groups.length === 0 ? (
              <div className="empty">
                <p className="bay-empty-title">No open findings</p>
                <p className="hint">The judge adds findings for conversations with warning signs or flags. Press Went wrong on any message to flag it.</p>
              </div>
            ) : (
              groups.map((g: FindingGroup) => {
                const r = racks(g.findings);
                return (
                  <div key={g.projectId} className="finding-group" data-testid="finding-group">
                    <h3 className="group-title">
                      <Link to={`/projects/${g.projectId}`}>{g.projectName ?? `Project ${g.projectId}`}</Link>
                      <span className="panel-sub">{plural(g.findings.length, 'finding')}</span>
                    </h3>
                    <FindingList findings={r.now} openIds={openIds} toggle={toggle} onChanged={onChanged} onMessage={setMsg} />
                    {r.later.length > 0 && (
                      <>
                        <p className="rack-title">Later</p>
                        <FindingList findings={r.later} openIds={openIds} toggle={toggle} onChanged={onChanged} onMessage={setMsg} later />
                      </>
                    )}
                  </div>
                );
              })
            )}
          </section>

          <AgentSuggestionsPanel
            suggestions={phase6.suggestions}
            advisor={phase6.advisor}
            onSuggestion={(x) => phase6.setSuggestions((cur) => (cur ? cur.map((y) => (y.id === x.id ? x : y)) : cur))}
            onAdvisor={phase6.setAdvisor}
          />
          <AdoptedAgentsPanel adoptions={phase6.adoptions} />
          {phase6.error && (
            <p role="alert" className="error">
              {phase6.error}
            </p>
          )}

          <section className="panel" aria-labelledby={`${id}-allow`} data-testid="always-allow">
            <div className="panel-head">
              <h2 id={`${id}-allow`}>&ldquo;Always allow&rdquo; proposals</h2>
              <span className="panel-sub">{plural(alwaysAllow.length, 'proposal')}</span>
            </div>
            <p className="hint">
              When you allow the same kind of permission five times in one project, ACC proposes an ACC project permission rule. The baseline deny list
              still applies.
            </p>
            {alwaysAllow.length === 0 ? (
              <p className="hint">No proposal yet.</p>
            ) : (
              <FindingList findings={alwaysAllow} openIds={openIds} toggle={toggle} onChanged={onChanged} onMessage={setMsg} />
            )}
          </section>

          <SignsPanel conversations={data.conversations} />
        </div>
        <aside className="review-side" aria-label="Results, trials, usage, and the judge">
          <InteractionsPanel report={data.interactions} />
          <TrialsPanel trials={phase6.trials} />
          <UsageSummaryPanel groups={phase6.groups} />
          <AppliedPanel changes={data.applied} />
          <JudgePanel judge={data.judge} />
        </aside>
      </div>
    </div>
  );
}
