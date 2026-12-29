// The project settings page (spec sections 6.12 items 4 and 5, 6.16 item 4,
// and 6.7 item 19). The left column shows what the project's files set up:
// plugins, skills, agents, MCP servers, permissions, and CLAUDE.md. Dave
// gathers file changes into one draft, previews the unified diffs, and applies
// them with the preview's plan key (CLAUDE.md rule 2). The right column holds
// settings that live only in ACC's database. Those save at once and say what
// changed.
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { CatalogItem, PermissionBundle } from '../../shared/catalog';
import type {
  FieldChange,
  ProductionTarget,
  ProjectSettingsView,
  SettingsChangePreview,
  SettingsFileChange,
} from '../../shared/creation';
import type { Project } from '../../shared/types';
import { accountsApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { subscribeEvents } from '../api';
import { AccountPicker } from '../components/AccountPicker';
import { AccountTag } from '../components/AccountTag';
import { CopyButton } from '../components/CopyButton';
import { accountNameById, remoteKindOf } from '../lib/accounts-logic';
import { localTime, plural } from '../lib/format';
import {
  applyLabel,
  creationChoices,
  describeFieldChanges,
  inChange,
  isEmptyChange,
  toggleInChange,
  withClaudeMd,
} from '../lib/phase3-logic';
import { catalogApi, HttpError, settingsApi, type ProviderInput } from '../phase3-api';
import { ProviderField } from '../components/ProviderField';
import { choiceToPin, pinLabel, pinToChoice, type ModelChoice } from '../lib/runtime-logic';
import { reviewApi, type ProjectAgentFull } from '../review-api';
import { Link } from '../router';
import { runtimeApi } from '../runtime-api';
import { tasksApi } from '../tasks-api';
import { DiffView } from './TaskPage';
import { EffectiveSetupPanel } from '../components/EffectiveSetup';
import { DescriptionSection } from '../components/ProjectEdits';
import { RuntimeChoiceSection } from '../components/RuntimeChoice';
import { projectPlace } from '../lib/project-place';

type Saved = { text: string[]; error: boolean } | null;

function SavedNote({ saved }: { saved: Saved }) {
  if (!saved) return null;
  return (
    <div role={saved.error ? 'alert' : 'status'} className={saved.error ? 'error' : 'saved-note'} data-testid="saved-note">
      {saved.text.map((t) => (
        <p key={t}>{t}</p>
      ))}
    </div>
  );
}

/** Runs a database-only save and turns its `changes` into sentences. */
function useSave(onDone: () => void) {
  const [saved, setSaved] = useState<Saved>(null);
  const [busy, setBusy] = useState(false);
  const run = (p: Promise<{ changes: FieldChange[] }>) => {
    setBusy(true);
    p.then(
      (r) => {
        setSaved({ text: describeFieldChanges(r.changes), error: false });
        onDone();
      },
      (e: Error) => setSaved({ text: [e.message], error: true }),
    ).finally(() => setBusy(false));
  };
  return { saved, busy, run };
}

// ---- File sections ----------------------------------------------------------------

interface DraftProps {
  view: ProjectSettingsView;
  change: SettingsFileChange;
  setChange: (c: SettingsFileChange) => void;
  approved: { plugins: CatalogItem[]; mcpServers: CatalogItem[] };
  bundles: PermissionBundle[];
}

function PluginsSection({ view, change, setChange, approved }: DraftProps) {
  const [pick, setPick] = useState('');
  const id = useId();
  const installed = new Set(view.plugins.map((p) => p.key));
  const addable = approved.plugins.filter((p) => !installed.has(p.key));
  const adding = (change.enablePlugins ?? []).filter((k) => !installed.has(k));
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="plugins-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Plugins, skills, and agents</h2>
        <span className="panel-sub">
          <code className="code-inline">.claude/settings.json</code>
        </span>
      </div>
      {view.plugins.length === 0 ? (
        <p className="hint">The settings file turns on no plugins.</p>
      ) : (
        <ul className="setting-list">
          {view.plugins.map((p) => {
            const field = p.enabled ? 'disablePlugins' : 'enablePlugins';
            const marked = inChange(change, field, p.key);
            return (
              <li key={p.key} className={`setting-row${marked ? ' is-marked' : ''}`}>
                <div className="setting-main">
                  <span className="setting-name">{p.key}</span>
                  <span className="strip-meta">
                    <span className={`tag tag--${p.enabled ? 'ok' : 'neutral'}`}>{p.enabled ? 'On' : 'Off'}</span>
                    {p.reviewState && <span className={`state-tag state-tag--${p.reviewState}`}>{p.reviewState}</span>}
                    {p.catalogId === null && <span className="tag tag--warn">not in the catalog</span>}
                  </span>
                  {(p.skills.length > 0 || p.agents.length > 0) && (
                    <span className="hint">
                      {p.skills.length > 0 && `Skills: ${p.skills.join(', ')}.`} {p.agents.length > 0 && `Agents: ${p.agents.join(', ')}.`}
                    </span>
                  )}
                </div>
                <label className="choice mark-choice">
                  <input
                    type="checkbox"
                    checked={marked}
                    onChange={() => setChange(toggleInChange(change, field, p.key))}
                    aria-label={`${p.enabled ? 'Turn off' : 'Turn on'} ${p.key}`}
                  />
                  <span aria-hidden="true">{p.enabled ? 'Turn off' : 'Turn on'}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {adding.length > 0 && (
        <ul className="setting-list">
          {adding.map((k) => (
            <li key={k} className="setting-row is-marked">
              <div className="setting-main">
                <span className="setting-name">{k}</span>
                <span className="hint">The change turns on this approved plugin.</span>
              </div>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setChange(toggleInChange(change, 'enablePlugins', k))}>
                Drop from the change
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-add">
        <label htmlFor={`${id}-add`} className="visually-hidden">
          Approved plugin to turn on
        </label>
        <select id={`${id}-add`} value={pick} onChange={(e) => setPick(e.target.value)} disabled={addable.length === 0}>
          <option value="">{addable.length ? 'Pick an approved plugin' : 'Every approved plugin is listed already'}</option>
          {addable.map((p) => (
            <option key={p.key} value={p.key} disabled={adding.includes(p.key)}>
              {p.key}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!pick}
          onClick={() => {
            if (!inChange(change, 'enablePlugins', pick)) setChange(toggleInChange(change, 'enablePlugins', pick));
            setPick('');
          }}
        >
          Add to the change
        </button>
      </div>
      {(view.projectSkills.length > 0 || view.projectAgents.length > 0) && (
        <dl className="facts">
          {view.projectSkills.length > 0 && (
            <div className="facts-row">
              <dt>Project skills</dt>
              <dd>{view.projectSkills.join(', ')}</dd>
            </div>
          )}
          {view.projectAgents.length > 0 && (
            <div className="facts-row">
              <dt>Project agents</dt>
              <dd>{view.projectAgents.join(', ')}</dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}

function McpSection({ view, change, setChange, approved }: DraftProps) {
  const [pick, setPick] = useState('');
  const id = useId();
  const names = new Set(view.mcpServers.map((m) => m.name));
  const addable = approved.mcpServers.filter((m) => !names.has(m.name));
  const adding = change.addMcpServers ?? [];
  return (
    <section className="panel" aria-labelledby={`${id}-t`}>
      <div className="panel-head">
        <h2 id={`${id}-t`}>MCP servers</h2>
        <span className="panel-sub">
          <code className="code-inline">.mcp.json</code> and plugins
        </span>
      </div>
      {view.mcpServers.length === 0 ? (
        <p className="hint">The project has no MCP servers.</p>
      ) : (
        <ul className="setting-list">
          {view.mcpServers.map((m) => {
            const marked = m.source === '.mcp.json' && inChange(change, 'removeMcpServers', m.name);
            return (
              <li key={`${m.source}-${m.name}`} className={`setting-row${marked ? ' is-marked' : ''}`}>
                <div className="setting-main">
                  <span className="setting-name">{m.name}</span>
                  <span className="hint">{m.source === 'plugin' ? `From the plugin ${m.plugin}.` : 'From .mcp.json.'}</span>
                </div>
                {m.source === '.mcp.json' && (
                  <label className="choice mark-choice">
                    <input
                      type="checkbox"
                      checked={marked}
                      onChange={() => setChange(toggleInChange(change, 'removeMcpServers', m.name))}
                      aria-label={`Remove ${m.name}`}
                    />
                    <span aria-hidden="true">Remove</span>
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {adding.length > 0 && (
        <ul className="setting-list">
          {adding.map((k) => (
            <li key={k} className="setting-row is-marked">
              <div className="setting-main">
                <span className="setting-name">{approved.mcpServers.find((m) => m.key === k)?.name ?? k}</span>
                <span className="hint">The change adds this approved server to .mcp.json.</span>
              </div>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setChange(toggleInChange(change, 'addMcpServers', k))}>
                Drop from the change
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-add">
        <label htmlFor={`${id}-add`} className="visually-hidden">
          Approved MCP server to add
        </label>
        <select id={`${id}-add`} value={pick} onChange={(e) => setPick(e.target.value)} disabled={addable.length === 0}>
          <option value="">{addable.length ? 'Pick an approved MCP server' : 'No other approved MCP server'}</option>
          {addable.map((m) => (
            <option key={m.key} value={m.key} disabled={adding.includes(m.key)}>
              {m.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!pick}
          onClick={() => {
            if (!inChange(change, 'addMcpServers', pick)) setChange(toggleInChange(change, 'addMcpServers', pick));
            setPick('');
          }}
        >
          Add to the change
        </button>
      </div>
    </section>
  );
}

function RuleRows({ rules, field, change, setChange }: { rules: string[]; field: 'removeAllow' | 'removeDeny'; change: SettingsFileChange; setChange: (c: SettingsFileChange) => void }) {
  if (rules.length === 0) return <p className="hint">None.</p>;
  return (
    <ul className="rule-rows">
      {rules.map((r) => {
        const marked = inChange(change, field, r);
        return (
          <li key={r} className={marked ? 'is-marked' : undefined}>
            <code className="code-inline">{r}</code>
            <label className="choice mark-choice">
              <input type="checkbox" checked={marked} onChange={() => setChange(toggleInChange(change, field, r))} aria-label={`Remove ${r}`} />
              <span aria-hidden="true">Remove</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

function PermissionsSection({ view, change, setChange, bundles }: DraftProps) {
  const [behavior, setBehavior] = useState<'allow' | 'deny'>('allow');
  const [rule, setRule] = useState('');
  const [bundle, setBundle] = useState('');
  const id = useId();
  const local = view.files.settingsLocal;
  const added = [...(change.addAllow ?? []).map((r) => ['allow', r] as const), ...(change.addDeny ?? []).map((r) => ['deny', r] as const)];
  return (
    <section className="panel" aria-labelledby={`${id}-t`}>
      <div className="panel-head">
        <h2 id={`${id}-t`}>Permissions</h2>
        <span className="panel-sub">
          {view.permissions.defaultMode ? `Default mode ${view.permissions.defaultMode}` : 'No default mode set'}
        </span>
      </div>
      <div className="perm-grid">
        <div>
          <h3 className="rules-title">Allow</h3>
          <RuleRows rules={view.permissions.allow} field="removeAllow" change={change} setChange={setChange} />
        </div>
        <div>
          <h3 className="rules-title">Deny</h3>
          <RuleRows rules={view.permissions.deny} field="removeDeny" change={change} setChange={setChange} />
        </div>
        {view.permissions.ask.length > 0 && (
          <div>
            <h3 className="rules-title">Ask</h3>
            <ul className="rule-rows">
              {view.permissions.ask.map((r) => (
                <li key={r}>
                  <code className="code-inline">{r}</code>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {added.length > 0 && (
        <ul className="setting-list">
          {added.map(([b, r]) => (
            <li key={`${b}-${r}`} className="setting-row is-marked">
              <div className="setting-main">
                <span>
                  The change adds the {b} rule <code className="code-inline">{r}</code>.
                </span>
              </div>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setChange(toggleInChange(change, b === 'allow' ? 'addAllow' : 'addDeny', r))}>
                Drop from the change
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="inline-add"
        onSubmit={(e) => {
          e.preventDefault();
          const r = rule.trim();
          if (!r) return;
          const field = behavior === 'allow' ? 'addAllow' : 'addDeny';
          if (!inChange(change, field, r)) setChange(toggleInChange(change, field, r));
          setRule('');
        }}
      >
        <label htmlFor={`${id}-beh`} className="visually-hidden">
          Rule list
        </label>
        <select id={`${id}-beh`} value={behavior} onChange={(e) => setBehavior(e.target.value as 'allow' | 'deny')} className="narrow">
          <option value="allow">Allow</option>
          <option value="deny">Deny</option>
        </select>
        <label htmlFor={`${id}-rule`} className="visually-hidden">
          Permission rule for the settings file
        </label>
        <input id={`${id}-rule`} className="mono" value={rule} onChange={(e) => setRule(e.target.value)} placeholder="Bash(npm test:*)" spellCheck={false} />
        <button type="submit" className="btn btn-sm" disabled={!rule.trim()}>
          Add to the change
        </button>
      </form>
      <div className="inline-add">
        <label htmlFor={`${id}-bun`} className="visually-hidden">
          Bundle to merge
        </label>
        <select id={`${id}-bun`} value={bundle} onChange={(e) => setBundle(e.target.value)}>
          <option value="">Merge a permission bundle</option>
          {bundles.map((b) => (
            <option key={b.id} value={b.name} disabled={inChange(change, 'addBundles', b.name)}>
              {b.name} ({b.allow.length} allow, {b.deny.length} deny)
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!bundle}
          onClick={() => {
            if (!inChange(change, 'addBundles', bundle)) setChange(toggleInChange(change, 'addBundles', bundle));
            setBundle('');
          }}
        >
          Add to the change
        </button>
      </div>
      {(change.addBundles ?? []).length > 0 && (
        <p className="hint">
          The change merges {(change.addBundles ?? []).join(', ')}.{' '}
          <button type="button" className="link" onClick={() => setChange({ ...change, addBundles: undefined })}>
            Drop the bundles
          </button>
        </p>
      )}
      <details className="more">
        <summary>
          <code className="code-inline">.claude/settings.local.json</code> {local.exists ? '(read-only)' : '(none)'}
        </summary>
        <p className="hint">ACC never changes this file. It holds Dave's own local rules.</p>
        {local.exists && <pre className="code-block">{local.error ?? JSON.stringify(local.json, null, 2)}</pre>}
      </details>
    </section>
  );
}

function ClaudeMdSection({ view, change, setChange }: DraftProps) {
  const id = useId();
  const current = view.files.claudeMd.content;
  const value = change.claudeMd ?? current ?? '';
  return (
    <section className="panel" aria-labelledby={`${id}-t`}>
      <div className="panel-head">
        <h2 id={`${id}-t`}>CLAUDE.md</h2>
        <span className="panel-sub">{view.files.claudeMd.exists ? 'The repo file' : 'The file does not exist yet'}</span>
        {change.claudeMd !== undefined && (
          <div className="panel-tools">
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setChange(withClaudeMd(change, current ?? '', current))}>
              Undo the edits
            </button>
          </div>
        )}
      </div>
      <label htmlFor={`${id}-md`} className="visually-hidden">
        CLAUDE.md text
      </label>
      <textarea id={`${id}-md`} className="mono claude-md" rows={10} value={value} onChange={(e) => setChange(withClaudeMd(change, e.target.value, current))} spellCheck={false} />
      <p className="hint">An edit here changes the repo file after you preview and apply it. A task's worktree sees it only after you commit it.</p>
    </section>
  );
}

function ChangePanel({
  projectId,
  change,
  onApplied,
  onDiscard,
  anchor,
  preview,
  setPreview,
}: {
  projectId: number;
  change: SettingsFileChange;
  onApplied: (written: string[]) => void;
  onDiscard: () => void;
  anchor: RefObject<HTMLElement | null>;
  preview: SettingsChangePreview | null;
  setPreview: (p: SettingsChangePreview | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const id = useId();
  const empty = isEmptyChange(change);

  const apply = () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    settingsApi.apply(projectId, change, preview.planKey).then(
      (r) => {
        setStale(false);
        onApplied(r.written);
      },
      (e: HttpError) => {
        const fresh = e instanceof HttpError ? e.preview<SettingsChangePreview>() : null;
        if (fresh) {
          setPreview(fresh);
          setStale(true);
        }
        setError(e.message);
      },
    ).finally(() => setBusy(false));
  };

  return (
    <section className="panel change-panel" aria-labelledby={`${id}-t`} ref={anchor as RefObject<HTMLElement>} tabIndex={-1} data-testid="change-panel">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Preview and apply the file change</h2>
      </div>
      {!preview ? (
        <p className="hint">{empty ? 'Pick changes in the sections above. ACC writes nothing until you apply a preview.' : 'Press Preview the change to see the diffs.'}</p>
      ) : (
        <div className="change-preview" data-testid="settings-preview">
          {stale && (
            <p className="notice" role="status" data-testid="stale-plan">
              A file changed after you saw the preview, so ACC wrote nothing. This is the new preview. Check it again before you apply.
            </p>
          )}
          <ol className="preview-actions">
            {preview.description.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ol>
          {preview.warnings.length > 0 && (
            <ul className="notice plain-list">
              {preview.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {preview.problems.length > 0 && (
            <ul className="error-list" role="alert">
              {preview.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {preview.files.map((f) => (
            <div key={f.path} className="file-change">
              <h3 className="file-title">
                <code className="code-inline">{f.path}</code> {f.existed ? 'changes' : 'is new'}
              </h3>
              <DiffView diff={{ diff: f.diff, truncated: false }} />
            </div>
          ))}
          {preview.files.length === 0 && <p className="hint">The change leaves every file as it is.</p>}
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        {preview && (
          <button
            type="button"
            className="btn btn-primary btn-start"
            onClick={apply}
            disabled={busy || preview.problems.length > 0 || preview.files.length === 0}
            data-testid="apply-change"
          >
            {busy ? 'Writing…' : applyLabel(preview.files.map((f) => f.path))}
          </button>
        )}
        {!empty && (
          <button type="button" className="btn btn-quiet" onClick={onDiscard}>
            Discard the change
          </button>
        )}
      </div>
    </section>
  );
}

// ---- Database-only sections ----------------------------------------------------

/**
 * Describes what ACC detected in the project's own dev container and Claude
 * settings files, for the "own setup" choice (spec section 6.14, item 3).
 */
function ownSetupHint(view: ProjectSettingsView): string {
  const base = "ACC uses the provider that the project's dev container or Claude settings name. A project that names none uses the default provider.";
  const own = view.ownProvider;
  if (!own) return `${base} ACC can't show what it would detect yet. It can't read this project's files from outside its own container.`;
  if (!own.named) return `${base} ACC found no provider named in this project's own Claude settings.`;
  const names = Object.keys(own.env);
  if (names.length === 0 && own.nonVertex) return `${base} ACC found a provider that it does not build yet named in this project's own Claude settings.`;
  return `${base} ACC found ${names.join(', ')} named in this project's own Claude settings.`;
}

/** The project's two accounts (Phase 8 spec section 5.4). They live in ACC's database, and a new conversation uses them. */
function ProjectAccounts({ project, remoteUrl, onSaved }: { project: Project; remoteUrl: string | null; onSaved: (p: Project) => void }) {
  const { accounts, reload } = useAccounts();
  const [vc, setVc] = useState(project.vcAccountId);
  const [asana, setAsana] = useState(project.asanaAccountId);
  const [saved, setSaved] = useState<Saved>(null);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // The warning on the project page links here, so the picker takes focus once the accounts are loaded.
  useEffect(() => {
    if (accounts === null || location.hash !== '#accounts') return;
    const select = root.current?.querySelector('select');
    select?.scrollIntoView({ block: 'center' });
    select?.focus({ preventScroll: true });
  }, [accounts === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = vc !== project.vcAccountId || asana !== project.asanaAccountId;

  const save = () => {
    setBusy(true);
    setSaved(null);
    accountsApi
      .setForProject(project.id, {
        ...(vc !== project.vcAccountId ? { vcAccountId: vc } : {}),
        ...(asana !== project.asanaAccountId ? { asanaAccountId: asana } : {}),
      })
      .then(
        (p) => {
          onSaved(p);
          void reload();
          setSaved({
            text: [
              `This project now uses ${accountNameById(accounts, p.vcAccountId) ?? 'no version control account'} and ${accountNameById(accounts, p.asanaAccountId) ?? 'no Asana account'}.`,
              'New conversations use the change.',
            ],
            error: false,
          });
        },
        (e: Error) => setSaved({ text: [e.message], error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="account-list" data-testid="project-accounts" ref={root}>
      <AccountPicker
        group="vc"
        value={vc}
        onChange={setVc}
        remote={remoteKindOf(remoteUrl, accounts ?? [])}
        problem={vc === project.vcAccountId ? project.accountProblem : null}
      />
      <AccountPicker group="asana" value={asana} onChange={setAsana} />
      <div className="actions">
        <button type="button" className="btn btn-sm" disabled={busy || !changed} onClick={save}>
          Save the accounts
        </button>
      </div>
      <SavedNote saved={saved} />
    </div>
  );
}

function AccountSection({ view, project, onProject, onSaved }: { view: ProjectSettingsView; project: Project | null; onProject: (p: Project) => void; onSaved: () => void }) {
  const [kind, setKind] = useState<'own' | 'default' | 'vertex'>(view.provider.kind);
  const [prov, setProv] = useState({
    projectId: view.provider.env.ANTHROPIC_VERTEX_PROJECT_ID ?? '',
    region: view.provider.env.CLOUD_ML_REGION ?? '',
    model: view.provider.model ?? '',
  });
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const leadInitial = pinToChoice(view.leadModel, choices);
  const [leadSelect, setLeadSelect] = useState(leadInitial.select);
  const [leadOther, setLeadOther] = useState(leadInitial.other);
  const provider = useSave(onSaved);
  const leadModel = useSave(onSaved);
  const phoneAlerts = useSave(onSaved);
  const id = useId();

  useEffect(() => {
    runtimeApi.modelChoices().then(
      (cs) => {
        setChoices(cs);
        const c = pinToChoice(view.leadModel, cs);
        setLeadSelect(c.select);
        setLeadOther(c.other);
      },
      () => setChoices([]),
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const saveProvider = () => {
    const input: ProviderInput =
      kind === 'vertex'
        ? { kind: 'vertex', projectId: prov.projectId.trim() || null, region: prov.region.trim() || null, model: prov.model.trim() || null }
        : { kind };
    provider.run(settingsApi.setProvider(view.projectId, input));
  };

  const nextLeadModel = choiceToPin(leadSelect, leadOther);
  const saveLeadModel = () => leadModel.run(settingsApi.setLeadModel(view.projectId, nextLeadModel));

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="account-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Accounts, provider, and remote</h2>
        <span className="tag">saves at once</span>
      </div>
      <dl className="facts">
        <div className="facts-row">
          <dt>Remote</dt>
          <dd>{view.remote ? <code className="code-inline">{view.remote}</code> : 'No remote'}</dd>
        </div>
        {view.creation && (
          <div className="facts-row">
            <dt>Created by ACC</dt>
            <dd>
              {localTime(view.creation.createdAt)} with a {view.creation.remoteKind === 'nas' ? 'NAS' : view.creation.remoteKind === 'bitbucket' ? 'Bitbucket' : 'GitHub'} remote ({view.creation.status})
            </dd>
          </div>
        )}
      </dl>
      {project && <ProjectAccounts project={project} remoteUrl={view.remote} onSaved={onProject} />}

      <div className="subsection">
        <h3>Model provider</h3>
        <ProviderField
          name={`${id}-prov`}
          legendHidden
          value={{ kind, projectId: prov.projectId, region: prov.region, model: prov.model }}
          onChange={(next) => {
            setKind(next.kind);
            setProv({ projectId: next.projectId, region: next.region, model: next.model });
          }}
          hints={{
            own: ownSetupHint(view),
            default: `ACC uses Vertex project ${view.defaultProvider.projectId} in region ${view.defaultProvider.region}. This choice wins over the project\u2019s own files.`,
            vertex: "ACC uses the Vertex project, region, and model below. This choice wins over the project\u2019s own files.",
          }}
        />
        <div className="actions">
          <button type="button" className="btn btn-sm" onClick={saveProvider} disabled={provider.busy}>
            Save the provider
          </button>
        </div>
        <SavedNote saved={provider.saved} />
      </div>

      <div className="subsection">
        <h3>Lead model</h3>
        <div className="field">
          <label htmlFor={`${id}-lead`}>Lead model</label>
          <select id={`${id}-lead`} value={leadSelect} onChange={(e) => setLeadSelect(e.target.value)} className="narrow" aria-describedby={`${id}-lead-hint`}>
            <option value="">Use the default</option>
            {choices.map((c) => (
              <option key={c.alias} value={c.alias}>
                {c.label} ({c.model})
              </option>
            ))}
            <option value="other">Another model ID…</option>
          </select>
          {leadSelect === 'other' && (
            <>
              <label htmlFor={`${id}-lead-other`} className="visually-hidden">
                Model ID
              </label>
              <input
                id={`${id}-lead-other`}
                className="mono"
                value={leadOther}
                onChange={(e) => setLeadOther(e.target.value)}
                placeholder="claude-opus-5-5"
                maxLength={100}
              />
            </>
          )}
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={saveLeadModel}
            disabled={leadModel.busy || (leadSelect === 'other' && !leadOther.trim()) || nextLeadModel === view.leadModel}
          >
            Save the lead model
          </button>
        </div>
        <p className="hint" id={`${id}-lead-hint`}>
          Conversations in this project use the lead model unless a task has its own model pin, which wins. Currently{' '}
          {view.leadModel ? pinLabel(view.leadModel, choices) : 'the default'}.
        </p>
        <SavedNote saved={leadModel.saved} />
      </div>

      <div className="subsection" data-testid="phone-alerts-section">
        <h3>Phone alerts</h3>
        <label className="choice">
          <input
            type="checkbox"
            checked={view.phoneAlertsEnabled}
            onChange={(e) => phoneAlerts.run(settingsApi.setPhoneAlerts(view.projectId, e.target.checked))}
            disabled={phoneAlerts.busy}
          />
          <span>Push this project's alerts to my phone</span>
        </label>
        <p className="hint">ACC pushes a project's alert to your phone only when this and the global phone push switch on the Settings page are both on.</p>
        <SavedNote saved={phoneAlerts.saved} />
      </div>
    </section>
  );
}

function RulesSection({ view, onSaved }: { view: ProjectSettingsView; onSaved: () => void }) {
  const [text, setText] = useState('');
  const save = useSave(() => {
    setText('');
    onSaved();
  });
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="rules-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>ACC project rules</h2>
        <span className="panel-sub">{plural(view.rules.length, 'rule')}</span>
      </div>
      <div className="scope-note" id={`${id}-scope`}>
        <p>ACC adds these rules to the system prompt of every ACC session in this project, in every worktree. They live in ACC's database, not in the repo.</p>
        <p>Sessions that you start in VS Code don't see them, and neither do conversations that you hand to VS Code. To make a rule reach VS Code, copy it into the repo's CLAUDE.md yourself.</p>
      </div>
      {view.rules.length === 0 ? (
        <p className="hint">No project rules yet.</p>
      ) : (
        <ul className="setting-list">
          {view.rules.map((r) => (
            <li key={r.id} className={`setting-row${r.enabled ? '' : ' is-off'}`} data-testid="project-rule">
              <label className="choice">
                <input
                  type="checkbox"
                  checked={r.enabled}
                  onChange={() => save.run(settingsApi.updateRule(view.projectId, r.id, { enabled: !r.enabled }))}
                  aria-label={`${r.enabled ? 'Turn off' : 'Turn on'} the rule: ${r.text}`}
                />
                <span className="rule-text">{r.text}</span>
              </label>
              <div className="row-tools">
                {r.source === 'finding' && <span className="tag">from a finding</span>}
                <CopyButton text={r.text} what="the rule" />
                <button type="button" className="btn btn-sm btn-quiet" onClick={() => save.run(settingsApi.deleteRule(view.projectId, r.id))} aria-label={`Delete the rule: ${r.text}`}>
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <form
        className="field"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) save.run(settingsApi.addRule(view.projectId, text.trim()));
        }}
      >
        <label htmlFor={`${id}-new`}>New rule</label>
        <textarea id={`${id}-new`} rows={2} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} aria-describedby={`${id}-scope`} />
        <div className="actions">
          <button type="submit" className="btn btn-sm" disabled={save.busy || !text.trim()}>
            Add the rule
          </button>
        </div>
      </form>
      <SavedNote saved={save.saved} />
    </section>
  );
}

function PermissionRulesSection({ view, onSaved }: { view: ProjectSettingsView; onSaved: () => void }) {
  const [behavior, setBehavior] = useState<'allow' | 'deny'>('allow');
  const [rule, setRule] = useState('');
  const save = useSave(() => {
    setRule('');
    onSaved();
  });
  const id = useId();
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="permission-rules-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Project permission rules</h2>
        <span className="panel-sub">{plural(view.permissionRules.length, 'rule')}</span>
      </div>
      <p className="hint">ACC passes these rules to every ACC session in the project. "Allow always" on a prompt adds one here. The repo's files stay unchanged.</p>
      {view.permissionRules.length > 0 && (
        <ul className="setting-list">
          {view.permissionRules.map((r) => (
            <li key={r.id} className="setting-row">
              <div className="setting-main">
                <span>
                  <span className={`tag tag--${r.behavior === 'allow' ? 'ok' : 'danger'}`}>{r.behavior}</span> <code className="code-inline">{r.rule}</code>
                </span>
                <span className="hint">From {r.source === 'prompt' ? 'a prompt' : r.source === 'dave' ? 'you' : `a ${r.source}`}, {localTime(r.createdAt)}.</span>
              </div>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => save.run(settingsApi.deletePermissionRule(view.projectId, r.id))} aria-label={`Delete the ${r.behavior} rule ${r.rule}`}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="inline-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (rule.trim()) save.run(settingsApi.addPermissionRule(view.projectId, behavior, rule.trim()));
        }}
      >
        <label htmlFor={`${id}-beh`} className="visually-hidden">
          Behavior
        </label>
        <select id={`${id}-beh`} value={behavior} onChange={(e) => setBehavior(e.target.value as 'allow' | 'deny')} className="narrow">
          <option value="allow">Allow</option>
          <option value="deny">Deny</option>
        </select>
        <label htmlFor={`${id}-rule`} className="visually-hidden">
          ACC permission rule
        </label>
        <input id={`${id}-rule`} className="mono" value={rule} onChange={(e) => setRule(e.target.value)} placeholder="Bash(npm run lint:*)" spellCheck={false} maxLength={500} />
        <button type="submit" className="btn btn-sm" disabled={save.busy || !rule.trim()}>
          Add the rule
        </button>
      </form>
      <SavedNote saved={save.saved} />
    </section>
  );
}

/**
 * ACC project agents and skills (spec section 6.19, item 13.3). They live in
 * ACC's database, so they save at once. ACC passes the agents to every ACC
 * session in the project. Adding one with an existing name replaces it.
 */
function AgentsSection({ projectId }: { projectId: number }) {
  const [agents, setAgents] = useState<ProjectAgentFull[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ kind: 'agent' as 'agent' | 'skill', name: '', description: '', prompt: '', tools: '', model: '' });
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<Saved>(null);
  const id = useId();
  const load = useCallback(() => {
    reviewApi.agents(projectId).then(setAgents, (e: Error) => setError(e.message));
  }, [projectId]);
  useEffect(load, [load]);

  const replaces = agents?.find((a) => a.kind === draft.kind && a.name === draft.name.trim()) ?? null;
  const ready = draft.name.trim() && draft.description.trim() && draft.prompt.trim();

  const add = () => {
    if (!ready) return;
    const tools = draft.tools
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    setBusy(true);
    reviewApi
      .saveAgent(projectId, {
        kind: draft.kind,
        name: draft.name.trim(),
        description: draft.description.trim(),
        prompt: draft.prompt.trim(),
        ...(tools.length ? { tools } : {}),
        ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      })
      .then(
        (a) => {
          setSaved({ text: [`ACC ${replaces ? 'replaced' : 'added'} the project ${a.kind} ${a.name}. The next ACC session in this project gets it.`], error: false });
          setDraft({ kind: draft.kind, name: '', description: '', prompt: '', tools: '', model: '' });
          setAdding(false);
          load();
        },
        (e: Error) => setSaved({ text: [e.message], error: true }),
      )
      .finally(() => setBusy(false));
  };

  const remove = (a: ProjectAgentFull) => {
    setBusy(true);
    reviewApi
      .deleteAgent(projectId, a.id)
      .then(
        () => {
          setSaved({ text: [`ACC deleted the project ${a.kind} ${a.name}. Later ACC sessions in this project no longer get it.`], error: false });
          load();
        },
        (e: Error) => setSaved({ text: [e.message], error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="agents-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>ACC project agents and skills</h2>
        {agents && <span className="panel-sub">{plural(agents.length, 'item')}</span>}
        <span className="tag">saves at once</span>
      </div>
      <p className="hint">ACC passes these to every ACC session in the project. They live in ACC&rsquo;s database, so the repo&rsquo;s files stay unchanged. Applied findings on the Review page add them too.</p>
      {error && <p className="error">{error}</p>}
      {agents && agents.length === 0 && <p className="hint">No project agents or skills yet.</p>}
      {agents && agents.length > 0 && (
        <ul className="setting-list">
          {agents.map((a) => (
            <li key={a.id} className={`setting-row${a.enabled ? '' : ' is-off'}`} data-testid="project-agent">
              <div className="setting-main">
                <span className="setting-name">
                  {a.name} <span className="tag">{a.kind}</span> {!a.enabled && <span className="tag">off</span>}
                  {a.source === 'finding' && <span className="tag">from a finding</span>}
                </span>
                <span className="hint">
                  {a.description}
                  {a.model ? ` Model ${a.model}.` : ''}
                  {a.tools && a.tools.length ? ` Tools: ${a.tools.join(', ')}.` : ''}
                </span>
                <details className="prompt-details">
                  <summary>Prompt</summary>
                  <p className="rule-text">{a.prompt}</p>
                </details>
              </div>
              <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={() => remove(a)} aria-label={`Delete the ${a.kind} ${a.name}`}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      {!adding ? (
        <div className="actions">
          <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
            Add an agent or skill
          </button>
        </div>
      ) : (
        <form
          className="agent-form"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
          data-testid="agent-form"
        >
          <div className="field-row">
            <div className="field">
              <label htmlFor={`${id}-kind`}>Kind</label>
              <select id={`${id}-kind`} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as 'agent' | 'skill' })}>
                <option value="agent">Agent</option>
                <option value="skill">Skill</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${id}-name`}>Name</label>
              <input id={`${id}-name`} className="mono" value={draft.name} maxLength={64} spellCheck={false} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="test-runner" />
            </div>
          </div>
          <div className="field">
            <label htmlFor={`${id}-desc`}>Description</label>
            <input id={`${id}-desc`} value={draft.description} maxLength={2000} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="When the lead should use it, in one sentence." />
          </div>
          <div className="field">
            <label htmlFor={`${id}-prompt`}>Prompt</label>
            <textarea id={`${id}-prompt`} rows={4} value={draft.prompt} maxLength={50000} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor={`${id}-tools`}>
                Tools <span className="optional">comma-separated, optional</span>
              </label>
              <input id={`${id}-tools`} className="mono" value={draft.tools} onChange={(e) => setDraft({ ...draft, tools: e.target.value })} placeholder="Read, Grep, Bash" />
            </div>
            <div className="field">
              <label htmlFor={`${id}-model`}>
                Model <span className="optional">optional</span>
              </label>
              <input id={`${id}-model`} className="mono" value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="claude-sonnet-5-6" />
            </div>
          </div>
          {replaces && <p className="notice">A project {replaces.kind} with this name exists. Saving replaces it.</p>}
          <div className="actions">
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !ready}>
              {replaces ? `Replace the ${draft.kind} ${draft.name.trim()}` : `Add the ${draft.kind}`}
            </button>
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <SavedNote saved={saved} />
    </section>
  );
}

function TargetsSection({ view, onSaved }: { view: ProjectSettingsView; onSaved: () => void }) {
  const [rows, setRows] = useState<ProductionTarget[]>(view.productionTargets);
  const save = useSave(onSaved);
  const id = useId();
  useEffect(() => setRows(view.productionTargets), [view.productionTargets]);
  const set = (i: number, patch: Partial<ProductionTarget>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const dirty = JSON.stringify(rows) !== JSON.stringify(view.productionTargets);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="targets-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Production targets</h2>
        <span className="panel-sub">{plural(view.productionTargets.length, 'target')}</span>
      </div>
      <p className="hint">A deploy to a production target always asks you first, even when a broad allow rule exists. Name Salesforce orgs by their alias.</p>
      {rows.length > 0 && (
        <ul className="target-list">
          {rows.map((r, i) => (
            <li key={i} className="target-row">
              <label className="visually-hidden" htmlFor={`${id}-k${i}`}>
                Kind of target {i + 1}
              </label>
              <select id={`${id}-k${i}`} value={r.kind} onChange={(e) => set(i, { kind: e.target.value as ProductionTarget['kind'] })}>
                <option value="salesforce-org">Salesforce org</option>
                <option value="other">Other</option>
              </select>
              <label className="visually-hidden" htmlFor={`${id}-v${i}`}>
                Name of target {i + 1}
              </label>
              <input id={`${id}-v${i}`} className="mono" value={r.value} onChange={(e) => set(i, { value: e.target.value })} placeholder="prod" maxLength={100} />
              <label className="visually-hidden" htmlFor={`${id}-n${i}`}>
                Note for target {i + 1}
              </label>
              <input id={`${id}-n${i}`} value={r.note ?? ''} onChange={(e) => set(i, { note: e.target.value || null })} placeholder="Note" maxLength={500} />
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove target ${r.value || i + 1}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button type="button" className="btn btn-sm" onClick={() => setRows([...rows, { kind: 'salesforce-org', value: '', note: null }])}>
          Add a target
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={save.busy || !dirty || rows.some((r) => !r.value.trim())}
          onClick={() => save.run(settingsApi.setTargets(view.projectId, rows.map((r) => ({ ...r, value: r.value.trim() }))))}
        >
          Save the targets
        </button>
      </div>
      <SavedNote saved={save.saved} />
    </section>
  );
}

// ---- The page -------------------------------------------------------------------

export function ProjectSettingsPage({ id }: { id: number }) {
  const [project, setProject] = useState<Project | null>(null);
  const [view, setView] = useState<ProjectSettingsView | null>(null);
  const [approved, setApproved] = useState<{ plugins: CatalogItem[]; mcpServers: CatalogItem[] }>({ plugins: [], mcpServers: [] });
  const [bundles, setBundles] = useState<PermissionBundle[]>([]);
  const [change, setChangeState] = useState<SettingsFileChange>({});
  const [preview, setPreview] = useState<SettingsChangePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState<string[] | null>(null);
  const anchor = useRef<HTMLElement | null>(null);

  const load = useCallback(() => {
    settingsApi.view(id).then(
      (v) => {
        setView(v);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [id]);

  useEffect(() => {
    tasksApi.project(id).then(setProject, (e: Error) => setError(e.message));
    load();
    catalogApi.list().then((r) => setApproved(creationChoices(r.items)), () => {});
    catalogApi.bundles().then(setBundles, () => {});
    return subscribeEvents((e) => {
      if (e.type === 'project.settings_changed' && (e.data as { projectId?: number }).projectId === id) load();
    });
  }, [id, load]);

  // Any edit to the draft makes the old preview stale, so the page drops it.
  const setChange = (c: SettingsFileChange) => {
    setChangeState(c);
    setPreview(null);
    setWritten(null);
  };

  const runPreview = () => {
    setPreviewing(true);
    setError(null);
    settingsApi.preview(id, change).then(
      (p) => {
        setPreview(p);
        requestAnimationFrame(() => anchor.current?.focus());
      },
      (e: Error) => setError(e.message),
    ).finally(() => setPreviewing(false));
  };

  if (error && !view) {
    return (
      <div className="page">
        <p role="alert" className="error">
          {error}
        </p>
        <Link to={`/projects/${id}`}>Back to the project</Link>
      </div>
    );
  }
  if (!view) {
    return (
      <div className="page">
        <h1 className="visually-hidden">Project settings</h1>
        <p className="muted">Loading the project settings…</p>
      </div>
    );
  }

  const name = project?.name ?? `Project ${id}`;
  const draftProps = { view, change, setChange, approved, bundles };
  const empty = isEmptyChange(change);

  return (
    <div className="page page-project-settings">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link to="/projects">Projects</Link>
          </li>
          <li>
            <Link to={`/projects/${id}`}>{name}</Link>
          </li>
          <li aria-current="page">Settings</li>
        </ol>
      </nav>
      <header className="page-head">
        <div className="page-title">
          <h1>Settings for {name}</h1>
          {project && <AccountTag project={project} />}
        </div>
        <p className="page-path">
          {project?.storage === 'volume' ? <span>{projectPlace(project)}</span> : <code className="code-inline">{project?.relPath ?? view.folder}</code>}
        </p>
        <p className="page-desc">
          The left column changes the project's files. Each file change shows its diff first and needs your Apply. The right column lives in ACC's
          database and saves at once.
        </p>
      </header>
      {written && (
        <p role="status" className="saved-note" data-testid="applied-note">
          ACC wrote {written.length ? written.join(' and ') : 'no file'}.
        </p>
      )}
      <div className="settings-page-grid">
        <div className="settings-files">
          <EffectiveSetupPanel projectId={id} />
          {view.filesUnavailable ? (
            <section className="panel" aria-labelledby="files-unavailable" data-testid="files-unavailable">
              <div className="panel-head">
                <h2 id="files-unavailable">Project files</h2>
              </div>
              <p className="notice">{view.filesUnavailable}</p>
            </section>
          ) : (
            <>
              <PluginsSection {...draftProps} />
              <McpSection {...draftProps} />
              <PermissionsSection {...draftProps} />
              <ClaudeMdSection {...draftProps} />
              <ChangePanel
                projectId={id}
                change={change}
                anchor={anchor}
                preview={preview}
                setPreview={setPreview}
                onApplied={(w) => {
                  setChangeState({});
                  setPreview(null);
                  setWritten(w);
                  load();
                }}
                onDiscard={() => setChange({})}
              />
            </>
          )}
          {!empty && !preview && !view.filesUnavailable && (
            <div className="change-bar" data-testid="change-bar">
              <span>The draft holds file changes that ACC has not written.</span>
              <button type="button" className="btn btn-primary" onClick={runPreview} disabled={previewing} data-testid="preview-change">
                {previewing ? 'Planning…' : 'Preview the change'}
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </div>
        <aside className="settings-db" aria-label="Settings in ACC's database">
          {project && <DescriptionSection project={project} onSaved={setProject} />}
          <AccountSection view={view} project={project} onProject={setProject} onSaved={load} />
          <RulesSection view={view} onSaved={load} />
          <PermissionRulesSection view={view} onSaved={load} />
          <AgentsSection projectId={id} />
          <TargetsSection view={view} onSaved={load} />
          {project && <RuntimeChoiceSection project={project} />}
        </aside>
      </div>
    </div>
  );
}
