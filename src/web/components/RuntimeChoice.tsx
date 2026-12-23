// Runtime parts of milestone M17 (spec section 6.4).
//   1. FailedChecks names each failed capability item in full sentences (item 7).
//   2. AccOffer offers an ACC container when the repo's dev container failed the check (items 5 and 7).
//   3. DefinitionPicker picks the template and add-ons of the ACC container (ACC container, item 4).
//   4. RuntimeChoiceSection changes the container choice later on project settings ("both kinds", item 5).
// The container choice lives in ACC's database, so it needs no plan key. It
// still shows what the switch does before Dave presses the button. A
// definition is a file in ACC's repo, so it follows preview, then confirm with
// the preview's key. A 409 shows the new preview.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { AccAddon, AccSwitchPreview, AccTemplate, CapabilityItem, DefinitionPlan, RuntimeKind, RuntimeStatus } from '../../shared/runtime';
import type { Project } from '../../shared/types';
import { api, subscribeEvents } from '../api';
import { localTime } from '../lib/format';
import {
  ADDON_LABEL,
  TEMPLATE_LABEL,
  addonAllowedFor,
  definitionConfirmLabel,
  definitionFileSentences,
  definitionSummary,
  failedItems,
  failureHeadline,
  templateAllowedFor,
  workOnlyReason,
} from '../lib/runtime-logic';
import { HttpError } from '../phase3-api';
import { Link } from '../router';
import { runtimeApi } from '../runtime-api';

/** Each failed capability item as its title and its full-sentence reason. */
export function FailedChecks({ items }: { items: CapabilityItem[] }) {
  return (
    <ol className="failed-checks" data-testid="failed-checks">
      {items.map((i) => (
        <li key={i.id}>
          <span className="failed-check-title">{i.title}.</span> {i.reason}
        </li>
      ))}
    </ol>
  );
}

/** "Use an ACC container instead": the button, the plan that says what it does, and the switch. */
function AccSwitch({
  projectId,
  onSwitched,
  startOpen = false,
  headingLevel = 4,
}: {
  projectId: number;
  onSwitched: () => void;
  startOpen?: boolean;
  headingLevel?: 3 | 4;
}) {
  const Heading = headingLevel === 3 ? 'h3' : 'h4';
  const [open, setOpen] = useState(startOpen);
  const [preview, setPreview] = useState<AccSwitchPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const regionId = useId();
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open || preview) return;
    runtimeApi.accPreview(projectId).then(
      (p) => {
        setPreview(p);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [open, preview, projectId]);

  const confirm = () => {
    setBusy(true);
    api
      .chooseRuntime(projectId, 'acc')
      .then(
        () => onSwitched(),
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="acc-switch">
      {!startOpen && (
        <div className="actions">
          <button type="button" className="btn btn-primary" aria-expanded={open} aria-controls={regionId} onClick={() => setOpen((o) => !o)} data-testid="offer-acc">
            Use an ACC container instead…
          </button>
        </div>
      )}
      {open && (
        <div className="preview" id={regionId} data-testid="acc-switch-preview">
          <Heading className="preview-title">What the switch does</Heading>
          {!preview && !error && <p className="muted">ACC is planning the container…</p>}
          {preview && (
            <>
              <ol className="preview-actions">
                {preview.sentences.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <details className="preview-seed">
                <summary>The container's {preview.mounts.length} mounts</summary>
                <ul className="mount-list">
                  {preview.mounts.map((m) => (
                    <li key={m.target}>
                      <code className="code-inline">{m.target}</code> holds the {m.purpose}
                      {m.readonly ? ', read-only' : ''}.
                    </li>
                  ))}
                </ul>
              </details>
              {preview.notes.map((n) => (
                <p key={n} className="notice">
                  {n}
                </p>
              ))}
              <div className="actions">
                <button type="button" ref={confirmRef} className="btn btn-primary" disabled={busy} onClick={confirm} data-testid="confirm-acc">
                  {busy ? 'Switching…' : `Switch: run new conversations in ${preview.containerName}`}
                </button>
                {!startOpen && (
                  <button type="button" className="btn btn-quiet" onClick={() => setOpen(false)}>
                    Keep the repo's container
                  </button>
                )}
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The project page's offer when the repo's dev container failed the check
 * (spec section 6.4, items 5 and 7). It names each failed item and offers an
 * ACC container. ACC never edits the repo to fix the failure.
 */
export function AccOffer({ projectId, status, onChanged }: { projectId: number; status: RuntimeStatus; onChanged: () => void }) {
  const failed = failedItems(status);
  const id = useId();
  return (
    <div className="decision decision--offer" role="group" aria-labelledby={`${id}-t`} data-testid="acc-offer">
      <h3 id={`${id}-t`}>The repo's dev container can't run agents well</h3>
      <p>{failureHeadline(status)} ACC never edits the repo to fix a failed check.</p>
      <FailedChecks items={failed} />
      <p>ACC recommends an ACC container until the repo's container is fixed.</p>
      <AccSwitch projectId={projectId} onSwitched={onChanged} />
    </div>
  );
}

// ---- The template and add-on picker -------------------------------------------------

const TEMPLATES: (AccTemplate | 'none')[] = ['none', 'node', 'python', 'salesforce'];
const ADDONS: AccAddon[] = ['playwright', 'bitbucket'];

/** The template and add-ons of a project's ACC container (spec section 6.4, ACC container item 4). */
export function DefinitionPicker({ project, status, onChanged }: { project: Project; status: RuntimeStatus; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<AccTemplate | 'none'>('none');
  const [addons, setAddons] = useState<AccAddon[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [plan, setPlan] = useState<DefinitionPlan | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState<string[] | null>(null);
  const id = useId();
  const previewRef = useRef<HTMLDivElement | null>(null);
  const account = project.account;

  // Opening the picker starts from the stored choice and drops anything the account can't use.
  const start = () => {
    const fixed: string[] = [];
    let t: AccTemplate | 'none' = status.template ?? 'none';
    if (!templateAllowedFor(account, t)) {
      fixed.push('The template starts at "Base image only", because only work projects can use the Salesforce template.');
      t = 'none';
    }
    const a = status.addons.filter((x) => addonAllowedFor(account, x));
    if (a.length !== status.addons.length) fixed.push('The Bitbucket login starts unchecked, because only work projects can use it.');
    setTemplate(t);
    setAddons(a);
    setNotes(fixed);
    setPlan(null);
    setStale(false);
    setError(null);
    setWritten(null);
    setOpen(true);
  };

  // Any change to the choice drops the old preview, so Dave can't confirm a plan he did not see.
  const pickTemplate = (t: AccTemplate | 'none') => {
    setTemplate(t);
    setPlan(null);
    setStale(false);
  };
  const toggleAddon = (a: AccAddon) => {
    setAddons((cur) => (cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a]));
    setPlan(null);
    setStale(false);
  };

  const tpl = template === 'none' ? null : template;
  const showPlan = (p: DefinitionPlan) => {
    setPlan(p);
    requestAnimationFrame(() => previewRef.current?.focus());
  };

  const preview = () => {
    setBusy(true);
    setError(null);
    runtimeApi
      .previewDefinition(project.id, tpl, addons)
      .then((r) => showPlan(r.preview), (e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    runtimeApi
      .confirmDefinition(project.id, tpl, addons, plan.planKey)
      .then(
        () => {
          setWritten(plan.files.filter((f) => f.changed).map((f) => f.relPath));
          setOpen(false);
          setPlan(null);
          onChanged();
        },
        (e: Error) => {
          const fresh = e instanceof HttpError && e.status === 409 ? e.preview<DefinitionPlan>() : null;
          if (fresh) {
            setStale(true);
            showPlan(fresh);
          } else {
            setError(e.message);
          }
        },
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="subsection" data-testid="definition-picker">
      <div className="subsection-head">
        <h3 id={`${id}-t`}>Template and add-ons</h3>
        {!open && (
          <button type="button" className="btn btn-sm" onClick={start} data-testid="change-definition">
            Change…
          </button>
        )}
      </div>
      <p className="hint">
        {definitionSummary(status.template, status.addons)}.{' '}
        {status.choice === 'devcontainer'
          ? "The project runs in its repo's dev container now, so this applies only when it uses an ACC container. The capability check also compares the repo's container with it."
          : 'The ACC container starts from this choice.'}
      </p>
      {written && (
        <p role="status" className="saved-note" data-testid="definition-written">
          {written.length > 0 ? `ACC wrote ${written.join(' and ')}. The next start builds the container's image again.` : 'ACC wrote no file, because nothing changed.'}
        </p>
      )}
      {open && (
        <div className="definition-form">
          {notes.map((n) => (
            <p key={n} className="notice">
              {n}
            </p>
          ))}
          <fieldset className="field">
            <legend>Template</legend>
            <div className="check-list">
              {TEMPLATES.map((t) => {
                const reason = workOnlyReason(account, t);
                return (
                  <label key={t} className={`choice${reason ? ' is-disabled' : ''}`}>
                    <input
                      type="radio"
                      name={`${id}-template`}
                      checked={template === t}
                      disabled={!!reason}
                      onChange={() => pickTemplate(t)}
                      aria-describedby={reason ? `${id}-why-${t}` : undefined}
                    />
                    <span>
                      {TEMPLATE_LABEL[t]}
                      {reason && (
                        <span className="hint choice-hint" id={`${id}-why-${t}`}>
                          {reason}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          <fieldset className="field">
            <legend>Add-ons</legend>
            <div className="check-list">
              {ADDONS.map((a) => {
                const reason = workOnlyReason(account, a);
                return (
                  <label key={a} className={`choice${reason ? ' is-disabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={addons.includes(a)}
                      disabled={!!reason}
                      onChange={() => toggleAddon(a)}
                      aria-describedby={reason ? `${id}-why-${a}` : undefined}
                    />
                    <span>
                      {ADDON_LABEL[a]}
                      {reason && (
                        <span className="hint choice-hint" id={`${id}-why-${a}`}>
                          {reason}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          <p className="hint">ACC writes the definition in its own repo under containers/. It changes no file in this project's repo.</p>
          {!plan && (
            <div className="actions">
              <button type="button" className="btn btn-primary" onClick={preview} disabled={busy} data-testid="preview-definition">
                {busy ? 'Planning…' : 'Preview the definition'}
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => setOpen(false)}>
                Cancel
              </button>
            </div>
          )}
          {plan && (
            <div className="preview preview-anchor" ref={previewRef} tabIndex={-1} aria-labelledby={`${id}-p`} role="region" data-testid="definition-preview">
              {stale && (
                <p className="notice" role="status" data-testid="definition-stale">
                  The definition changed after your preview, so ACC wrote nothing. Check the new preview below and confirm again.
                </p>
              )}
              <h4 className="preview-title" id={`${id}-p`}>
                What the write button does
              </h4>
              <ol className="preview-actions">
                {definitionFileSentences(plan).map((s) => (
                  <li key={s}>{s}</li>
                ))}
                {plan.changed && <li>The next start of the ACC container builds its image again.</li>}
              </ol>
              {plan.files
                .filter((f) => f.changed)
                .map((f) => (
                  <details key={f.relPath} className="preview-seed">
                    <summary>
                      {f.existed ? 'The new text of' : 'The text of'} {f.relPath}
                    </summary>
                    <pre className="code-block">{f.content}</pre>
                  </details>
                ))}
              <div className="actions">
                <button type="button" className="btn btn-primary" onClick={confirm} disabled={busy || !plan.changed} data-testid="confirm-definition">
                  {busy ? 'Writing…' : definitionConfirmLabel(plan)}
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => setOpen(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Project settings: change the container choice later ----------------------------------

const DEVCONTAINER_SENTENCES = [
  'ACC stores the choice in its own database. It changes no file in the repo.',
  "New conversations run in the repo's own dev container.",
  'ACC runs the capability check on that container before the first conversation.',
  'Conversations that already run stay in the container where they started.',
];

/** The runtime choice on the project settings page (spec section 6.4, "both kinds", item 5). */
export function RuntimeChoiceSection({ project }: { project: Project }) {
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  const [want, setWant] = useState<RuntimeKind | null>(null);
  const [saved, setSaved] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const pid = project.id;

  const load = useCallback(() => {
    api.runtime(pid).then(
      (s) => {
        setStatus(s);
        setWant((w) => w ?? s.choice);
      },
      (e: Error) => setSaved({ text: `ACC could not read the runtime: ${e.message}`, error: true }),
    );
  }, [pid]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      const d = e.data as { projectId?: number };
      if (e.type.startsWith('runtime.') && d.projectId === pid) load();
    });
  }, [load, pid]);

  const repoAllowed = project.hasDevcontainer && project.kind !== 'created';
  const failed = failedItems(status);
  const switched = (kind: RuntimeKind) => {
    setSaved({
      text: kind === 'acc' ? 'ACC saved the choice. New conversations run in the ACC container.' : "ACC saved the choice. New conversations run in the repo's dev container.",
      error: false,
    });
    setStatus(null);
    setWant(kind);
    load();
  };
  const chooseRepo = () => {
    setBusy(true);
    api
      .chooseRuntime(pid, 'devcontainer')
      .then(
        () => switched('devcontainer'),
        (e: Error) => setSaved({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="runtime-choice-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Runtime</h2>
        <span className="tag">saves at once</span>
        <div className="panel-tools">
          <Link to={`/projects/${pid}`} className="btn btn-sm btn-quiet">
            Open the project page
          </Link>
        </div>
      </div>
      {!status ? (
        <p className="muted">Loading the runtime…</p>
      ) : (
        <>
          <dl className="facts">
            <div className="facts-row">
              <dt>Container</dt>
              <dd data-testid="runtime-choice-now">{status.choice === 'devcontainer' ? "The repo's own dev container" : 'An ACC container'}</dd>
            </div>
            <div className="facts-row">
              <dt>Template</dt>
              <dd>{definitionSummary(status.template, status.addons)}</dd>
            </div>
            {status.capability && (
              <div className="facts-row">
                <dt>Last check</dt>
                <dd>
                  {failed.length > 0 ? `${failed.length} failed` : status.capability.overall === 'warn' ? 'Passed with warnings' : 'Passed'} on{' '}
                  {localTime(status.capability.checkedAt)}
                </dd>
              </div>
            )}
          </dl>
          <fieldset className="field">
            <legend>Which container runs the agents</legend>
            <div className="check-list">
              <label className={`choice${repoAllowed ? '' : ' is-disabled'}`}>
                <input
                  type="radio"
                  name={`${id}-kind`}
                  checked={want === 'devcontainer'}
                  disabled={!repoAllowed}
                  onChange={() => {
                    setWant('devcontainer');
                    setSaved(null);
                  }}
                  aria-describedby={repoAllowed ? undefined : `${id}-why-repo`}
                />
                <span>
                  The repo's own dev container
                  {status.recommended === 'devcontainer' && <span className="tag tag--accent tag-inline">recommended</span>}
                  {!repoAllowed && (
                    <span className="hint choice-hint" id={`${id}-why-repo`}>
                      {project.kind === 'created'
                        ? 'Projects that ACC created always run in an ACC container.'
                        : 'This project has no dev container of its own.'}
                    </span>
                  )}
                </span>
              </label>
              <label className="choice">
                <input
                  type="radio"
                  name={`${id}-kind`}
                  checked={want === 'acc'}
                  onChange={() => {
                    setWant('acc');
                    setSaved(null);
                  }}
                />
                <span>
                  An ACC container
                  {status.recommended === 'acc' && <span className="tag tag--accent tag-inline">recommended</span>}
                </span>
              </label>
            </div>
          </fieldset>
          {want === 'acc' && status.choice !== 'acc' && <AccSwitch key="acc" projectId={pid} onSwitched={() => switched('acc')} startOpen headingLevel={3} />}
          {want === 'devcontainer' && status.choice !== 'devcontainer' && (
            <div className="preview repo-switch" data-testid="repo-switch-preview">
              <h3 className="preview-title">What the switch does</h3>
              <ol className="preview-actions">
                {DEVCONTAINER_SENTENCES.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              {failed.length > 0 && (
                <>
                  <p className="notice">The repo's container failed its last check, so ACC recommends against this switch.</p>
                  <FailedChecks items={failed} />
                </>
              )}
              <div className="actions">
                <button type="button" className="btn btn-primary" disabled={busy} onClick={chooseRepo} data-testid="confirm-repo">
                  {busy ? 'Switching…' : "Switch: run new conversations in the repo's dev container"}
                </button>
              </div>
            </div>
          )}
          <p className="hint">The template and add-ons, the capability check, and the start button live on the project page.</p>
        </>
      )}
      {saved && (
        <p role={saved.error ? 'alert' : 'status'} className={saved.error ? 'error' : 'saved-note'} data-testid="runtime-choice-saved">
          {saved.text}
        </p>
      )}
    </section>
  );
}
