// The Add project page (milestone M19). Dave decided on 2026-12-23 that ACC
// never scans the workspace. He adds each project himself, in one of three
// tabs:
//   1. Local: a folder inside the workspace mount. ACC writes nothing in it.
//   2. Repo: ACC clones the repo into the project's own Docker volume,
//      never into ~/workspace.
//   3. New: ACC creates the project (NewProjectPage.tsx).
// Each tab shows a preview first. The confirm button names the change and
// sends the preview's plan key. A stale plan shows the new preview. Dave
// decided on 2026-12-23 at 22:45 UTC that each preview leads with a short
// summary (milestone M32). The full preview sits behind a "Show details"
// toggle, and a problem or a warning never hides behind it.
// The setup screen's First project step embeds both tabs (Phase 8 spec
// section 4.3, step 4). It passes `onFinish`, and the result then offers that
// one button instead of the page links.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  AddClonePreview,
  AddCloneResult,
  AddFolderPreview,
  AddFolderResult,
  AddProjectStatus,
  FolderFactsView,
  ProviderChoice,
  ProviderPreview,
} from '../../shared/add-project';
import type { AccountView, RemoteAccountMatch, RemoteKind } from '../../shared/account-model';
import { accountsApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { addApi } from '../add-api';
import { AccountPicker } from '../components/AccountPicker';
import { ActionError } from '../components/ActionError';
import { RepoPicker } from '../components/RepoPicker';
import { ProviderField, type ProviderFieldValue } from '../components/ProviderField';
import { Tabs } from '../components/Tabs';
import { accountNameById, ANY_REMOTE, fitVcAccount, remoteKindOf } from '../lib/accounts-logic';
import { volumeOpenHint } from '../lib/project-place';
import { HttpError } from '../phase3-api';
import { Link, navigate, useSearch } from '../router';
import { NewProjectFlow } from './NewProjectPage';

// ---- Model provider ------------------------------------------------------------------

const DEFAULT_PROVIDER_VALUE: ProviderFieldValue = { kind: 'own', projectId: '', region: '', model: '' };

// Shown before the first preview arrives, when ACC hasn't detected anything yet.
const FALLBACK_PROVIDER_HINTS = {
  own: "ACC uses the provider that the folder's dev container or Claude settings name. A folder that names none uses the default provider.",
  default: "ACC uses the default provider. This choice wins over the folder's own files.",
  vertex: "ACC uses the Vertex project, region, and model below. This choice wins over the folder's own files.",
};

// The git origin tab can't read the repo until ACC clones it, so its "own" fallback says so.
const FALLBACK_PROVIDER_HINTS_CLONE = {
  own: "ACC uses the provider that the repo's own dev container or Claude settings name, once it can read them after the clone. A repo that names none uses the default provider.",
  default: "ACC uses the default provider. This choice wins over the repo's own files.",
  vertex: "ACC uses the Vertex project, region, and model below. This choice wins over the repo's own files.",
};

function toProviderChoice(v: ProviderFieldValue): ProviderChoice {
  if (v.kind !== 'vertex') return { kind: v.kind };
  return { kind: 'vertex', projectId: v.projectId.trim() || null, region: v.region.trim() || null, model: v.model.trim() || null };
}

function fromProviderPreview(p: ProviderPreview): ProviderFieldValue {
  return {
    kind: p.kind,
    projectId: p.provider.env.ANTHROPIC_VERTEX_PROJECT_ID ?? '',
    region: p.provider.env.CLOUD_ML_REGION ?? '',
    model: p.provider.model ?? '',
  };
}

export type AddWay = 'folder' | 'origin' | 'new';
/** The three ways to add a project. The Add project page and the setup screen share them. */
export const ADD_WAYS: { id: AddWay; label: string; note: string }[] = [
  { id: 'folder', label: 'Local', note: 'You already have the folder in your workspace. ACC works in it where it is.' },
  { id: 'origin', label: 'Repo', note: 'The code is on GitHub, Bitbucket, or the NAS. ACC clones its own copy and leaves your folders alone.' },
  { id: 'new', label: 'New', note: 'Nothing exists yet. ACC creates the folder, the first files, and the repo.' },
];

/** The two accounts of the form. A preview narrows the version-control account to the remote (Phase 8 spec section 5.4). */
function useFormAccounts() {
  const { accounts } = useAccounts();
  // A preview answers later, so it must read the accounts of that moment, such as one that Dave just added in place.
  const latest = useRef(accounts);
  latest.current = accounts;
  const [vc, setVc] = useState<string | null>(null);
  const [asana, setAsana] = useState<string | null>(null);
  const touched = useRef(false);
  /** True while the URL, and not Dave, chose the account. */
  const fromUrl = useRef(false);

  /** Runs a preview. When the suggestion changes the account, it runs the preview once more with it. */
  const previewWith = async <P extends { suggestedVcAccountId: string | null; remoteKind: RemoteKind }>(
    run: (vcAccountId: string | null) => Promise<P>,
    current: string | null,
  ): Promise<P> => {
    const first = await run(current);
    const fitted = fitVcAccount({
      current,
      touched: touched.current,
      suggested: first.suggestedVcAccountId,
      remote: first.remoteKind,
      accounts: latest.current ?? [],
    });
    if (fitted === current) return first;
    fromUrl.current = fitted !== null;
    setVc(fitted);
    return run(fitted);
  };

  const pickVc = (id: string | null) => {
    touched.current = true;
    fromUrl.current = false;
    setVc(id);
  };

  /** An account that the old URL chose goes away at once. An account that Dave picked himself stays. */
  const urlChanged = () => {
    if (fromUrl.current) setVc(null);
    fromUrl.current = false;
  };

  /** Uses the account that fits the URL. Dave's own pick wins, unless it is an account of another kind. */
  const urlMatched = (id: string | null, remote: RemoteKind) => {
    if (id === null) return;
    if (touched.current && fitVcAccount({ current: vc, touched: true, suggested: id, remote, accounts: latest.current ?? [] }) === vc) return;
    touched.current = false;
    fromUrl.current = true;
    setVc(id);
  };
  return { accounts, vc, asana, pickVc, setAsana, previewWith, urlChanged, urlMatched };
}

function accountsText(accounts: AccountView[] | null, vc: string | null, asana: string | null): string {
  const names = [accountNameById(accounts, vc), accountNameById(accounts, asana)].filter((n): n is string => n !== null);
  return names.length > 0 ? names.join(' and ') : 'None';
}

/** The buttons under a finished add. The setup screen replaces them with its own finish button. */
function DoneActions({ projectId, onFinish }: { projectId: number | null; onFinish?: () => void }) {
  if (onFinish) {
    return (
      <button type="button" className="btn btn-primary" onClick={onFinish} data-testid="finish-setup">
        Finish setup and open Home
      </button>
    );
  }
  return (
    <>
      {projectId !== null && (
        <Link className="btn btn-primary" to={`/projects/${projectId}`}>
          Open the project
        </Link>
      )}
      <Link className="btn" to="/projects">
        Back to Home
      </Link>
    </>
  );
}

// Dave decided on 2026-12-23 at 22:45 UTC, after an M19 UI review, that each
// preview leads with a short summary instead of the long preview. A warning
// or a problem must never hide behind the "Show details" disclosure, so
// PreviewAlerts always renders outside it. PreviewActions holds the long,
// numbered explanation, which the disclosure hides until Dave opens it.
function folderPreviewSummary(preview: AddFolderPreview): string {
  const f = preview.folder!;
  const container = f.runtime === 'devcontainer' ? "the folder's own dev container" : 'an ACC container that mounts only this folder';
  return [
    `ACC will add the folder ${f.relPath} as the project ${f.name}.`,
    'ACC writes nothing in the folder.',
    `The project's agents will run in ${container}.`,
    preview.modelProvider.sentence,
  ].join(' ');
}

function clonePreviewSummary(preview: AddClonePreview): string {
  if (!preview.url) {
    return "ACC can't build a plan for this input yet. Fix the problems below. Then show the preview again.";
  }
  if (!preview.place) {
    return `ACC will clone ${preview.url}. It can't finish the plan yet. Fix the problems below. Then show the preview again.`;
  }
  return [
    `ACC will clone ${preview.url} into its own Docker volume, ${preview.place.volume}.`,
    `The container ${preview.place.container} will mount only that volume.`,
    'ACC writes nothing on your host. Your workspace stays unchanged.',
    ...(preview.convertedFromSsh ? ['ACC turned your SSH address into https, because it signs in with a token.'] : []),
    preview.modelProvider.sentence,
  ].join(' ');
}

function PreviewAlerts({ problems, warnings }: { problems: string[]; warnings: string[] }) {
  return (
    <>
      {problems.length > 0 && (
        <div className="problems" role="alert" data-testid="add-problems">
          <h3>Fix these before ACC can add the project</h3>
          <ul className="error-list">
            {problems.map((p) => (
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
      {warnings.length > 0 && (
        <div className="notice" data-testid="add-warnings">
          <ul className="plain-list">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function PreviewActions({ actions, title }: { actions: string[]; title: string }) {
  if (actions.length === 0) return null;
  return (
    <section className="preview" aria-label={title}>
      <h3>{title}</h3>
      <ol className="preview-actions">
        {actions.map((a) => (
          <li key={a}>{a}</li>
        ))}
      </ol>
    </section>
  );
}

// ---- Folder ------------------------------------------------------------------------

export function FolderTab({ status, onUseOrigin, onFinish }: { status: AddProjectStatus; onUseOrigin: () => void; onFinish?: () => void }) {
  const [path, setPath] = useState('');
  const { accounts, vc, asana, pickVc, setAsana, previewWith } = useFormAccounts();
  const [provider, setProvider] = useState<ProviderFieldValue>(DEFAULT_PROVIDER_VALUE);
  const [providerSet, setProviderSet] = useState(false);
  const [preview, setPreview] = useState<AddFolderPreview | null>(null);
  const [result, setResult] = useState<AddFolderResult | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const input = (vcAccountId: string | null, asanaAccountId: string | null, prov: ProviderFieldValue | null) => ({
    path: path.trim(),
    vcAccountId,
    asanaAccountId,
    modelProvider: prov ? toProviderChoice(prov) : undefined,
  });

  const show = async (e?: FormEvent, over: { vc?: string | null; asana?: string | null; prov?: ProviderFieldValue } = {}) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setStale(false);
    try {
      const prov = over.prov ?? (providerSet ? provider : null);
      const asanaId = over.asana === undefined ? asana : over.asana;
      const result = await previewWith((id) => addApi.previewFolder(input(id, asanaId, prov)), over.vc === undefined ? vc : over.vc);
      setPreview(result);
      if (!providerSet) {
        setProvider(fromProviderPreview(result.modelProvider));
        setProviderSet(true);
      }
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const useVc = (id: string | null) => {
    pickVc(id);
    if (preview) void show(undefined, { vc: id });
  };
  const useAsana = (id: string | null) => {
    setAsana(id);
    if (preview) void show(undefined, { asana: id });
  };

  const useProvider = (next: ProviderFieldValue) => {
    const kindChanged = next.kind !== provider.kind;
    setProvider(next);
    setProviderSet(true);
    if (kindChanged && preview) void show(undefined, { prov: next });
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await addApi.addFolder(input(vc, asana, providerSet ? provider : null), preview.planKey));
    } catch (err) {
      const fresh = err instanceof HttpError ? err.preview<AddFolderPreview>() : null;
      if (fresh) {
        setPreview(fresh);
        setStale(true);
      }
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <section className="panel" aria-labelledby={`${id}-done`} data-testid="add-result">
        <div className="panel-head">
          <h2 id={`${id}-done`}>ACC added {result.project.name}.</h2>
          <span className="tag tag--ok">added</span>
        </div>
        <ul className="plain-list">
          {result.messages.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
        <div className="actions">
          <DoneActions projectId={result.project.id} onFinish={onFinish} />
        </div>
      </section>
    );
  }

  if (!status.workspaceMounted) {
    return (
      <section className="panel" aria-labelledby={`${id}-nomount`} data-testid="no-workspace-mount">
        <div className="panel-head">
          <h2 id={`${id}-nomount`}>This computer has no workspace mount</h2>
        </div>
        <p>
          ACC's container has no folder at <code className="code-inline">{status.workspaceDir}</code>, so it can't add a project by folder here.
        </p>
        <p className="hint">Add the project by its git origin instead. ACC then keeps it in its own Docker volume.</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onUseOrigin}>
            Use the Repo tab
          </button>
        </div>
      </section>
    );
  }

  const f = preview?.folder ?? null;
  return (
    <div className="new-grid">
      <form className="panel" onSubmit={show} aria-labelledby={`${id}-t`}>
        <div className="panel-head">
          <h2 id={`${id}-t`}>Add a folder</h2>
        </div>
        <div className="field">
          <label htmlFor={`${id}-path`}>Folder path</label>
          <input
            id={`${id}-path`}
            className="mono"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            required
            maxLength={1000}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-path-hint`}
          />
          <p className="hint" id={`${id}-path-hint`}>
            Type a host path under {status.hostWorkspaceDir ? <code className="code-inline">{status.hostWorkspaceDir}</code> : 'the workspace'}, a
            path under <code className="code-inline">{status.workspaceDir}</code>, or a path relative to the workspace. ACC refuses any path that
            leaves the workspace.
          </p>
        </div>
        <AccountPicker group="vc" nested value={vc} onChange={useVc} remote={preview?.remoteKind ?? ANY_REMOTE} suggestedId={preview?.suggestedVcAccountId ?? null} />
        <AccountPicker group="asana" nested value={asana} onChange={useAsana} />
        <ProviderField
          name={`${id}-prov`}
          value={provider}
          onChange={useProvider}
          hints={preview?.modelProvider.hints ?? FALLBACK_PROVIDER_HINTS}
        />
        {!preview && <ActionError error={error} />}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !path.trim()} data-testid="folder-preview">
            {busy && !preview ? 'Checking…' : 'Show the preview'}
          </button>
          <span className="hint">The preview writes nothing.</span>
        </div>
      </form>

      {preview && (
        <section className="panel" aria-labelledby={`${id}-p`} data-testid="folder-preview-panel">
          <div className="panel-head">
            <h2 id={`${id}-p`}>Preview</h2>
          </div>
          {stale && (
            <p className="notice" role="status" data-testid="stale-plan">
              The folder changed after you saw the preview, so ACC added nothing. This is the new preview. Check it again before you confirm.
            </p>
          )}
          {f && (
            <p data-testid="folder-summary">{folderPreviewSummary(preview)}</p>
          )}
          <PreviewAlerts problems={preview.problems} warnings={preview.warnings} />
          <details className="preview-details" data-testid="folder-details">
            <summary>Show details</summary>
            {f && (
              <dl className="facts" data-testid="folder-facts">
                <div className="facts-row">
                  <dt>Name</dt>
                  <dd>{f.name}</dd>
                </div>
                <div className="facts-row">
                  <dt>Slug</dt>
                  <dd>
                    <code className="code-inline">{f.slug}</code>
                  </dd>
                </div>
                <div className="facts-row">
                  <dt>Folder</dt>
                  <dd>
                    <code className="code-inline">{f.containerPath}</code>
                    {f.hostPath && (
                      <span className="hint">
                        {' '}
                        on the host <code className="code-inline">{f.hostPath}</code>
                      </span>
                    )}
                  </dd>
                </div>
                <div className="facts-row">
                  <dt>Git</dt>
                  <dd>
                    {f.hasGit ? (
                      f.gitRemote ? (
                        <>
                          A git repo from <code className="code-inline">{f.gitRemote}</code>
                        </>
                      ) : (
                        'A git repo without a remote'
                      )
                    ) : (
                      'No git repo'
                    )}
                  </dd>
                </div>
                <div className="facts-row">
                  <dt>Dev container</dt>
                  <dd>{f.hasDevcontainer ? 'The folder has its own dev container.' : 'None'}</dd>
                </div>
                <div className="facts-row">
                  <dt>Runtime</dt>
                  <dd>{f.runtime === 'devcontainer' ? "The folder's own dev container" : 'An ACC container that mounts only this folder'}</dd>
                </div>
                <div className="facts-row">
                  <dt>Kind</dt>
                  <dd>{f.kind}</dd>
                </div>
                <div className="facts-row">
                  <dt>Accounts</dt>
                  <dd>{accountsText(accounts, preview.vcAccountId, preview.asanaAccountId)}</dd>
                </div>
                <div className="facts-row">
                  <dt>Model provider</dt>
                  <dd>{preview.modelProvider.hints[preview.modelProvider.kind]}</dd>
                </div>
              </dl>
            )}
            <PreviewActions title="What the add button will do" actions={preview.actions} />
          </details>
          <ActionError error={error} />
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || preview.problems.length > 0}
              onClick={confirm}
              data-testid="folder-confirm"
            >
              {busy ? 'Adding…' : f ? `Add ${f.relPath}: create ACC's record only` : 'Add the folder'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

// ---- Git origin -------------------------------------------------------------------

export function OriginTab({ status, onFinish }: { status: AddProjectStatus; onFinish?: () => void }) {
  const [url, setUrl] = useState('');
  const [slug, setSlug] = useState('');
  const { accounts, vc, asana, pickVc, setAsana, previewWith, urlChanged, urlMatched } = useFormAccounts();
  const [provider, setProvider] = useState<ProviderFieldValue>(DEFAULT_PROVIDER_VALUE);
  const [providerSet, setProviderSet] = useState(false);
  const [preview, setPreview] = useState<AddClonePreview | null>(null);
  const [result, setResult] = useState<AddCloneResult | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const [shownUrl, setShownUrl] = useState('');

  // Until the server answers for this URL, the browser narrows the picker for the hosts that it knows.
  const current = preview && shownUrl === url.trim() ? preview : null;
  const [match, setMatch] = useState<(RemoteAccountMatch & { url: string }) | null>(null);
  const matched = match && match.url === url.trim() ? match : null;
  const guess = remoteKindOf(url, accounts ?? []);

  // Dave picks the account first, and then one of its repos or a URL (Phase 8 spec section 2, item 17).
  const [source, setSource] = useState<'list' | 'paste'>('paste');
  const listing = vc !== null && source === 'list';
  // A repo from the list belongs to the picked account, so it must not hide the other accounts.
  const remote = listing ? ANY_REMOTE : (current?.remoteKind ?? matched?.remoteKind ?? (guess.kind ? guess : ANY_REMOTE));

  // The URL picks the account as soon as Dave types it (Phase 8 spec section 2, item 14).
  const applyMatch = useRef(urlMatched);
  applyMatch.current = urlMatched;
  const previewed = current !== null;
  useEffect(() => {
    const text = url.trim();
    if (!text || previewed || listing) return;
    let live = true;
    const timer = setTimeout(() => {
      accountsApi.match(text).then(
        (m) => {
          if (!live) return;
          setMatch({ ...m, url: text });
          applyMatch.current(m.suggestedVcAccountId, m.remoteKind);
        },
        // The preview matches the account again, so a failure here needs no message.
        () => undefined,
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, previewed, listing, accounts]);

  const input = (vcAccountId: string | null, asanaAccountId: string | null, prov: ProviderFieldValue | null) => ({
    url: url.trim(),
    vcAccountId,
    asanaAccountId,
    slug: slug.trim() || null,
    modelProvider: prov ? toProviderChoice(prov) : undefined,
  });

  const show = async (e?: FormEvent, over: { vc?: string | null; asana?: string | null; prov?: ProviderFieldValue } = {}) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setStale(false);
    try {
      const prov = over.prov ?? (providerSet ? provider : null);
      const asanaId = over.asana === undefined ? asana : over.asana;
      const result = await previewWith((id) => addApi.previewClone(input(id, asanaId, prov)), over.vc === undefined ? vc : over.vc);
      setPreview(result);
      setShownUrl(url.trim());
      if (!providerSet) {
        setProvider(fromProviderPreview(result.modelProvider));
        setProviderSet(true);
      }
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const useVc = (id: string | null) => {
    pickVc(id);
    // A repo that Dave picked from the last account's list goes away with that account. A URL that he pasted stays.
    if (listing) {
      setUrl('');
      setPreview(null);
      setError(null);
    } else if (preview) void show(undefined, { vc: id });
    if (id === null) setSource('paste');
    else if (listing || !url.trim()) setSource('list');
  };
  const useSource = (next: 'list' | 'paste') => {
    setSource(next);
    // A pasted URL may name a repo that the list lacks, so the list starts without a choice.
    if (next === 'list') {
      // The account is now Dave's choice, even when a URL picked it first.
      pickVc(vc);
      setUrl('');
      setPreview(null);
      setError(null);
    }
  };
  const useAsana = (id: string | null) => {
    setAsana(id);
    if (preview) void show(undefined, { asana: id });
  };

  const useProvider = (next: ProviderFieldValue) => {
    const kindChanged = next.kind !== provider.kind;
    setProvider(next);
    setProviderSet(true);
    if (kindChanged && preview) void show(undefined, { prov: next });
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await addApi.clone(input(vc, asana, providerSet ? provider : null), preview.planKey));
    } catch (err) {
      const body = err instanceof HttpError ? err.body : null;
      const failed = body?.result as AddCloneResult | undefined;
      const fresh = err instanceof HttpError ? err.preview<AddClonePreview>() : null;
      if (failed) setResult(failed);
      else if (fresh) {
        setPreview(fresh);
        setStale(true);
      }
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <section className="panel" aria-labelledby={`${id}-done`} data-testid="clone-result">
        <div className="panel-head">
          <h2 id={`${id}-done`}>{result.ok && result.project ? `ACC added ${result.project.name}.` : 'The clone failed.'}</h2>
          <span className={`tag tag--${result.ok ? 'ok' : 'danger'}`}>{result.ok ? 'cloned' : 'failed'}</span>
        </div>
        <ul className="plain-list">
          {result.messages.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
        {result.ok && result.project && preview?.place && <p className="hint">{volumeOpenHint(preview.place.container, preview.place.workFolder)}</p>}
        <div className="actions">
          {result.project ? (
            <DoneActions projectId={result.project.id} onFinish={onFinish} />
          ) : (
            <>
              <button type="button" className="btn" onClick={() => setResult(null)}>
                Back to the preview
              </button>
              {!onFinish && (
                <Link className="btn" to="/projects">
                  Back to Home
                </Link>
              )}
            </>
          )}
        </div>
      </section>
    );
  }

  return (
    <div className="new-grid">
      <form className="panel" onSubmit={show} aria-labelledby={`${id}-t`}>
        <div className="panel-head">
          <h2 id={`${id}-t`}>Clone a git origin</h2>
        </div>
        <p className="hint">
          ACC clones the repo into the project's own Docker volume, not into your workspace. The project's container mounts only that volume.
        </p>
        {!status.dockerEnabled && (
          <p className="notice" data-testid="no-docker">
            ACC can't reach Docker, so it can't create a project volume right now.
          </p>
        )}
        <AccountPicker
          group="vc"
          nested
          value={vc}
          onChange={useVc}
          remote={remote}
          suggestedId={listing ? null : ((current ?? matched)?.suggestedVcAccountId ?? null)}
          owner={listing ? null : (matched?.owner ?? null)}
        />
        {vc !== null && (
          <fieldset className="field">
            <legend>Repository</legend>
            <div className="choice-row">
              <label className="choice">
                <input type="radio" name={`${id}-source`} checked={source === 'list'} onChange={() => useSource('list')} />
                <span>Pick from this account</span>
              </label>
              <label className="choice">
                <input type="radio" name={`${id}-source`} checked={source === 'paste'} onChange={() => useSource('paste')} />
                <span>Paste a URL</span>
              </label>
            </div>
          </fieldset>
        )}
        {listing ? (
          <RepoPicker
            key={vc}
            accountId={vc}
            value={url}
            onChange={(next) => {
              setUrl(next);
              setPreview(null);
              setError(null);
            }}
          />
        ) : (
          <div className="field">
            <label htmlFor={`${id}-url`}>Clone URL</label>
            <input
              id={`${id}-url`}
              className="mono"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                urlChanged();
              }}
              required
              maxLength={500}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={`${id}-url-hint`}
            />
            <p className="hint" id={`${id}-url-hint`}>
              An https or SSH address for GitHub or Bitbucket, or an ssh URL for the NAS.
            </p>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-slug`}>
            Name <span className="optional">optional</span>
          </label>
          <input
            id={`${id}-slug`}
            className="mono"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            maxLength={63}
            placeholder="ACC proposes one from the repo name"
            aria-describedby={`${id}-slug-hint`}
          />
          <p className="hint" id={`${id}-slug-hint`}>
            Lowercase letters, digits, and dashes. The name also names the volume.
          </p>
        </div>
        <AccountPicker group="asana" nested value={asana} onChange={useAsana} />
        <ProviderField
          name={`${id}-prov`}
          value={provider}
          onChange={useProvider}
          hints={preview?.modelProvider.hints ?? FALLBACK_PROVIDER_HINTS_CLONE}
        />
        {!preview && <ActionError error={error} />}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !url.trim()} data-testid="clone-preview">
            {busy && !preview ? 'Checking…' : 'Show the preview'}
          </button>
          <span className="hint">The preview checks that ACC can read the repo. It writes nothing.</span>
        </div>
      </form>

      {preview && (
        <section className="panel" aria-labelledby={`${id}-p`} data-testid="clone-preview-panel">
          <div className="panel-head">
            <h2 id={`${id}-p`}>Preview</h2>
          </div>
          {stale && (
            <p className="notice" role="status" data-testid="stale-plan">
              The plan changed after you saw it, so ACC cloned nothing. This is the new preview. Check it again before you confirm.
            </p>
          )}
          <p data-testid="clone-summary">{clonePreviewSummary(preview)}</p>
          <PreviewAlerts problems={preview.problems} warnings={preview.warnings} />
          <details className="preview-details" data-testid="clone-details">
            <summary>Show details</summary>
            <dl className="facts" data-testid="clone-facts">
              {preview.place && (
                <>
                  <div className="facts-row">
                    <dt>Storage</dt>
                    <dd>Stored in ACC volume {preview.place.volume}</dd>
                  </div>
                  <div className="facts-row">
                    <dt>Container</dt>
                    <dd>
                      <code className="code-inline">{preview.place.container}</code> mounts the volume at{' '}
                      <code className="code-inline">{preview.place.workFolder}</code>
                    </dd>
                  </div>
                </>
              )}
              {preview.url && (
                <div className="facts-row">
                  <dt>Origin</dt>
                  <dd>
                    <code className="code-inline">{preview.url}</code>
                  </dd>
                </div>
              )}
              <div className="facts-row">
                <dt>Accounts</dt>
                <dd>{accountsText(accounts, preview.vcAccountId, preview.asanaAccountId)}</dd>
              </div>
              <div className="facts-row">
                <dt>Model provider</dt>
                <dd>{preview.modelProvider.hints[preview.modelProvider.kind]}</dd>
              </div>
              {preview.credentials && (
                <div className="facts-row">
                  <dt>Credentials</dt>
                  <dd>{preview.credentials}</dd>
                </div>
              )}
              {preview.contacts && (
                <div className="facts-row">
                  <dt>Network</dt>
                  <dd>{preview.contacts}</dd>
                </div>
              )}
            </dl>
            {preview.command.length > 0 && (
              <>
                <h3 className="rules-title">The clone command</h3>
                <p className="hint">
                  It runs in a throwaway container from <code className="code-inline">{preview.image}</code> that mounts only the new volume.
                </p>
                <pre className="code-block" aria-label="The clone command" data-testid="clone-command">
                  {preview.command.join(' ')}
                </pre>
              </>
            )}
            <PreviewActions title="What the clone button will do" actions={preview.actions} />
          </details>
          <ActionError error={error} />
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || preview.problems.length > 0}
              onClick={confirm}
              data-testid="clone-confirm"
            >
              {busy ? 'Cloning…' : preview.place ? `Clone into the volume ${preview.place.volume}` : 'Clone'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

// ---- The page ------------------------------------------------------------------------

export function AddProjectPage({ tab: fixed }: { tab?: AddWay }) {
  const search = useSearch();
  const asked = fixed ?? new URLSearchParams(search).get('tab');
  const [tab, setTab] = useState<AddWay>(ADD_WAYS.find((w) => w.id === asked)?.id ?? 'folder');
  const [status, setStatus] = useState<AddProjectStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    addApi.status().then(setStatus, (e: Error) => setError(e.message));
  }, []);

  const choose = (t: AddWay) => {
    setTab(t);
    navigate(`/projects/add${t === 'folder' ? '' : `?tab=${t}`}`, { replace: true });
  };

  return (
    <div className="page page-add">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link to="/projects">Projects</Link>
          </li>
          <li aria-current="page">Add project</li>
        </ol>
      </nav>
      <header className="page-head">
        <div className="page-title">
          <h1>Add project</h1>
        </div>
        <p className="page-desc">
          ACC works only with the projects that you add. Pick where this one comes from. Nothing happens until you confirm the preview.
        </p>
      </header>
      <Tabs tabs={ADD_WAYS} value={tab} onChange={choose} label="How to add the project" className="way-tabs" idBase="add">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {!status && !error && tab !== 'new' && <p className="muted">Loading…</p>}
        {status && tab === 'folder' && (
          <FolderTab
            status={status}
            onUseOrigin={() => {
              choose('origin');
              requestAnimationFrame(() => document.getElementById('add-tab-origin')?.focus());
            }}
          />
        )}
        {status && tab === 'origin' && <OriginTab status={status} />}
        {tab === 'new' && <NewProjectFlow />}
      </Tabs>
    </div>
  );
}
