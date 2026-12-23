// M18 sections of the settings page.
//
// 1. ModelsSection holds the Vertex model IDs for Opus, Sonnet, and Haiku,
//    the default helper model, and the model guidance (spec sections 6.16
//    item 7 and 6.20 items 7, 8, and 10). These live in ACC's database and
//    apply to new sessions.
// 2. GitHubVolumes shows what the split login volumes hold and fills one
//    volume from ACC's shared login (spec section 6.10, item 1a). The fill
//    previews first in sentences, says that it contacts GitHub, and confirms
//    with the preview's key. A 409 answer shows the new preview and writes
//    nothing (anti-goal 2).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GH_ACCOUNTS, type GhAccount, type GhFillPreview, type GhVolumeStatus, type GhVolumesReport, type ModelSettings, type ModelSettingsView } from '../../shared/accounts';
import { ghVolumesApi, modelsApi } from '../accounts-api';
import { localTime } from '../lib/format';
import {
  canPreviewFill,
  fillConfirmLabel,
  helperModelName,
  holdsText,
  modelChanges,
  modelDraftProblems,
  modelSaveMessage,
  previewFillLabel,
  volumeTag,
} from '../lib/accounts-logic';
import { HttpError } from '../phase3-api';
import { TerminalIcon } from '../components/icons';
import { canSignInVolume } from '../lib/terminal-logic';
import { useTerminal } from '../terminal-store';

type Msg = { text: string; error: boolean } | null;

function Message({ msg, testId }: { msg: Msg; testId?: string }) {
  if (!msg) return null;
  return (
    <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid={testId}>
      {msg.text}
    </p>
  );
}

// ---- Models (spec section 6.20, items 7, 8, and 10) -------------------------------------

const FAMILIES = [
  { key: 'opus', label: 'Opus model ID' },
  { key: 'sonnet', label: 'Sonnet model ID' },
  { key: 'haiku', label: 'Haiku model ID' },
] as const;

export function ModelsSection() {
  const [view, setView] = useState<ModelSettingsView | null>(null);
  const [draft, setDraft] = useState<ModelSettings | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const id = useId();

  const apply = useCallback((v: ModelSettingsView) => {
    setView(v);
    setDraft({ ...v.settings });
  }, []);

  useEffect(() => {
    modelsApi.get().then(apply, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [apply]);

  const problems = draft ? modelDraftProblems(draft) : {};
  const hasProblems = Object.keys(problems).length > 0;

  const save = () => {
    if (!view || !draft) return;
    setTried(true);
    if (hasProblems) {
      setMsg({ text: 'Fix the marked fields first.', error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    modelsApi
      .save(modelChanges(view.settings, draft))
      .then(
        (r) => {
          apply(r);
          setTried(false);
          setMsg({ text: modelSaveMessage(r.changes), error: false });
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  const aliasValue = draft ? draft.subagentModel.trim().toLowerCase() : 'sonnet';
  const customHelper = draft && !['opus', 'sonnet', 'haiku'].includes(aliasValue) ? draft.subagentModel : null;

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="models-section" id="models">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Models</h2>
        <span className="tag">saves at once</span>
      </div>
      <p className="hint">
        ACC passes these Vertex model IDs to every session it starts. The lead agent uses Opus unless a project or task pins another model. Helpers use the
        helper model unless an agent names its own.
      </p>
      <div className="scope-note" id={`${id}-scope`}>
        <p>A change applies to new sessions. A conversation that already runs keeps its models until its Claude process restarts.</p>
        <p>ACC&rsquo;s own calls, such as the indexer and the judge, use the new IDs on their next call.</p>
      </div>
      {!view || !draft ? (
        msg ? null : <p className="muted">Loading the model settings…</p>
      ) : (
        <form
          className="form-grid"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          {FAMILIES.map((f) => {
            const err = tried ? problems[f.key] : undefined;
            return (
              <div className="field" key={f.key}>
                <label htmlFor={`${id}-${f.key}`}>{f.label}</label>
                <input
                  id={`${id}-${f.key}`}
                  className="mono"
                  spellCheck={false}
                  autoComplete="off"
                  value={draft[f.key]}
                  aria-invalid={err ? true : undefined}
                  aria-describedby={`${id}-${f.key}-hint`}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                />
                <span className="hint" id={`${id}-${f.key}-hint`}>
                  {err ?? `Default: ${view.defaults[f.key]}`}
                </span>
              </div>
            );
          })}
          <div className="field">
            <label htmlFor={`${id}-helper`}>Helper model</label>
            <select
              id={`${id}-helper`}
              value={customHelper ?? aliasValue}
              aria-describedby={`${id}-helper-hint`}
              onChange={(e) => setDraft({ ...draft, subagentModel: e.target.value })}
            >
              <option value="opus">Opus</option>
              <option value="sonnet">Sonnet</option>
              <option value="haiku">Haiku</option>
              {customHelper && <option value={customHelper}>{customHelper}</option>}
            </select>
            <span className="hint" id={`${id}-helper-hint`}>
              Default: {helperModelName(view.defaults.subagentModel)}
            </span>
          </div>
          <div className="field form-grid-wide">
            <label htmlFor={`${id}-guide`}>Model guidance for the lead agent</label>
            <textarea
              id={`${id}-guide`}
              rows={6}
              value={draft.modelGuidance}
              placeholder={view.defaultModelGuidance}
              aria-describedby={`${id}-guide-hint`}
              aria-invalid={tried && problems.modelGuidance ? true : undefined}
              onChange={(e) => setDraft({ ...draft, modelGuidance: e.target.value })}
            />
            <span className="hint" id={`${id}-guide-hint`}>
              {tried && problems.modelGuidance
                ? problems.modelGuidance
                : 'ACC adds this text to the lead agent\u2019s system prompt. Leave it empty to use ACC\u2019s default text, which the field shows in grey.'}
            </span>
          </div>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn" disabled={busy} data-testid="models-save">
              Save the model settings
            </button>
            {draft.modelGuidance && (
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setDraft({ ...draft, modelGuidance: '' })}>
                Use ACC&rsquo;s default guidance
              </button>
            )}
          </div>
        </form>
      )}
      <Message msg={msg} testId="models-message" />
    </section>
  );
}

// ---- GitHub login volumes (spec section 6.10, item 1a) -----------------------------------

const ACCOUNT_LABEL: Record<GhAccount, string> = { personal: 'Personal', work: 'Work' };

function VolumeRow({ status, onChanged }: { status: GhVolumeStatus; onChanged: (s: GhVolumeStatus) => void }) {
  const [preview, setPreview] = useState<GhFillPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const tag = volumeTag(status.state);
  const terminal = useTerminal();

  // Sign in to this one volume in a throwaway container instead of a fill (spec section 6.10, item 1a, milestone M21).
  const signInHere = (opener: HTMLElement) =>
    terminal.open(
      { purpose: 'github-volume', id: status.account },
      {
        opener,
        onEnd: () => {
          ghVolumesApi.report().then(
            (r) => {
              const fresh = r.volumes.find((v) => v.account === status.account);
              if (fresh) onChanged(fresh);
            },
            () => {},
          );
        },
      },
    );

  useEffect(() => {
    if (preview) previewRef.current?.focus();
  }, [preview]);

  const close = () => {
    setPreview(null);
    setStale(false);
    // Focus returns to the button that opened the preview.
    requestAnimationFrame(() => openRef.current?.focus());
  };

  const open = () => {
    setBusy(true);
    setMsg(null);
    ghVolumesApi
      .preview(status.account)
      .then(
        (p) => {
          setPreview(p);
          setStale(false);
          onChanged(p.current);
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    ghVolumesApi
      .fill(preview.account, preview.planKey)
      .then(
        (r) => {
          setMsg({ text: r.result.message, error: !r.result.ok });
          onChanged(r.result.status);
          close();
        },
        (e: Error) => {
          if (e instanceof HttpError && e.status === 409) {
            // The volume changed, or the preview has problems. ACC wrote nothing. Show the new plan.
            const fresh = e.preview<GhFillPreview>();
            if (fresh) {
              setPreview(fresh);
              setStale(true);
              onChanged(fresh.current);
              return;
            }
          }
          const result = (e instanceof HttpError ? (e.body?.result as { status?: GhVolumeStatus } | undefined) : undefined)?.status;
          if (result) onChanged(result);
          setMsg({ text: e.message, error: true });
          close();
        },
      )
      .finally(() => setBusy(false));
  };

  return (
    <li className="gh-volume" data-testid={`gh-volume-${status.account}`}>
      <div className="subsection-head">
        <h3 id={`${id}-t`}>
          {ACCOUNT_LABEL[status.account]} <code className="code-inline">{status.volume}</code>
        </h3>
        <span className={`tag tag--${tag.tone}`}>{tag.text}</span>
      </div>
      <dl className="facts">
        <div className="facts-row">
          <dt>Should hold</dt>
          <dd className="mono">{status.expectedLogin || 'No login in the settings'}</dd>
        </div>
        <div className="facts-row">
          <dt>Holds</dt>
          <dd className="mono">{holdsText(status)}</dd>
        </div>
      </dl>
      <p className="hint">{status.message}</p>

      {preview && (
        <div className="change-preview gh-fill-preview" ref={previewRef} tabIndex={-1} aria-labelledby={`${id}-p`} data-testid={`gh-preview-${status.account}`}>
          <div className="subsection-head">
            <h4 id={`${id}-p`}>
              Fill {preview.volume} with {preview.login}
            </h4>
            {preview.contactsGitHub && <span className="tag tag--warn">contacts GitHub</span>}
          </div>
          {stale && (
            <p className="notice" role="status" data-testid={`gh-stale-${status.account}`}>
              The volume changed after you saw the preview, so ACC wrote nothing. This is the new preview. Check it again before you confirm.
            </p>
          )}
          <ol className="preview-actions">
            {preview.actions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ol>
          {preview.problems.length > 0 && (
            <div className="problems" role="alert">
              <h4>Fix this before ACC can fill the volume</h4>
              <ul className="error-list">
                {preview.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          )}
          {preview.warnings.length > 0 && (
            <div className="notice">
              {preview.warnings.map((w) => (
                <p key={w}>{w}</p>
              ))}
            </div>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary btn-start"
              disabled={busy || preview.problems.length > 0}
              onClick={confirm}
              data-testid={`gh-confirm-${status.account}`}
            >
              {busy ? 'Filling…' : fillConfirmLabel(preview)}
            </button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={close}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {!preview && (
        <div className="actions">
          <button
            type="button"
            ref={openRef}
            className="btn btn-sm"
            disabled={busy || !canPreviewFill(status) || !status.expectedLogin}
            onClick={open}
            data-testid={`gh-preview-open-${status.account}`}
          >
            {previewFillLabel(status)}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !canSignInVolume(status)}
            onClick={(e) => signInHere(e.currentTarget)}
            data-testid={`gh-terminal-${status.account}`}
          >
            <TerminalIcon /> Sign in in a terminal
          </button>
        </div>
      )}
      <Message msg={msg} testId={`gh-message-${status.account}`} />
    </li>
  );
}

export function GitHubVolumes() {
  const [report, setReport] = useState<GhVolumesReport | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const load = useCallback((p: Promise<GhVolumesReport>) => {
    setBusy(true);
    return p
      .then(
        (r) => {
          setReport(r);
          setMsg(null);
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  }, []);

  useEffect(() => {
    void load(ghVolumesApi.report());
  }, [load]);

  // While the image builds, check every five seconds.
  const building = report?.image.building ?? false;
  useEffect(() => {
    if (!building) return;
    const t = setInterval(() => {
      ghVolumesApi.report().then(
        (r) => {
          setReport(r);
          if (!r.image.building) void load(ghVolumesApi.check());
        },
        () => {},
      );
    }, 5000);
    return () => clearInterval(t);
  }, [building, load]);

  const replace = (s: GhVolumeStatus) =>
    setReport((r) => (r ? { ...r, volumes: r.volumes.map((v) => (v.account === s.account ? s : v)) } : r));

  const build = () => {
    setBusy(true);
    ghVolumesApi
      .buildImage()
      .then(
        (image) => setReport((r) => (r ? { ...r, image } : r)),
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="subsection" data-testid="gh-volumes" aria-labelledby={`${id}-t`} role="group">
      <div className="subsection-head">
        <h3 id={`${id}-t`}>Login volumes for ACC containers</h3>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void load(ghVolumesApi.check())} data-testid="gh-check">
          Check again
        </button>
      </div>
      <p className="hint">
        An ACC container mounts only its project&rsquo;s login volume. ACC fills each volume from its own shared GitHub login, one account at a time. The
        check reads each volume&rsquo;s hosts.yml in a throwaway container and never reads a token.
        {report && <> Last checked {localTime(report.checkedAt)}.</>}
      </p>
      {report && !report.image.ready && (
        <div className="decision" data-testid="gh-image">
          {report.image.building ? (
            <p role="status">ACC is building the {report.image.tag} image. This takes several minutes, and the page checks again when it is done.</p>
          ) : (
            <>
              <p>
                ACC reads and fills the volumes in throwaway containers from the <code className="code-inline">{report.image.tag}</code> image, and that
                image is not built yet. ACC also builds it the first time it starts an ACC container.
              </p>
              {report.image.error && <p className="error">The last build failed: {report.image.error}</p>}
              <div className="actions">
                <button type="button" className="btn btn-sm" disabled={busy} onClick={build} data-testid="gh-build">
                  Build the {report.image.tag} image
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {!report ? (
        msg ? null : <p className="muted">Checking the login volumes…</p>
      ) : (
        <ul className="gh-volumes">
          {GH_ACCOUNTS.map((a) => {
            const s = report.volumes.find((v) => v.account === a);
            return s ? <VolumeRow key={a} status={s} onChanged={replace} /> : null;
          })}
        </ul>
      )}
      <Message msg={msg} />
    </div>
  );
}
