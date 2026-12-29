// Removing a project from ACC (milestone M19). Removal never deletes files
// silently. A workspace folder stays as it is. A volume project keeps its
// volume unless Dave ticks the box and types the volume's exact name, because
// the files in the volume are lost unless they were pushed.
import { useId, useState } from 'react';
import type { RemoveProjectPreview } from '../../shared/add-project';
import type { Project } from '../../shared/types';
import { addApi } from '../add-api';
import { HttpError } from '../phase3-api';
import { navigate } from '../router';

export function RemoveProjectPanel({ project }: { project: Project }) {
  const isVolume = project.storage === 'volume';
  const [deleteVolume, setDeleteVolume] = useState(false);
  const [typed, setTyped] = useState('');
  const [preview, setPreview] = useState<RemoveProjectPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const show = async (del: boolean = deleteVolume) => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await addApi.previewRemove(project.id, del));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleDelete = (v: boolean) => {
    setDeleteVolume(v);
    setTyped('');
    if (preview) void show(v);
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await addApi.remove(project.id, preview.deleteVolume, preview.planKey, preview.deleteVolume ? typed.trim() : null);
      navigate('/projects');
    } catch (err) {
      const fresh = err instanceof HttpError ? err.preview<RemoveProjectPreview>() : null;
      if (fresh) setPreview(fresh);
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const volumeConfirmed = !preview?.deleteVolume || typed.trim() === preview.volume;
  const label = preview?.deleteVolume ? `Remove ${project.name} and delete the volume ${preview.volume}` : `Remove ${project.name} from ACC`;

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="remove-project">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Remove project</h2>
      </div>
      <p className="hint">
        {isVolume
          ? `ACC stops listing the project. It keeps the volume ${project.volumeName ?? ''} unless you choose to delete it.`
          : 'ACC stops listing the project. It changes no file in the folder, and you can add the folder again later.'}
      </p>
      {isVolume && (
        <label className="choice">
          <input type="checkbox" checked={deleteVolume} onChange={(e) => toggleDelete(e.target.checked)} data-testid="remove-delete-volume" />
          <span>Also delete the volume {project.volumeName}</span>
        </label>
      )}
      {!preview && (
        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void show()} data-testid="remove-preview">
            Show the removal preview
          </button>
        </div>
      )}
      {preview && (
        <>
          {preview.actions.length > 0 && (
            <ol className="preview-actions" aria-label="What the remove button will do">
              {preview.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
          )}
          {preview.problems.length > 0 && (
            <ul className="error-list" role="alert">
              {preview.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {preview.warnings.length > 0 && (
            <div className="notice">
              <ul className="plain-list">
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          {preview.deleteVolume && preview.volume && (
            <div className="field" data-testid="remove-volume-confirm">
              <label htmlFor={`${id}-confirm`}>
                Type <code className="code-inline">{preview.volume}</code> to confirm that the files will be lost unless they were pushed
              </label>
              <input
                id={`${id}-confirm`}
                className="mono"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || preview.problems.length > 0 || !volumeConfirmed}
              onClick={confirm}
              data-testid="remove-confirm"
            >
              {busy ? 'Removing…' : label}
            </button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setPreview(null)}>
              Keep the project
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}
