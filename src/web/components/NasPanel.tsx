// The NAS panel on the project page (spec section 6.11, items 8 to 10). It
// puts a project without a remote on the NAS, and it pushes later commits
// there. Each action shows a preview first. The panel stays away when the NAS
// has nothing to do with the project.
import { useCallback, useEffect, useId, useState } from 'react';
import type { NasActionResult, NasLinkPreview, NasProjectStatus, NasPushPreview } from '../../shared/nas-projects';
import { subscribeEvents } from '../api';
import { plural } from '../lib/format';
import { nasApi } from '../nas-api';
import { HttpError } from '../phase3-api';
import { PlanBox } from './PlanBox';

const STALE = 'The project changed after you saw the preview, so ACC did nothing. This is the new preview.';

function Steps({ result }: { result: NasActionResult }) {
  return (
    <div role={result.ok ? 'status' : 'alert'} data-testid="nas-result">
      <ul className={result.ok ? 'plain-list' : 'error-list'}>
        {result.steps.map((s) => (
          <li key={s.step}>{s.message}</li>
        ))}
      </ul>
    </div>
  );
}

function FileList({ summary, files }: { summary: string; files: string[] }) {
  return (
    <details className="preview-seed">
      <summary>{summary}</summary>
      <pre className="code-block" tabIndex={0}>
        {files.slice(0, 500).join('\n')}
        {files.length > 500 && `\nand ${files.length - 500} more`}
      </pre>
    </details>
  );
}

/** Runs a preview or an action, and turns a 409 with a new preview into that preview. */
function usePlan<P>() {
  const [preview, setPreview] = useState<P | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setStale(false);
    setError(null);
    try {
      await fn();
    } catch (err) {
      const fresh = err instanceof HttpError ? err.preview<P>() : null;
      if (fresh) {
        setPreview(fresh);
        setStale(true);
      } else setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { preview, setPreview, stale, busy, error, run };
}

function LinkForm({ projectId, status, onDone }: { projectId: number; status: NasProjectStatus; /** Null clears the last result when a new preview starts. */ onDone: (r: NasActionResult | null) => void }) {
  const [accountId, setAccountId] = useState(status.suggestedAccountId ?? '');
  const [repoName, setRepoName] = useState(status.suggestedRepoName);
  const plan = usePlan<NasLinkPreview>();
  const { preview } = plan;
  const id = useId();
  /** What Dave just ticked. The box shows it while ACC makes the new preview. */
  const [wantSecrets, setWantSecrets] = useState(false);
  const show = (includeSecrets: boolean) => {
    setWantSecrets(includeSecrets);
    onDone(null);
    return plan.run(async () => plan.setPreview(await nasApi.previewLink(projectId, { accountId, repoName, includeSecrets })));
  };
  const confirm = () =>
    plan.run(async () => {
      const r = await nasApi.link(projectId, { accountId: preview!.accountId, repoName: preview!.repoName, includeSecrets: preview!.includeSecrets }, preview!.planKey);
      plan.setPreview(null);
      onDone(r);
    });

  return (
    <>
      <p className="hint">This project has no git remote. ACC can create a repo for it on your NAS and push the project there.</p>
      {status.accounts.length > 1 && (
        <div className="field">
          <label htmlFor={`${id}-a`}>NAS account</label>
          <select id={`${id}-a`} value={accountId} disabled={plan.busy || !!preview} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Pick an account</option>
            {status.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="field">
        <label htmlFor={`${id}-n`}>Repo name on the NAS</label>
        <input id={`${id}-n`} className="mono" value={repoName} disabled={plan.busy || !!preview} onChange={(e) => setRepoName(e.target.value)} autoComplete="off" spellCheck={false} />
      </div>
      {!preview && (
        <div className="actions">
          <button type="button" className="btn" disabled={plan.busy || !accountId || !repoName.trim()} onClick={() => void show(false)}>
            {plan.busy ? 'Reading the folder and the NAS…' : 'Show the NAS preview'}
          </button>
        </div>
      )}
      {preview && (
        <PlanBox
          title="What ACC will do"
          actions={preview.actions}
          problems={preview.problems}
          warnings={preview.warnings}
          problemTitle="ACC can't put the project on the NAS yet"
          staleText={plan.stale ? STALE : null}
          confirmLabel="Put this project on the NAS"
          busyLabel="Working…"
          busy={plan.busy}
          onConfirm={() => void confirm()}
          onCancel={() => plan.setPreview(null)}
          testId="nas-link-preview"
        >
          {preview.files.length > 0 && <FileList summary={`Show the ${plural(preview.files.length, 'file')} in the first commit`} files={preview.files} />}
          {preview.secrets.length > 0 && (
            <>
              <FileList summary={`Show the ${plural(preview.secrets.length, 'file')} that may hold secrets`} files={preview.secrets} />
              <label className="choice">
                <input type="checkbox" checked={plan.busy ? wantSecrets : preview.includeSecrets} disabled={plan.busy} onChange={(e) => void show(e.target.checked)} />
                <span>Commit the files that may hold secrets too</span>
              </label>
            </>
          )}
        </PlanBox>
      )}
      {plan.error && (
        <p role="alert" className="error">
          {plan.error}
        </p>
      )}
    </>
  );
}

function PushForm({ projectId, status, onDone }: { projectId: number; status: NasProjectStatus; /** Null clears the last result when a new preview starts. */ onDone: (r: NasActionResult | null) => void }) {
  const [picked, setPicked] = useState(status.branches[0] ?? '');
  const branch = status.branches.includes(picked) ? picked : (status.branches[0] ?? '');
  const plan = usePlan<NasPushPreview>();
  const { preview } = plan;
  const id = useId();
  const show = () => {
    onDone(null);
    return plan.run(async () => plan.setPreview(await nasApi.previewPush(projectId, { branch })));
  };
  const confirm = () =>
    plan.run(async () => {
      const r = await nasApi.push(projectId, { branch: preview!.branch }, preview!.planKey);
      plan.setPreview(null);
      onDone(r);
    });
  const nothing = preview !== null && preview.upToDate && preview.problems.length === 0;

  return (
    <>
      <p className="hint">Agents have no login for the NAS. ACC pushes their commits when you press the button.</p>
      <div className="field">
        <label htmlFor={`${id}-b`}>Branch</label>
        <select id={`${id}-b`} value={branch} disabled={plan.busy || (!!preview && !nothing)} onChange={(e) => (setPicked(e.target.value), plan.setPreview(null))}>
          {status.branches.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
      </div>
      {nothing && (
        <div className="notice" role="status" data-testid="nas-up-to-date">
          <p>The NAS already has every commit of &ldquo;{preview.branch}&rdquo;.</p>
          {preview.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {(!preview || nothing) && (
        <div className="actions">
          <button type="button" className="btn" disabled={plan.busy || !branch} onClick={() => void show()}>
            {plan.busy ? 'Reading the NAS…' : 'Check for commits to push'}
          </button>
        </div>
      )}
      {preview && !nothing && (
        <PlanBox
          title="What ACC will do"
          actions={preview.actions}
          problems={preview.problems}
          warnings={preview.warnings}
          problemTitle="ACC can't push this branch"
          staleText={plan.stale ? STALE : null}
          confirmLabel={`Push ${preview.branch} to the NAS`}
          busyLabel="Pushing…"
          busy={plan.busy}
          onConfirm={() => void confirm()}
          onCancel={() => plan.setPreview(null)}
          testId="nas-push-preview"
        >
          {preview.commits.length > 0 && (
            <FileList
              summary={preview.commitCount > preview.commits.length ? `Show the newest ${preview.commits.length} commits` : `Show the ${plural(preview.commits.length, 'commit')}`}
              files={preview.commits.map((c) => `${c.sha.slice(0, 7)} ${c.subject}`)}
            />
          )}
        </PlanBox>
      )}
      {plan.error && (
        <p role="alert" className="error">
          {plan.error}
        </p>
      )}
    </>
  );
}

export function NasPanel({ projectId }: { projectId: number }) {
  const [status, setStatus] = useState<NasProjectStatus | null>(null);
  const [result, setResult] = useState<NasActionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const load = useCallback(() => {
    nasApi.status(projectId).then(
      (s) => {
        setStatus(s);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId]);
  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if ((e.type === 'project.updated' || e.type.startsWith('task.')) && (e.data as { projectId?: number }).projectId === projectId) load();
    });
  }, [load, projectId]);
  const done = (r: NasActionResult | null) => {
    setResult(r);
    if (r) load();
  };

  if (!error && !result && (!status || (status.mode === 'none' && !status.reason))) return null;
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="nas-panel">
      <div className="panel-head">
        <h2 id={`${id}-t`}>NAS</h2>
      </div>
      {error && <p className="notice">ACC could not read the project&rsquo;s NAS state: {error}</p>}
      {result && <Steps result={result} />}
      {status?.reason && <p className="hint">{status.reason}</p>}
      {status?.mode === 'link' && <LinkForm projectId={projectId} status={status} onDone={done} />}
      {status?.mode === 'push' && <PushForm projectId={projectId} status={status} onDone={done} />}
    </section>
  );
}
