// The new project page (spec sections 6.11 and 6.16, item 5). Dave fills in
// the form, then sees a preview of every file with its contents, every git
// command, the remote with its commands, the single push, and the container
// definition. The create button names what it will do. A GitHub remote needs
// a second confirmation: Dave types the exact owner/name of the repo. A
// Bitbucket remote (milestone M19) needs the exact workspace/name. The remote
// names a kind, and the project's version control account must be of that kind
// (Phase 8 spec section 5.4). NewProjectFlow is the page without its header,
// so the setup screen can embed it (Phase 8 spec section 4.3, step 4).
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { CatalogItem, PermissionBundle } from '../../shared/catalog';
import type { CreationForm, CreationPreview, CreationRemote, CreationResult, PlannedCommand, PlannedFile } from '../../shared/creation';
import type { AccAddon, AccTemplate } from '../../shared/runtime';
import { useAccounts } from '../accounts-store';
import { AccountPicker } from '../components/AccountPicker';
import { ActionError } from '../components/ActionError';
import { plural } from '../lib/format';
import { addonAllowed, commandLine, createLabel, creationChoices, defaultRemote, fitToRemote, githubConfirmed, repoToConfirm } from '../lib/phase3-logic';
import { catalogApi, creationApi, HttpError } from '../phase3-api';
import { Link } from '../router';

const EMPTY: CreationForm = {
  name: '',
  slug: '',
  description: '',
  instructions: '',
  kind: 'code',
  vcAccountId: null,
  asanaAccountId: null,
  remote: 'github',
  template: 'none',
  addons: [],
  catalogItems: [],
  bundles: [],
};

const REMOTES: { value: CreationRemote; label: string; hint: string }[] = [
  { value: 'github', label: 'GitHub', hint: 'A private repo under the login of the account that you pick.' },
  { value: 'bitbucket', label: 'Bitbucket', hint: 'A private repo in the workspace of the account that you pick.' },
  { value: 'nas', label: 'NAS', hint: 'A bare repo on your NAS over SSH.' },
];

const TEMPLATES: { value: AccTemplate | 'none'; label: string }[] = [
  { value: 'none', label: 'None (the acc-runner base image)' },
  { value: 'node', label: 'Node' },
  { value: 'python', label: 'Python' },
  { value: 'salesforce', label: 'Salesforce' },
];

const ADDONS: { value: AccAddon; label: string; hint: string }[] = [
  { value: 'playwright', label: 'Browser for Playwright', hint: 'Adds a browser, so agents can use the Playwright MCP server.' },
  { value: 'bitbucket', label: 'Bitbucket login', hint: 'Mounts the login volume of the project\'s Bitbucket account.' },
];

const WHERE_LABEL: Record<PlannedCommand['where'], string> = {
  'local-git': 'git in the project folder',
  'nas-ssh': 'over SSH on the NAS',
  github: 'the GitHub CLI',
  bitbucket: 'the Bitbucket Cloud API',
  push: 'git push',
};

function toggle<T>(list: T[] | undefined, v: T): T[] {
  const l = list ?? [];
  return l.includes(v) ? l.filter((x) => x !== v) : [...l, v];
}

function Commands({ commands }: { commands: PlannedCommand[] }) {
  return (
    <ol className="command-list">
      {commands.map((c, i) => (
        <li key={i}>
          <p>{c.description}</p>
          <pre className="code-block" aria-label={`Command run by ${WHERE_LABEL[c.where]}`}>
            {commandLine(c)}
          </pre>
        </li>
      ))}
    </ol>
  );
}

function Files({ files, label }: { files: PlannedFile[]; label: string }) {
  return (
    <ul className="planned-files" aria-label={label}>
      {files.map((f) => (
        <li key={f.path}>
          <details open>
            <summary>
              <code className="file-path">{f.path}</code>
              <span className="hint">{plural(f.content.split('\n').length - (f.content.endsWith('\n') ? 1 : 0), 'line')}</span>
            </summary>
            <pre className="code-block" tabIndex={0} aria-label={`Contents of ${f.path}`}>
              {f.content}
            </pre>
          </details>
        </li>
      ))}
    </ul>
  );
}

function PreviewView({ preview }: { preview: CreationPreview }) {
  return (
    <div className="creation-preview" data-testid="creation-preview">
      <section className="preview" aria-labelledby="cp-actions">
        <h3 id="cp-actions">What the create button will do</h3>
        <ol className="preview-actions">
          {preview.actions.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ol>
      </section>
      {preview.problems.length > 0 && (
        <div className="problems" role="alert" data-testid="creation-problems">
          <h3>Fix these before ACC can create the project</h3>
          <ul className="error-list">
            {preview.problems.map((p) => (
              <li key={p}>
                {p}
                {/settings page/.test(p) && (
                  <>
                    {' '}
                    <Link to="/settings">Open Settings</Link>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.warnings.length > 0 && (
        <div className="notice" data-testid="creation-warnings">
          <p>
            <strong>{plural(preview.warnings.length, 'warning')}</strong>
          </p>
          <ul className="plain-list">
            {preview.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <section className="preview-section" aria-labelledby="cp-files">
        <h3 id="cp-files">
          Files in <code className="code-inline">{preview.folder}</code>
        </h3>
        <Files files={preview.files} label="Files that ACC writes" />
      </section>

      <section className="preview-section" aria-labelledby="cp-git">
        <h3 id="cp-git">Git commands</h3>
        <Commands commands={preview.gitCommands} />
      </section>

      <section className="preview-section" aria-labelledby="cp-remote">
        <h3 id="cp-remote">Remote</h3>
        <dl className="facts">
          <div className="facts-row">
            <dt>Kind</dt>
            <dd>
              {preview.remote.kind === 'github'
                ? `GitHub, as ${preview.remote.githubLogin}`
                : preview.remote.kind === 'bitbucket'
                  ? `Bitbucket, the repo ${preview.remote.bitbucketRepo}`
                  : 'NAS over SSH'}
            </dd>
          </div>
          <div className="facts-row">
            <dt>Origin</dt>
            <dd>
              <code className="code-inline">{preview.remote.url}</code>
            </dd>
          </div>
          {preview.remote.nasPath && (
            <div className="facts-row">
              <dt>Bare repo</dt>
              <dd>
                <code className="code-inline">{preview.remote.nasPath}</code>
              </dd>
            </div>
          )}
        </dl>
        <Commands commands={preview.remote.commands} />
        <h4 className="rules-title">The first push</h4>
        <Commands commands={[preview.push]} />
      </section>

      <section className="preview-section" aria-labelledby="cp-def">
        <h3 id="cp-def">Container definition</h3>
        {preview.definition ? (
          <>
            <p className="hint">
              ACC writes the definition in <code className="code-inline">{preview.definition.folder}</code>. The project runs in its own ACC container,
              and its repo gets no <code className="code-inline">.devcontainer</code> folder.
            </p>
            <Files files={preview.definition.files} label="Container definition files" />
          </>
        ) : (
          <p className="hint">The project runs in an ACC container from the acc-runner image unchanged, so ACC writes no definition.</p>
        )}
      </section>

      <section className="preview-section" aria-labelledby="cp-setup">
        <h3 id="cp-setup">Claude setup</h3>
        <dl className="facts">
          <div className="facts-row">
            <dt>Plugins</dt>
            <dd>{preview.enabledPlugins.length ? preview.enabledPlugins.join(', ') : 'None'}</dd>
          </div>
          <div className="facts-row">
            <dt>MCP servers</dt>
            <dd>{preview.mcpServers.length ? preview.mcpServers.join(', ') : 'None'}</dd>
          </div>
          <div className="facts-row">
            <dt>Permissions</dt>
            <dd>
              {preview.permissions.allow.length} allow rules and {preview.permissions.deny.length} deny rules
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

function ResultView({ result, onFinish }: { result: CreationResult; onFinish?: () => void }) {
  const heading =
    result.status === 'created'
      ? `ACC created ${result.folder}.`
      : result.status === 'partial'
        ? `ACC created ${result.folder}, but some steps failed.`
        : `ACC could not create ${result.folder}.`;
  return (
    <section className="panel" aria-labelledby="cr-title" data-testid="creation-result">
      <div className="panel-head">
        <h2 id="cr-title">{heading}</h2>
        <span className={`tag tag--${result.status === 'created' ? 'ok' : result.status === 'partial' ? 'warn' : 'danger'}`}>{result.status}</span>
      </div>
      <ol className="checks">
        {result.steps.map((s) => (
          <li key={s.step} className={`check check--${s.ok ? 'pass' : 'fail'}`}>
            <span className={`tag tag--${s.ok ? 'ok' : 'danger'}`}>{s.ok ? 'Done' : 'Failed'}</span>
            <div>
              <p className="check-title">{s.step}</p>
              <p className="check-reason">{s.message}</p>
            </div>
          </li>
        ))}
      </ol>
      {result.remoteUrl && (
        <p className="hint">
          The origin is <code className="code-inline">{result.remoteUrl}</code>.
        </p>
      )}
      <div className="actions">
        {onFinish ? (
          <button type="button" className="btn btn-primary" onClick={onFinish} data-testid="finish-setup">
            Finish setup and open Home
          </button>
        ) : (
          <>
            {result.projectId !== null && (
              <Link className="btn btn-primary" to={`/projects/${result.projectId}`}>
                Open the project
              </Link>
            )}
            <Link className="btn" to="/">
              Back to Home
            </Link>
          </>
        )}
      </div>
    </section>
  );
}

export function NewProjectPage() {
  return (
    <div className="page page-new">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link to="/">Home</Link>
          </li>
          <li aria-current="page">New project</li>
        </ol>
      </nav>
      <header className="page-head">
        <div className="page-title">
          <h1>New project</h1>
        </div>
      </header>
      <NewProjectFlow />
    </div>
  );
}

/** `onFinish` replaces the page links of the result, for the setup screen. */
export function NewProjectFlow({ onFinish }: { onFinish?: () => void }) {
  const { accounts } = useAccounts();
  const [form, setForm] = useState<CreationForm>(EMPTY);
  const [notes, setNotes] = useState<string[]>([]);
  const [choices, setChoices] = useState<{ plugins: CatalogItem[]; mcpServers: CatalogItem[] } | null>(null);
  const [bundles, setBundles] = useState<PermissionBundle[] | null>(null);
  const [step, setStep] = useState<'form' | 'preview' | 'done'>('form');
  const [preview, setPreview] = useState<CreationPreview | null>(null);
  const [confirmRepo, setConfirmRepo] = useState('');
  const [result, setResult] = useState<CreationResult | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();

  useEffect(() => {
    catalogApi.list().then((r) => setChoices(creationChoices(r.items)), setError);
    catalogApi.bundles().then(setBundles, setError);
  }, []);

  const set = (patch: Partial<CreationForm>) => setForm((f) => ({ ...f, ...patch }));
  const setRemote = (remote: CreationRemote) => {
    const fitted = fitToRemote({ ...form, remote }, accounts ?? []);
    setForm(fitted.form);
    setNotes(fitted.notes);
  };

  // The form starts with the first kind that has an account, as soon as ACC knows the accounts.
  const started = useRef(false);
  useEffect(() => {
    if (!accounts || started.current) return;
    started.current = true;
    setForm((f) => fitToRemote({ ...f, remote: defaultRemote(accounts) }, accounts).form);
  }, [accounts]);

  const body = (): CreationForm => ({
    ...form,
    name: form.name.trim(),
    slug: form.slug?.trim() || null,
    description: form.description.trim(),
    instructions: form.instructions?.trim() || null,
  });

  const showPreview = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setStale(false);
    try {
      const p = await creationApi.preview(body());
      setPreview(p);
      setConfirmRepo('');
      setStep('preview');
      window.scrollTo(0, 0);
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await creationApi.create(
        body(),
        preview.planKey,
        preview.remote.kind === 'github' ? confirmRepo.trim() : null,
        preview.remote.kind === 'bitbucket' ? confirmRepo.trim() : null,
      );
      setResult(r.result);
      setStep('done');
      window.scrollTo(0, 0);
    } catch (err) {
      const fresh = err instanceof HttpError ? err.preview<CreationPreview>() : null;
      const failed = err instanceof HttpError ? (err.body?.result as CreationResult | undefined) : undefined;
      if (failed) {
        setResult(failed);
        setStep('done');
      } else if (fresh) {
        // The plan changed since Dave saw it, or it has problems now. Show the new preview (CLAUDE.md rule 2).
        setPreview(fresh);
        setStale(true);
        if (repoToConfirm(fresh) !== repoToConfirm(preview)) setConfirmRepo('');
      }
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  if (step === 'done' && result) {
    return (
      <div className="new-flow">
        <ResultView result={result} onFinish={onFinish} />
      </div>
    );
  }

  const blocked = !preview || preview.problems.length > 0 || !githubConfirmed(preview, confirmRepo);

  return (
    <div className="new-flow">
      <div className="new-flow-head">
        <p className="page-desc">
          ACC creates the project in its own <code className="code-inline">projects/</code> folder, commits the first files, adds the remote, and pushes
          once. Nothing happens until you press the create button under the preview.
        </p>
        <ol className="steps" aria-label="Steps of a new project">
          <li aria-current={step === 'form' ? 'step' : undefined}>Fill in the form</li>
          <li aria-current={step === 'preview' ? 'step' : undefined}>Check the preview</li>
          <li>Create</li>
        </ol>
      </div>

      {step === 'form' && (
        <form className="new-grid" onSubmit={showPreview} aria-label="New project form">
          <section className="panel" aria-labelledby={`${id}-about`}>
            <div className="panel-head">
              <h2 id={`${id}-about`}>About the project</h2>
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor={`${id}-name`}>Name</label>
                <input id={`${id}-name`} value={form.name} onChange={(e) => set({ name: e.target.value })} required maxLength={100} />
              </div>
              <div className="field">
                <label htmlFor={`${id}-slug`}>
                  Folder name <span className="optional">optional</span>
                </label>
                <input
                  id={`${id}-slug`}
                  className="mono"
                  value={form.slug ?? ''}
                  onChange={(e) => set({ slug: e.target.value })}
                  placeholder="ACC proposes one from the name"
                  maxLength={63}
                  aria-describedby={`${id}-slug-hint`}
                />
                <p className="hint" id={`${id}-slug-hint`}>
                  Lowercase letters, digits, and dashes.
                </p>
              </div>
            </div>
            <div className="field">
              <label htmlFor={`${id}-desc`}>Description</label>
              <textarea id={`${id}-desc`} rows={3} value={form.description} onChange={(e) => set({ description: e.target.value })} required />
            </div>
            <div className="field">
              <label htmlFor={`${id}-instr`}>
                Instructions for CLAUDE.md <span className="optional">optional</span>
              </label>
              <textarea id={`${id}-instr`} rows={4} value={form.instructions ?? ''} onChange={(e) => set({ instructions: e.target.value })} />
            </div>
            <div className="field-row">
              <fieldset className="field">
                <legend>Kind</legend>
                <div className="choice-row">
                  <label className="choice">
                    <input type="radio" name={`${id}-kind`} checked={form.kind === 'code'} onChange={() => set({ kind: 'code' })} />
                    <span>Code</span>
                  </label>
                  <label className="choice">
                    <input type="radio" name={`${id}-kind`} checked={form.kind === 'topic'} onChange={() => set({ kind: 'topic' })} />
                    <span>Topic</span>
                  </label>
                </div>
              </fieldset>
            </div>
            <fieldset className="field">
              <legend>Remote</legend>
              <ul className="options" aria-describedby={`${id}-remote-hint`}>
                {REMOTES.map((r) => (
                  <li key={r.value} className={`option${form.remote === r.value ? ' is-checked' : ''}`}>
                    <label>
                      <input type="radio" name={`${id}-remote`} checked={form.remote === r.value} onChange={() => setRemote(r.value)} />
                      <span className="option-text">
                        <span className="option-label">{r.label}</span>
                        <span className="option-desc">{r.hint}</span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              <p className="hint" id={`${id}-remote-hint`}>
                ACC pushes once, to send the first commit, and never pushes on a schedule.
              </p>
            </fieldset>
            {notes.length > 0 && (
              <ul className="notice plain-list" aria-live="polite">
                {notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            <AccountPicker
              group="vc"
              nested
              value={form.vcAccountId}
              onChange={(vcAccountId) => set({ vcAccountId })}
              remote={{ kind: form.remote, supported: true }}
              hint={form.vcAccountId ? 'ACC creates the repo and commits as this account.' : 'ACC creates the repo with this account, so a new project needs one.'}
            />
            <AccountPicker group="asana" nested value={form.asanaAccountId} onChange={(asanaAccountId) => set({ asanaAccountId })} />
          </section>

          <div className="new-side">
            <section className="panel" aria-labelledby={`${id}-cont`}>
              <div className="panel-head">
                <h2 id={`${id}-cont`}>Container</h2>
              </div>
              <div className="field">
                <label htmlFor={`${id}-tpl`}>Template</label>
                <select id={`${id}-tpl`} value={form.template ?? 'none'} onChange={(e) => set({ template: e.target.value as AccTemplate | 'none' })}>
                  {TEMPLATES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <fieldset className="field">
                <legend>Add-ons</legend>
                <div className="check-list">
                  {ADDONS.map((a) => {
                    const allowed = addonAllowed(form.remote, a.value);
                    return (
                      <label key={a.value} className="choice">
                        <input
                          type="checkbox"
                          checked={(form.addons ?? []).includes(a.value)}
                          disabled={!allowed}
                          onChange={() => set({ addons: toggle(form.addons, a.value) })}
                        />
                        <span>
                          {a.label}
                          <span className="hint choice-hint">{allowed ? a.hint : 'Only a project with a Bitbucket account can use the Bitbucket login.'}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            </section>

            <section className="panel" aria-labelledby={`${id}-cat`}>
              <div className="panel-head">
                <h2 id={`${id}-cat`}>Plugins and MCP servers</h2>
                {!onFinish && (
                  <div className="panel-tools">
                    <Link to="/catalog" className="btn btn-sm btn-quiet">
                      Open the catalog
                    </Link>
                  </div>
                )}
              </div>
              {!choices ? (
                <p className="muted">Loading the approved items…</p>
              ) : choices.plugins.length + choices.mcpServers.length === 0 ? (
                <p className="hint">The catalog has no approved items yet. You can approve plugins and MCP servers on the catalog page and add them later.</p>
              ) : (
                <fieldset className="field">
                  <legend className="visually-hidden">Approved catalog items</legend>
                  <div className="check-list">
                    {choices.plugins.map((p) => (
                      <label key={p.key} className="choice">
                        <input type="checkbox" checked={(form.catalogItems ?? []).includes(p.key)} onChange={() => set({ catalogItems: toggle(form.catalogItems, p.key) })} />
                        <span>
                          {p.name} <span className="tag">plugin</span>
                          {(p.details.skills?.length ?? 0) + (p.details.agents?.length ?? 0) > 0 && (
                            <span className="hint choice-hint">
                              {[...(p.details.skills ?? []), ...(p.details.agents ?? [])].slice(0, 6).join(', ')}
                              {(p.details.skills?.length ?? 0) + (p.details.agents?.length ?? 0) > 6 ? ', and more' : ''}
                            </span>
                          )}
                        </span>
                      </label>
                    ))}
                    {choices.mcpServers.map((m) => (
                      <label key={m.key} className="choice">
                        <input type="checkbox" checked={(form.catalogItems ?? []).includes(m.key)} onChange={() => set({ catalogItems: toggle(form.catalogItems, m.key) })} />
                        <span>
                          {m.name} <span className="tag">MCP server</span>
                          {m.details.envNames && m.details.envNames.length > 0 && (
                            <span className="hint choice-hint">.mcp.json gets placeholders for {m.details.envNames.join(', ')}.</span>
                          )}
                        </span>
                      </label>
                    ))}
                  </div>
                  <p className="hint">A plugin brings all of its skills and agents, because Claude Code turns on whole plugins.</p>
                </fieldset>
              )}
            </section>

            <section className="panel" aria-labelledby={`${id}-bun`}>
              <div className="panel-head">
                <h2 id={`${id}-bun`}>Permission bundles</h2>
              </div>
              {!bundles ? (
                <p className="muted">Loading the bundles…</p>
              ) : bundles.length === 0 ? (
                <p className="hint">No bundles exist. Create one on the catalog page.</p>
              ) : (
                <fieldset className="field">
                  <legend className="visually-hidden">Permission bundles</legend>
                  <div className="check-list">
                    {bundles.map((b) => (
                      <label key={b.id} className="choice">
                        <input type="checkbox" checked={(form.bundles ?? []).includes(b.name)} onChange={() => set({ bundles: toggle(form.bundles, b.name) })} />
                        <span>
                          {b.name}
                          <span className="hint choice-hint">
                            {b.allow.length} allow, {b.deny.length} deny
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </section>
            <ActionError error={error} />
            <div className="actions">
              <button type="submit" className="btn btn-primary" disabled={busy || !form.name.trim() || !form.description.trim() || !form.vcAccountId} data-testid="show-preview">
                {busy ? 'Planning…' : 'Show the preview'}
              </button>
              <span className="hint">The preview writes nothing.</span>
            </div>
          </div>
        </form>
      )}

      {step === 'preview' && preview && (
        <div className="new-preview">
          <section className="panel" aria-labelledby={`${id}-prev`}>
            <div className="panel-head">
              <h2 id={`${id}-prev`}>Preview of {form.name.trim() || preview.slug}</h2>
              <div className="panel-tools">
                <button type="button" className="btn btn-sm" onClick={() => setStep('form')}>
                  Back to the form
                </button>
              </div>
            </div>
            {stale && (
              <p className="notice" role="status" data-testid="stale-plan">
                The plan changed after you saw it, so ACC created nothing. This is the new preview. Check it again before you press create.
              </p>
            )}
            <PreviewView preview={preview} />
          </section>

          <section className="panel create-panel" aria-labelledby={`${id}-go`}>
            <div className="panel-head">
              <h2 id={`${id}-go`}>Create the project</h2>
            </div>
            {preview.remote.kind === 'github' && (
              <div className="field github-confirm" data-testid="github-confirm">
                <label htmlFor={`${id}-repo`}>
                  Type <code className="code-inline">{preview.remote.githubRepo}</code> to confirm the GitHub repo
                </label>
                <input
                  id={`${id}-repo`}
                  className="mono"
                  value={confirmRepo}
                  onChange={(e) => setConfirmRepo(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={`${id}-repo-hint`}
                />
                <p className="hint" id={`${id}-repo-hint`}>
                  ACC creates a private repo under {preview.remote.githubLogin} with <code className="code-inline">gh repo create</code>. This needs its own
                  confirmation.
                </p>
              </div>
            )}
            {preview.remote.kind === 'bitbucket' && (
              <div className="field github-confirm" data-testid="bitbucket-confirm">
                <label htmlFor={`${id}-repo`}>
                  Type <code className="code-inline">{preview.remote.bitbucketRepo}</code> to confirm the Bitbucket repo
                </label>
                <input
                  id={`${id}-repo`}
                  className="mono"
                  value={confirmRepo}
                  onChange={(e) => setConfirmRepo(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={`${id}-repo-hint`}
                />
                <p className="hint" id={`${id}-repo-hint`}>
                  ACC creates a private repo in Bitbucket through its API, with the account's token. This needs its own confirmation.
                </p>
              </div>
            )}
            <ActionError error={error} />
            <div className="actions">
              <button type="button" className="btn btn-primary btn-start" disabled={busy || blocked} onClick={create} data-testid="create-project">
                {busy ? 'Creating…' : createLabel(preview)}
              </button>
            </div>
            {preview.problems.length > 0 && <p className="hint">The create button stays off until the preview has no problems.</p>}
          </section>
        </div>
      )}
    </div>
  );
}
