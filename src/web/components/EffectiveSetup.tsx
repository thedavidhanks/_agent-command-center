// "What the running runtime sees" on the project settings page (spec section
// 6.12, item 4, and milestone M17). The server reads the runtime with one
// read-only docker exec. It never starts a runtime. The panel shows the
// result next to what the project's files say and marks each difference.
import { useCallback, useEffect, useId, useState } from 'react';
import type { EffectiveSetupResult, RuntimeSettingsFile, SetupItemKind, SetupRow } from '../../shared/effective-setup';
import { localTime } from '../lib/format';
import { KIND_TITLE, MARK_LABEL, rowMark, rowsOfKind, setupHeadline, sourceLabel } from '../lib/runtime-logic';
import { Link } from '../router';
import { runtimeApi } from '../runtime-api';

const KINDS: SetupItemKind[] = ['plugin', 'skill', 'agent', 'mcp'];

const SCOPE_TITLE: Record<RuntimeSettingsFile['scope'], string> = {
  user: 'User settings',
  project: 'Project settings',
  local: 'Local project settings',
};

function settingsSentence(f: RuntimeSettingsFile): string {
  if (!f.exists) return 'The runtime has no such file.';
  if (f.error) return f.error;
  const parts = [
    `It turns on ${f.enabledPlugins.length === 1 ? '1 plugin' : `${f.enabledPlugins.length} plugins`}.`,
    `It has ${f.permissions.allow} allow, ${f.permissions.deny} deny, and ${f.permissions.ask} ask rules.`,
  ];
  if (f.permissions.defaultMode) parts.push(`Its default permission mode is ${f.permissions.defaultMode}.`);
  if (f.envNames.length > 0) parts.push(`It sets the variables ${f.envNames.join(', ')}. ACC does not show their values.`);
  if (f.hookEvents.length > 0) parts.push(`It has hooks for ${f.hookEvents.join(', ')}.`);
  if (f.model) parts.push(`It picks the model ${f.model}.`);
  return parts.join(' ');
}

function RowTable({ rows, kind }: { rows: SetupRow[]; kind: SetupItemKind }) {
  const id = useId();
  const list = rowsOfKind(rows, kind);
  if (list.length === 0) return null;
  return (
    <div className="setup-group">
      <h3 id={`${id}-t`}>{KIND_TITLE[kind]}</h3>
      <div className="table-scroll">
        <table className="table setup-table" aria-labelledby={`${id}-t`}>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">In the files</th>
              <th scope="col">In the runtime</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              const mark = rowMark(r);
              return (
                <tr key={`${r.plugin ?? ''}/${r.name}`} className={`setup-row setup-row--${mark}`} data-testid="setup-row" data-mark={mark}>
                  <td className="setup-name">
                    <span className="setup-item">{r.name}</span>
                    {r.plugin && kind !== 'plugin' && <span className="hint setup-plugin">from {r.plugin}</span>}
                    {mark !== 'both' && <span className={`state-tag state-tag--${mark === 'missing' ? 'missing' : 'extra'}`}>{MARK_LABEL[mark]}</span>}
                    {/* A missing row's note already stands in the differences list above. */}
                    {r.note && mark !== 'missing' && <span className="hint setup-note">{r.note}</span>}
                  </td>
                  <td>{r.inFiles ? 'Yes' : 'No'}</td>
                  <td>{r.inRuntime ? `Yes, from ${sourceLabel(r)}` : 'No'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function EffectiveSetupPanel({ projectId }: { projectId: number }) {
  const [result, setResult] = useState<EffectiveSetupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const id = useId();

  const read = useCallback(() => {
    setLoading(true);
    runtimeApi
      .effectiveSetup(projectId)
      .then(
        (r) => {
          setResult(r);
          setError(null);
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setLoading(false));
  }, [projectId]);

  useEffect(() => {
    read();
  }, [read]);

  const setup = result?.setup ?? null;
  const fileDiffs = result?.differences.filter((d) => d.kind === 'file') ?? [];

  return (
    <section className="panel" aria-labelledby={`${id}-t`} aria-busy={loading} data-testid="effective-setup">
      <div className="panel-head">
        <h2 id={`${id}-t`}>What the running runtime sees</h2>
        <span className="tag">read-only</span>
        <div className="panel-tools">
          <button type="button" className="btn btn-sm" onClick={read} disabled={loading} data-testid="read-runtime">
            {loading ? 'Reading…' : 'Read again'}
          </button>
        </div>
      </div>
      {!result && !error && <p className="muted">ACC is reading the runtime…</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {result && !result.running && (
        <p className="notice" role="status" data-testid="runtime-not-running">
          {result.message}{' '}
          <Link to={`/projects/${projectId}`}>Open the project page</Link>.
        </p>
      )}
      {result?.running && result.error && (
        <p role="alert" className="error">
          {result.error}
        </p>
      )}
      {result?.running && setup && result.container && (
        <>
          <p className="hint">
            ACC read <code className="code-inline">{result.container.name}</code> as {result.container.remoteUser} at {localTime(result.readAt)}. It only reads
            files and folder names. The sections below show what the project's files say.
          </p>
          <div className="setup-summary" role="status" data-testid="setup-summary">
            {setupHeadline(setup.rows, fileDiffs.length).map((s) => (
              <p key={s}>{s}</p>
            ))}
          </div>
          {result.differences.length > 0 && (
            <ul className="setup-differences" aria-label="Differences" data-testid="setup-differences">
              {result.differences.map((d) => (
                <li key={`${d.kind}/${d.name}`}>
                  <span className={`state-tag state-tag--${d.status === 'missing' ? 'missing' : 'changed'}`}>{d.status === 'missing' ? 'Missing' : 'Differs'}</span>
                  <span>{d.sentence}</span>
                </li>
              ))}
            </ul>
          )}
          {KINDS.map((k) => (
            <RowTable key={k} rows={setup.rows} kind={k} />
          ))}
          <div className="setup-group">
            <h3>Settings files in the runtime</h3>
            <ul className="plain-list setup-files">
              {setup.settingsFiles.map((f) => (
                <li key={f.scope}>
                  <span className="setup-item">{SCOPE_TITLE[f.scope]}</span> <code className="code-inline">{f.path}</code>
                  <span className="hint setup-note">{settingsSentence(f)}</span>
                </li>
              ))}
            </ul>
          </div>
          {setup.skipped.map((s) => (
            <p key={s} className="notice">
              {s}
            </p>
          ))}
        </>
      )}
    </section>
  );
}
