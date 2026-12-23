// Apply for an agent suggestion (spec section 6.20, item 19). Milestone M16.
//
// 1. Apply works only after a trial of the suggestion passed (item 18). The
//    caller shows this panel only then, and the server checks it again.
// 2. Dave picks where the agent goes: one project's ACC project agents, ACC's
//    catalog, or a task in the repo of the plugin that should own it.
// 3. ACC always shows the preview first. The apply button names the change
//    and sends the preview's plan key (anti-goal 2). Any change to the choice
//    drops the preview, so Dave never applies a preview that he did not see.
// 4. A 409 answer carries the new preview. The panel shows it with a notice,
//    and ACC changes nothing.
import { useEffect, useId, useRef, useState } from 'react';
import type { CatalogItem } from '../../shared/catalog';
import type { AdoptedAgent, AdoptionDestination, AdoptionPreview, AgentSuggestion, Trial } from '../../shared/trials';
import type { Project } from '../../shared/types';
import { api } from '../api';
import { adoptChoiceProblem, adoptLabel, canAdopt, DESTINATION_HINT, DESTINATION_LABEL, modelLabel, pct } from '../lib/trials-logic';
import { catalogApi, HttpError } from '../phase3-api';
import { trialsApi } from '../trials-api';

const DESTINATIONS: AdoptionDestination[] = ['project_agent', 'catalog', 'plugin_task'];

function AdoptPreviewView({ preview, stale }: { preview: AdoptionPreview; stale: boolean }) {
  return (
    <div className="change-preview" data-testid="adopt-preview">
      {stale && (
        <p className="notice" role="status" data-testid="adopt-stale">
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
          <h4>ACC can&rsquo;t apply this suggestion</h4>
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
      {preview.taskOffer ? (
        <div className="scope-note">
          <p>
            ACC starts a task in {preview.taskOffer.projectName}, because that project is the source repo of {preview.taskOffer.pluginKey}. The installed
            plugin copy stays unchanged.
          </p>
          <p>
            <strong>{preview.taskOffer.task.name}</strong>
          </p>
          <pre className="code-block">{preview.taskOffer.task.description}</pre>
        </div>
      ) : (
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
    </div>
  );
}

export function AdoptPanel({ suggestion, onApplied, onClose }: { suggestion: AgentSuggestion; onApplied: (a: AdoptedAgent) => void; onClose?: () => void }) {
  const [destination, setDestination] = useState<AdoptionDestination>('project_agent');
  const [projectId, setProjectId] = useState<number | null>(null);
  const [pluginRef, setPluginRef] = useState('');
  const [model, setModel] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [plugins, setPlugins] = useState<CatalogItem[]>([]);
  const [trial, setTrial] = useState<Trial | null>(null);
  const [preview, setPreview] = useState<AdoptionPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    api.projects().then(setProjects, () => {});
    catalogApi.list().then((r) => setPlugins(r.items.filter((i) => i.kind === 'plugin')), () => {});
    trialsApi.suggestion(suggestion.id).then(
      (r) => setTrial(r.trials.find((t) => t.status === 'done' && t.passed === true) ?? null),
      () => {},
    );
  }, [suggestion.id]);

  const tried = trial ? trial.results.filter((r) => r.variant === 'agent') : [];
  const recommended = trial?.recommendation?.model ?? null;
  const choiceProblem = adoptChoiceProblem(destination, projectId, pluginRef);
  const input = { destination, projectId: destination === 'project_agent' ? projectId : null, pluginRef: destination === 'plugin_task' ? pluginRef : null, model: model || null };
  const projectName = projects.find((p) => p.id === projectId)?.name ?? null;

  // Any change to the choice drops the preview.
  const change = (fn: () => void) => {
    fn();
    setPreview(null);
    setStale(false);
    setError(null);
  };

  const showPreview = () => {
    if (choiceProblem) {
      setError(choiceProblem);
      return;
    }
    setBusy(true);
    setError(null);
    trialsApi
      .previewApply(suggestion.id, input)
      .then(
        (p) => {
          setPreview(p);
          setStale(false);
          requestAnimationFrame(() => previewRef.current?.focus());
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusy(false));
  };

  const apply = () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    trialsApi
      .apply(suggestion.id, input, preview.planKey)
      .then(
        (r) => onApplied(r.adoption),
        (e: Error) => {
          const fresh = e instanceof HttpError ? e.preview<AdoptionPreview>() : null;
          if (fresh) {
            setPreview(fresh);
            setStale(true);
          } else setError(e.message);
        },
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="decision adopt-panel" data-testid="adopt-panel">
      <h4>Apply {suggestion.name}</h4>
      <fieldset className="field">
        <legend>Where does the agent go?</legend>
        <ul className="options">
          {DESTINATIONS.map((d) => (
            <li key={d} className={`option${destination === d ? ' is-checked' : ''}`}>
              <label>
                <input type="radio" name={`${id}-dest`} value={d} checked={destination === d} onChange={() => change(() => setDestination(d))} />
                <span className="option-text">
                  <span className="option-label">{DESTINATION_LABEL[d]}</span>
                  <span className="option-desc">{DESTINATION_HINT[d]}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div className="field-row">
        {destination === 'project_agent' && (
          <div className="field">
            <label htmlFor={`${id}-project`}>Project</label>
            <select id={`${id}-project`} value={projectId ?? ''} onChange={(e) => change(() => setProjectId(e.target.value ? Number(e.target.value) : null))}>
              <option value="">Pick a project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.relPath})
                </option>
              ))}
            </select>
          </div>
        )}
        {destination === 'plugin_task' && (
          <div className="field">
            <label htmlFor={`${id}-plugin`}>Plugin that should own the agent</label>
            <select id={`${id}-plugin`} value={pluginRef} onChange={(e) => change(() => setPluginRef(e.target.value))}>
              <option value="">Pick a plugin</option>
              {plugins.map((p) => (
                <option key={p.id} value={p.key}>
                  {p.key}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-model`}>Model</label>
          <select id={`${id}-model`} value={model} onChange={(e) => change(() => setModel(e.target.value))}>
            <option value="">{recommended ? `The trial's recommendation: ${modelLabel(recommended)}` : "The trial's recommendation"}</option>
            {tried
              .filter((r) => r.model !== recommended)
              .map((r) => (
                <option key={r.model} value={r.model}>
                  {r.label}, passed {pct(r.passRate)}
                </option>
              ))}
          </select>
        </div>
      </div>
      {preview && (
        <div ref={previewRef} tabIndex={-1} className="preview-anchor" aria-label="Preview of the change">
          <AdoptPreviewView preview={preview} stale={stale} />
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        {!preview ? (
          <button type="button" className="btn btn-primary" disabled={busy} onClick={showPreview} data-testid="adopt-preview-button">
            {busy ? 'Loading the preview…' : 'Preview the change'}
          </button>
        ) : (
          <button type="button" className="btn btn-primary btn-start" disabled={busy || !canAdopt(preview)} onClick={apply} data-testid="adopt-apply">
            {busy ? 'Applying…' : adoptLabel(preview, projectName)}
          </button>
        )}
        {onClose && (
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
