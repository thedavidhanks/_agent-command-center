// M15 sections of the settings page.
//
// 1. HookSection installs the outside-session hook (spec section 6.7, items
//    6 to 15, and anti-goal 2). The dev container install shows each file's
//    unified diff with the secret hidden. Its apply button names every file
//    and sends the preview's token. A 409 answer shows the new preview and
//    writes nothing. The host install shows the steps, the paths, the settings
//    fragment, and download links, because ACC can't write the host's files.
// 2. JudgeLimitSection holds the daily limit on judge runs (spec sections 6.16
//    item 7 and 6.19 item 12).
import { useCallback, useEffect, useId, useState } from 'react';
import type { JudgeStatus, ReviewSettingsValue } from '../../shared/review';
import { CopyButton } from '../components/CopyButton';
import { formatCost, localTime } from '../lib/format';
import { containerInstallState, installApplyLabel, installChangeSentence, seenSentence } from '../lib/review-logic';
import { HttpError } from '../phase3-api';
import {
  hookApi,
  HOOK_CONFIG_URL,
  HOOK_FILE_URL,
  reviewApi,
  type HookInstallPreview,
  type HookStatus,
  type HostCheck,
  type HostInstructions,
} from '../review-api';
import { DiffView } from './TaskPage';

type Msg = { text: string; error: boolean } | null;

function Message({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return (
    <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'}>
      {msg.text}
    </p>
  );
}

// ---- The dev container install ------------------------------------------------------

function ContainerInstall({ status, onChanged }: { status: HookStatus; onChanged: () => void }) {
  const [preview, setPreview] = useState<HookInstallPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();
  const c = status.container;
  const state = containerInstallState(c);

  const open = (action: 'install' | 'uninstall', markStale = false): Promise<void> => {
    setBusy(true);
    if (!markStale) setMsg(null);
    return hookApi.previewContainer(action).then(
      (p) => {
        setPreview(p);
        setStale(markStale);
      },
      (e: Error) => setMsg({ text: e.message, error: true }),
    ).finally(() => setBusy(false));
  };

  const apply = () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    hookApi.applyContainer(preview.action, preview.token).then(
      () => {
        setMsg({
          text:
            preview.action === 'install'
              ? 'ACC installed the hook. Every container that mounts the shared Claude settings folder now sends its prompts here.'
              : 'ACC removed the hook. VS Code sessions in dev containers no longer send their prompts here.',
          error: false,
        });
        setPreview(null);
        setStale(false);
        onChanged();
      },
      (e: Error) => {
        if (e instanceof HttpError && e.status === 409) {
          // The files changed since the preview. ACC wrote nothing. Show the new plan.
          return open(preview.action, true);
        }
        setMsg({ text: e.message, error: true });
      },
    ).finally(() => setBusy(false));
  };

  const real = preview ? preview.changes.filter((ch) => ch.action !== 'unchanged') : [];

  return (
    <div className="subsection" data-testid="hook-container">
      <div className="subsection-head">
        <h3 id={`${id}-t`}>Dev containers</h3>
        <span className={`tag tag--${state.tone}`}>{state.tag}</span>
      </div>
      <p className="hint">
        This install writes the hook and its settings entry into the shared Claude settings folder, so every dev container that mounts it gets the hook.
        {c.target && (
          <>
            {' '}
            The folder is <code className="code-inline">{c.target}</code>.
          </>
        )}
      </p>
      <ul className="plain-list hint">
        {state.sentences.map((s) => (
          <li key={s}>{s}</li>
        ))}
        <li>{seenSentence('test request', c.lastPing, localTime)}</li>
        <li>{seenSentence('prompt', c.lastRequest, localTime)}</li>
      </ul>

      {preview && (
        <div className="change-preview" data-testid="hook-preview">
          {stale && (
            <p className="notice" role="status" data-testid="hook-stale">
              A file changed after you saw the preview, so ACC wrote nothing. This is the new preview. Check it again before you apply.
            </p>
          )}
          {preview.notes.map((n) => (
            <p key={n} className="notice" data-testid="dev-instance-warning">
              {n}
            </p>
          ))}
          <ol className="preview-actions">
            {preview.changes.map((ch) => (
              <li key={ch.path}>{installChangeSentence(ch)}</li>
            ))}
            {preview.url && <li>The installed hook calls {preview.url} with this instance&rsquo;s secret. The diff hides the secret.</li>}
          </ol>
          {real.map((ch) => (
            <div key={ch.path} className="file-change">
              <h4 className="file-title">
                <code className="code-inline">{ch.path}</code> {ch.action === 'create' ? 'is new' : ch.action === 'delete' ? 'goes away' : 'changes'}
              </h4>
              <DiffView diff={{ diff: ch.diff, truncated: false }} />
            </div>
          ))}
          {real.length === 0 && <p className="hint">Every file is already as the {preview.action} wants it.</p>}
        </div>
      )}

      <Message msg={msg} />

      <div className="actions">
        {!preview ? (
          <>
            <button type="button" className="btn" disabled={busy || !c.available} onClick={() => void open('install')} data-testid="hook-preview-install">
              Preview the install
            </button>
            <button type="button" className="btn btn-quiet" disabled={busy || !c.available} onClick={() => void open('uninstall')}>
              Preview the removal
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-primary btn-start" disabled={busy || real.length === 0} onClick={apply} data-testid="hook-apply">
              {busy ? 'Writing…' : installApplyLabel(preview.changes)}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                setPreview(null);
                setStale(false);
              }}
            >
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ---- The host install ------------------------------------------------------------------

function HostInstall({ status }: { status: HookStatus }) {
  const [steps, setSteps] = useState<HostInstructions | null>(null);
  const [platform, setPlatform] = useState<'windows' | 'mac'>('windows');
  const [check, setCheck] = useState<HostCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();

  useEffect(() => {
    hookApi.host().then(setSteps, (e: Error) => setMsg({ text: e.message, error: true }));
  }, []);

  const runCheck = () => {
    setBusy(true);
    setMsg(null);
    hookApi
      .checkHost()
      .then(setCheck, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  const p = steps ? steps[platform] : null;
  const fragment = steps ? steps.settingsFragment[platform] : '';
  const lastPing = check ? check.lastPing : status.host.lastPing;
  const lastRequest = check ? check.lastRequest : status.host.lastRequest;

  return (
    <div className="subsection" data-testid="hook-host">
      <div className="subsection-head">
        <h3>Sessions on the host</h3>
        <span className={`tag tag--${lastPing ? 'ok' : 'neutral'}`}>{lastPing ? 'test request seen' : 'not checked'}</span>
      </div>
      <p className="hint">
        ACC can&rsquo;t write your host&rsquo;s Claude settings from its container. Make this change yourself, then press Check. The hook calls{' '}
        <code className="code-inline">{status.hostUrl}</code>.
      </p>
      {!steps ? (
        <Message msg={msg} />
      ) : (
        <>
          <div className="segmented" role="group" aria-label="Your computer">
            <button type="button" aria-pressed={platform === 'windows'} onClick={() => setPlatform('windows')}>
              Windows
            </button>
            <button type="button" aria-pressed={platform === 'mac'} onClick={() => setPlatform('mac')}>
              macOS
            </button>
          </div>
          {p && (
            <dl className="facts" aria-label={`Paths on ${platform === 'windows' ? 'Windows' : 'macOS'}`}>
              <div className="facts-row">
                <dt>Settings file</dt>
                <dd>
                  <code className="code-inline">{p.settingsPath}</code>
                </dd>
              </div>
              <div className="facts-row">
                <dt>Hook program</dt>
                <dd>
                  <code className="code-inline">{p.hookPath}</code>
                </dd>
              </div>
              <div className="facts-row">
                <dt>Hook config</dt>
                <dd>
                  <code className="code-inline">{p.configPath}</code>
                </dd>
              </div>
            </dl>
          )}
          <ol className="setup-steps">
            {steps.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <div className="actions">
            <a className="btn btn-sm" href={HOOK_FILE_URL} download="permission-hook.cjs">
              Download permission-hook.cjs
            </a>
            <a className="btn btn-sm" href={HOOK_CONFIG_URL} download="permission-hook.json">
              Download permission-hook.json
            </a>
          </div>
          <p className="hint">The config file holds this instance&rsquo;s secret. Keep it private, and never paste it into a chat.</p>
          <div>
            <div className="subsection-head">
              <span className="prompt-label" id={`${id}-frag`}>
                Add this under &ldquo;hooks&rdquo; in settings.json
              </span>
              <CopyButton text={fragment} what="the settings fragment" />
            </div>
            <pre className="code-block" aria-labelledby={`${id}-frag`} data-testid="hook-fragment">
              {fragment}
            </pre>
          </div>
          {p && (
            <div>
              <span className="prompt-label">Then run the check on the host</span>
              <div className="fix">
                <code className="code-inline">{p.checkCommand}</code>
                <CopyButton text={p.checkCommand} what="the check command" />
              </div>
            </div>
          )}
          <ul className="plain-list hint" data-testid="host-seen">
            <li>{seenSentence('test request', lastPing, localTime)}</li>
            <li>{seenSentence('prompt', lastRequest, localTime)}</li>
          </ul>
          {check?.settings && (
            <div className="scope-note" data-testid="host-settings-check">
              {check.settings.error ? (
                <p>ACC could not read {check.settings.path}: {check.settings.error}</p>
              ) : check.settings.installed ? (
                <p>The host&rsquo;s settings.json holds the ACC hook entry.</p>
              ) : (
                <>
                  <p>The host&rsquo;s settings.json has no ACC hook entry yet. This is the change to make:</p>
                  <DiffView diff={{ diff: check.settings.diff, truncated: false }} />
                </>
              )}
            </div>
          )}
          {check && !check.settings && <p className="hint">ACC can&rsquo;t read the host&rsquo;s settings.json, so the test request is the only check.</p>}
          <Message msg={msg} />
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={runCheck} data-testid="host-check">
              Check
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function HookSection() {
  const [status, setStatus] = useState<HookStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const load = useCallback(() => {
    hookApi.status().then(
      (s) => {
        setStatus(s);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(load, [load]);

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="hook-section" id="hook">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Outside-session hook</h2>
        {status && status.instance !== 'daily' && <span className="tag tag--warn">{status.instance} instance, port {status.port}</span>}
      </div>
      <p className="hint">
        The hook sends questions and permission prompts from sessions that you start in VS Code to the needs-you list. Each install changes a file that
        ACC did not create, so ACC shows the change first.
      </p>
      {error && <p className="error">{error}</p>}
      {!status && !error && <p className="muted">Loading the hook status…</p>}
      {status && (
        <>
          <ContainerInstall status={status} onChanged={load} />
          <HostInstall status={status} />
        </>
      )}
    </section>
  );
}

// ---- The judge's daily limit --------------------------------------------------------------

export function JudgeLimitSection() {
  const [settings, setSettings] = useState<ReviewSettingsValue | null>(null);
  const [judge, setJudge] = useState<JudgeStatus | null>(null);
  const [draft, setDraft] = useState({ limit: '', delay: '', enabled: true });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();

  const apply = (s: ReviewSettingsValue) => {
    setSettings(s);
    setDraft({ limit: String(s.judgeDailyLimit), delay: String(s.judgeDelayMinutes), enabled: s.enabled });
  };

  useEffect(() => {
    reviewApi.settings().then(apply, (e: Error) => setMsg({ text: e.message, error: true }));
    reviewApi.judge().then(setJudge, () => {});
  }, []);

  // The Review page links here with #judge-limit.
  const loaded = settings !== null;
  useEffect(() => {
    if (loaded && location.hash === '#judge-limit') document.getElementById('judge-limit')?.scrollIntoView({ block: 'start' });
  }, [loaded]);

  const save = () => {
    const limit = Number(draft.limit);
    const delay = Number(draft.delay);
    if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(delay) || delay < 0) {
      setMsg({ text: 'The limit and the wait must be whole numbers of zero or more.', error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    reviewApi
      .saveSettings({ judgeDailyLimit: limit, judgeDelayMinutes: delay, enabled: draft.enabled })
      .then((s) => {
        const before = settings;
        apply(s);
        const parts: string[] = [];
        if (before?.judgeDailyLimit !== s.judgeDailyLimit) parts.push(`The judge now runs at most ${s.judgeDailyLimit} times a day.`);
        if (before?.judgeDelayMinutes !== s.judgeDelayMinutes) parts.push(`The judge now waits ${s.judgeDelayMinutes} minutes after a conversation goes idle.`);
        if (before?.enabled !== s.enabled) parts.push(s.enabled ? 'ACC now counts warning signs and runs the judge.' : 'ACC no longer counts warning signs or runs the judge.');
        setMsg({ text: parts.length ? parts.join(' ') : 'Nothing changed.', error: false });
        return reviewApi.judge().then(setJudge, () => {});
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="judge-limit" id="judge-limit">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Judge runs per day</h2>
        <span className="tag">saves at once</span>
      </div>
      <p className="hint">The judge reviews conversations with warning signs or flags on Claude Opus. Each run costs money, so ACC caps the runs per day.</p>
      {judge && (
        <p className="hint" data-testid="judge-today">
          Today the judge ran {judge.runsToday} of {judge.dailyLimit} times and cost {formatCost(judge.costTodayUsd)}.
        </p>
      )}
      {settings && (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="field">
            <label htmlFor={`${id}-limit`}>Most runs per day</label>
            <input id={`${id}-limit`} inputMode="numeric" value={draft.limit} onChange={(e) => setDraft({ ...draft, limit: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-delay`}>Minutes to wait after idle</label>
            <input id={`${id}-delay`} inputMode="numeric" value={draft.delay} onChange={(e) => setDraft({ ...draft, delay: e.target.value })} />
          </div>
          <label className="choice form-grid-wide">
            <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
            <span>Count warning signs and run the judge</span>
          </label>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn" disabled={busy}>
              Save the judge settings
            </button>
          </div>
        </form>
      )}
      <Message msg={msg} />
    </section>
  );
}
