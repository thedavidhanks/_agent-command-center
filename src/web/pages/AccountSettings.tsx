// The model settings, the default model provider, and the accounts on the
// Settings page.
//
// 1. ModelsSection holds the Vertex model IDs for Opus, Sonnet, and Haiku,
//    the default helper model, and the model guidance (spec sections 6.16
//    item 7 and 6.20 items 7, 8, and 10). These live in ACC's database and
//    apply to new sessions.
// 2. ProviderSection holds the default model provider (spec section 6.14).
// 3. AccountsSection lists every account by kind, and it holds the owner map
//    (Phase 8 spec sections 5 and 6).
import { useCallback, useEffect, useId, useState } from 'react';
import { ACCOUNT_KINDS, KIND_NAMES, type AccountKind } from '../../shared/account-model';
import type { ModelSettings, ModelSettingsView, ProviderSettingsView } from '../../shared/accounts';
import { modelsApi, providerApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { AccountList } from '../components/AccountList';
import { Message, type Msg } from '../components/Message';
import { OwnerMapEditor } from '../components/OwnerMapEditor';
import { groupAccounts, helperModelName, modelChanges, modelDraftProblems, modelSaveMessage } from '../lib/accounts-logic';
import { plural } from '../lib/format';
import { useSetup } from '../setup-store';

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

// ---- Model provider (spec sections 6.14 and 6.16) --------------------------------------

/**
 * The default model provider: every new project, and every project with no
 * own setup, uses it (spec section 6.14, item 2). Dave asked for this on
 * 2026-12-24, and chose Vertex only for now on 2026-12-24 at 03:51 UTC (spec
 * section 6.14, item 4). A value Dave saves here always wins over the
 * private defaults file and ACC's own environment.
 */
export function ProviderSection() {
  const [view, setView] = useState<ProviderSettingsView | null>(null);
  const [draft, setDraft] = useState({ projectId: '', region: '' });
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const { check } = useSetup();
  const id = useId();

  const apply = useCallback((v: ProviderSettingsView) => {
    setView(v);
    setDraft({ projectId: v.projectId, region: v.region });
  }, []);

  useEffect(() => {
    providerApi.get().then(apply, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [apply]);

  const save = () => {
    setBusy(true);
    setMsg(null);
    providerApi
      .save(draft.projectId.trim(), draft.region.trim())
      .then(
        (r) => {
          apply(r);
          setMsg({ text: r.changes.length > 0 ? 'ACC saved the default provider.' : 'Nothing changed.', error: false });
          // A new provider makes the old readiness result stale (Phase 8 spec section 4.3, step 1).
          if (r.changes.length > 0) void check(['provider']);
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="provider-section" id="provider">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Model provider</h2>
        <span className="tag">saves at once</span>
      </div>
      <p className="hint">New projects and projects without their own setup use this provider. Only Vertex is built now.</p>
      {!view ? (
        msg ? null : <p className="muted">Loading the model provider…</p>
      ) : (
        <form
          className="form-grid"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="field">
            <div className="field-label-row">
              <label htmlFor={`${id}-pid`}>Vertex project ID</label>
              {view.isPlaceholder && <span className="tag tag--warn">placeholder</span>}
            </div>
            <input
              id={`${id}-pid`}
              className="mono"
              spellCheck={false}
              autoComplete="off"
              value={draft.projectId}
              aria-describedby={`${id}-pid-hint`}
              onChange={(e) => setDraft({ ...draft, projectId: e.target.value })}
            />
            {/* The fallback this field would use is the ship-time placeholder itself.
                view.isPlaceholder already carries the same detection ACC uses
                everywhere else (isPlaceholderVertexProject). A saved real project ID
                therefore hides this hint. The hint no longer names the
                placeholder as if it were a real default (spec section 6.14,
                item 2). */}
            <span className="hint" id={`${id}-pid-hint`}>
              {view.isPlaceholder ? 'This is still the placeholder. Sessions on it will fail.' : null}
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${id}-reg`}>Region</label>
            <input
              id={`${id}-reg`}
              className="mono"
              spellCheck={false}
              autoComplete="off"
              value={draft.region}
              aria-describedby={`${id}-reg-hint`}
              onChange={(e) => setDraft({ ...draft, region: e.target.value })}
            />
            <span className="hint" id={`${id}-reg-hint`}>
              Default: global
            </span>
          </div>
          <div className="scope-note form-grid-wide" id={`${id}-scope`}>
            <p>A change applies to new sessions. A conversation that already runs keeps its provider until its Claude process restarts.</p>
            <p>A project with its own setup keeps it. A project that ACC created keeps its own Vertex project too. It already names that project in its own Claude settings.</p>
            <p>ACC rebuilds each idle ACC container with the new values.</p>
            <p>ACC&rsquo;s own calls, such as the indexer and the judge, still use the Vertex project from ACC&rsquo;s own container.</p>
          </div>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn" disabled={busy} data-testid="provider-save">
              Save the provider
            </button>
          </div>
        </form>
      )}
      <Message msg={msg} testId="provider-message" />
    </section>
  );
}

// ---- Accounts (Phase 8 spec sections 5 and 6) ---------------------------------------------

const KIND_HINT: Record<AccountKind, string> = {
  github: 'An ACC container mounts only its own project\u2019s login volume, so no project can use another account\u2019s login.',
  bitbucket: 'ACC creates repos through the Bitbucket API and clones and pushes over https with the account\u2019s token.',
  nas: 'A project can use a bare repo on the NAS as its remote. ACC signs in over SSH with a key of its own for each account.',
  asana: 'ACC only reads Asana, so the task start form can list your open tasks. Each account uses one workspace.',
};

export function AccountsSection() {
  const { accounts, reload } = useAccounts();
  const id = useId();
  // The number of projects on each account may have changed since the page loaded.
  useEffect(() => void reload(), [reload]);
  const groups = groupAccounts(accounts ?? []);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="accounts-section" id="accounts">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Accounts</h2>
      </div>
      <p className="hint">
        Add as many accounts of each kind as you like. A label is only a name for you, such as Volunteer. Each project picks one version control
        account and one Asana account.
      </p>
      {ACCOUNT_KINDS.map((kind) => (
        <div className="subsection" key={kind} role="group" aria-labelledby={`${id}-${kind}`}>
          <div className="subsection-head">
            <h3 id={`${id}-${kind}`}>{KIND_NAMES[kind]}</h3>
            <span className="panel-sub">{accounts ? plural(groups.find((g) => g.kind === kind)!.accounts.length, 'account') : ''}</span>
          </div>
          <p className="hint">{KIND_HINT[kind]}</p>
          <AccountList kind={kind} level={4} />
        </div>
      ))}
      <div className="subsection" role="group" aria-labelledby={`${id}-map`}>
        <h3 id={`${id}-map`}>Owner map</h3>
        <OwnerMapEditor />
      </div>
    </section>
  );
}
