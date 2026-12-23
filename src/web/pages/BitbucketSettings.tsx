// The Bitbucket section of Settings (milestone M19). Bitbucket is a work host
// only. ACC keeps the API token in a file in its data volume, never in SQLite,
// and no route sends it back. The token field clears after every save.
//
// BitbucketVolumeSection (milestone M24, spec sections 6.10 item 6 and 12
// item 51) shows what the shared bitbucket-config volume holds and fills it
// from this token, the way GitHubVolumes fills a split login volume. The
// fill previews first in full sentences and confirms with the preview's key.
// A 409 answer shows the new preview and writes nothing (anti-goal 2).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BitbucketFillPreview, BitbucketStatus, BitbucketVolumeReport, BitbucketVolumeStatus } from '../../shared/bitbucket';
import { bitbucketApi, bitbucketVolumeApi } from '../add-api';
import { localTime } from '../lib/format';
import { canPreviewFill, fillConfirmLabel, holdsText, previewFillLabel, volumeTag } from '../lib/bitbucket-logic';
import { HttpError } from '../phase3-api';
import { Message, type Msg } from './SettingsSections';

export function BitbucketSection() {
  const [status, setStatus] = useState<BitbucketStatus | null>(null);
  const [draft, setDraft] = useState({ email: '', workspace: '', projectKey: '' });
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const adopt = useCallback((s: BitbucketStatus) => {
    setStatus(s);
    setDraft({ email: s.email ?? '', workspace: s.workspace ?? '', projectKey: s.projectKey ?? '' });
  }, []);

  useEffect(() => {
    bitbucketApi.get().then(adopt, (e: Error) => setMsg({ text: e.message, error: true }));
  }, [adopt]);

  const run = (p: Promise<void>) => {
    setBusy(true);
    p.catch((e: Error) => setMsg({ text: e.message, error: true })).finally(() => setBusy(false));
  };

  const save = () =>
    run(
      bitbucketApi
        .save({
          ...(token.trim() ? { token: token.trim() } : {}),
          email: draft.email.trim(),
          workspace: draft.workspace.trim(),
          projectKey: draft.projectKey.trim() || null,
        })
        .then((s) => {
          // The token field clears at once. ACC never shows a saved token again.
          setToken('');
          adopt(s);
          setMsg({ text: 'ACC saved the Bitbucket settings. Press "Test the connection" to check the token.', error: false });
        }),
    );

  const test = () =>
    run(
      bitbucketApi.test().then(async (r) => {
        setMsg({ text: r.message, error: !r.ok });
        adopt(await bitbucketApi.get());
      }),
    );

  const remove = () =>
    run(
      bitbucketApi.remove().then(async () => {
        setToken('');
        adopt(await bitbucketApi.get());
        setMsg({ text: 'ACC removed the Bitbucket token and settings.', error: false });
      }),
    );

  const refused = Boolean(status?.lastTest && !status.lastTest.ok);
  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="bitbucket-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Bitbucket</h2>
        {status && (
          <span className={`tag tag--${status.configured ? (refused ? 'danger' : 'ok') : 'neutral'}`}>
            {status.configured ? (refused ? 'token refused' : 'token saved') : 'no token'}
          </span>
        )}
      </div>
      <p className="hint">
        Work projects can use Bitbucket as their origin. ACC creates new repos through the Bitbucket Cloud API, and it clones and pushes over https
        with this token. ACC keeps the token in a file in its data volume and never shows it again.
      </p>
      {status?.configured && (
        <dl className="facts">
          <div className="facts-row">
            <dt>Saved</dt>
            <dd>{localTime(status.savedAt)}</dd>
          </div>
          {status.lastTest && (
            <div className="facts-row">
              <dt>Last test</dt>
              <dd>
                {localTime(status.lastTest.at)}: {status.lastTest.message}
              </dd>
            </div>
          )}
        </dl>
      )}
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="field form-grid-wide">
          <label htmlFor={`${id}-tok`}>API token</label>
          <input
            id={`${id}-tok`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={status?.configured ? 'Paste a new token to replace it' : 'Paste a Bitbucket API token'}
            aria-describedby={`${id}-tok-hint`}
          />
          <p className="hint" id={`${id}-tok-hint`}>
            Leave the field empty to keep the saved token. The token needs the scopes that read the workspace and create and write repos.
          </p>
        </div>
        <div className="field form-grid-wide">
          <label htmlFor={`${id}-email`}>Atlassian account email</label>
          <input
            id={`${id}-email`}
            type="email"
            autoComplete="off"
            value={draft.email}
            onChange={(e) => setDraft({ ...draft, email: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-ws`}>Workspace</label>
          <input
            id={`${id}-ws`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={draft.workspace}
            onChange={(e) => setDraft({ ...draft, workspace: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-key`}>
            Project key <span className="optional">optional</span>
          </label>
          <input
            id={`${id}-key`}
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={draft.projectKey}
            onChange={(e) => setDraft({ ...draft, projectKey: e.target.value })}
          />
        </div>
        <div className="actions form-grid-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy} data-testid="bitbucket-save">
            Save the Bitbucket settings
          </button>
          {status?.configured && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={test} data-testid="bitbucket-test">
                Test the connection
              </button>
              <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={remove}>
                Remove the token
              </button>
            </>
          )}
        </div>
      </form>
      <Message msg={msg} />
      <BitbucketVolumeSection />
    </section>
  );
}

// ---- The shared bitbucket-config volume (milestone M24, spec sections 6.10 item 6 and 12 item 51) ----

function BitbucketVolumeSection() {
  const [report, setReport] = useState<BitbucketVolumeReport | null>(null);
  const [preview, setPreview] = useState<BitbucketFillPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const id = useId();

  const load = useCallback((p: Promise<BitbucketVolumeReport>) => {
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
    void load(bitbucketVolumeApi.report());
  }, [load]);

  // While the image builds, check every five seconds.
  const building = report?.image.building ?? false;
  useEffect(() => {
    if (!building) return;
    const t = setInterval(() => {
      bitbucketVolumeApi.report().then(
        (r) => {
          setReport(r);
          if (!r.image.building) void load(bitbucketVolumeApi.check());
        },
        () => {},
      );
    }, 5000);
    return () => clearInterval(t);
  }, [building, load]);

  useEffect(() => {
    if (preview) previewRef.current?.focus();
  }, [preview]);

  const build = () => {
    setBusy(true);
    bitbucketVolumeApi
      .buildImage()
      .then(
        (image) => setReport((r) => (r ? { ...r, image } : r)),
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  const close = () => {
    setPreview(null);
    setStale(false);
    requestAnimationFrame(() => openRef.current?.focus());
  };

  const open = () => {
    setBusy(true);
    setMsg(null);
    bitbucketVolumeApi
      .preview()
      .then(
        (p) => {
          setPreview(p);
          setStale(false);
          setReport((r) => (r ? { ...r, status: p.current } : r));
        },
        (e: Error) => setMsg({ text: e.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    bitbucketVolumeApi
      .fill(preview.planKey)
      .then(
        (r) => {
          setMsg({ text: r.result.message, error: !r.result.ok });
          setReport((rep) => (rep ? { ...rep, status: r.result.status } : rep));
          close();
        },
        (e: Error) => {
          if (e instanceof HttpError && e.status === 409) {
            const fresh = e.preview<BitbucketFillPreview>();
            if (fresh) {
              setPreview(fresh);
              setStale(true);
              setReport((rep) => (rep ? { ...rep, status: fresh.current } : rep));
              return;
            }
          }
          const result = (e instanceof HttpError ? (e.body?.result as { status?: BitbucketVolumeStatus } | undefined) : undefined)?.status;
          if (result) setReport((rep) => (rep ? { ...rep, status: result } : rep));
          setMsg({ text: e.message, error: true });
          close();
        },
      )
      .finally(() => setBusy(false));
  };

  const status = report?.status ?? null;
  const tag = status ? volumeTag(status.state) : null;

  return (
    <div className="subsection" data-testid="bitbucket-volume" aria-labelledby={`${id}-t`} role="group">
      <div className="subsection-head">
        <h3 id={`${id}-t`}>Login volume for ACC containers</h3>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void load(bitbucketVolumeApi.check())} data-testid="bitbucket-volume-check">
          Check again
        </button>
      </div>
      <p className="hint">
        An ACC container with the Bitbucket login add-on mounts this one shared volume. ACC fills it from the token above. The check reads only the
        credential file&rsquo;s user name and host, in a throwaway container with no network, and never reads the token.
        {report && <> Last checked {localTime(report.checkedAt)}.</>}
      </p>
      {report && !report.image.ready && (
        <div className="decision" data-testid="bitbucket-volume-image">
          {report.image.building ? (
            <p role="status">ACC is building the {report.image.tag} image. This takes several minutes, and the page checks again when it is done.</p>
          ) : (
            <>
              <p>
                ACC reads and fills the volume in throwaway containers from the <code className="code-inline">{report.image.tag}</code> image, and that
                image is not built yet. ACC also builds it the first time it starts an ACC container.
              </p>
              {report.image.error && <p className="error">The last build failed: {report.image.error}</p>}
              <div className="actions">
                <button type="button" className="btn btn-sm" disabled={busy} onClick={build} data-testid="bitbucket-volume-build">
                  Build the {report.image.tag} image
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {!status ? (
        msg ? null : (
          <p className="muted">Checking the login volume…</p>
        )
      ) : (
        <div className="bb-volume" data-testid="bitbucket-volume-status">
          <div className="subsection-head">
            {/* Not a heading: the section above already has one, and the page's "Bitbucket" heading must stay the page's only one with that word. */}
            <span className="setting-name">
              Volume <code className="code-inline">{status.volume}</code>
            </span>
            {tag && <span className={`tag tag--${tag.tone}`}>{tag.text}</span>}
          </div>
          <dl className="facts">
            <div className="facts-row">
              <dt>Holds</dt>
              <dd className="mono">{holdsText(status)}</dd>
            </div>
          </dl>
          <p className="hint">{status.message}</p>

          {preview && (
            <div className="change-preview gh-fill-preview" ref={previewRef} tabIndex={-1} aria-labelledby={`${id}-p`} data-testid="bitbucket-volume-preview">
              <div className="subsection-head">
                <h4 id={`${id}-p`}>Fill {preview.volume}</h4>
              </div>
              {stale && (
                <p className="notice" role="status" data-testid="bitbucket-volume-stale">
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
                  data-testid="bitbucket-volume-confirm"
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
                disabled={busy || !canPreviewFill(status)}
                onClick={open}
                data-testid="bitbucket-volume-preview-open"
              >
                {previewFillLabel(status)}
              </button>
            </div>
          )}
        </div>
      )}
      <div data-testid="bitbucket-volume-message">
        <Message msg={msg} />
      </div>
    </div>
  );
}
