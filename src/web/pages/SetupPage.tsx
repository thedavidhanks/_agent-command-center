// The first-run setup screen (Phase 8 spec section 4). A progress list on the
// left shows the five steps, and the right side holds one step at a time. The
// step lives in the address, so Back and the banner's links work. The server
// is the guard for adding a project. This screen only makes the fixes easy.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AddProjectStatus } from '../../shared/add-project';
import { KIND_NAMES, VC_KINDS, type VcKind } from '../../shared/account-model';
import type { ProviderSettingsView } from '../../shared/accounts';
import { OPTIONAL_ITEMS, SYSTEM_CHECKS, type OptionalItem, type ReadinessCheck, type SetupStatus, type SetupStepId } from '../../shared/setup';
import { accountsApi, providerApi } from '../accounts-api';
import { useAccounts } from '../accounts-store';
import { addApi, pushApi } from '../add-api';
import { api } from '../api';
import { AccountList } from '../components/AccountList';
import { ActionError } from '../components/ActionError';
import { ChevronIcon, TerminalIcon } from '../components/icons';
import { OwnerMapEditor } from '../components/OwnerMapEditor';
import { Tabs } from '../components/Tabs';
import { isPlaceholder, vcStepBlocked } from '../lib/accounts-logic';
import {
  canOpenStep,
  firstBlockedStep,
  isRunning,
  itemState,
  nextStep,
  openItems,
  prefillText,
  previousStep,
  resolveStep,
  SETUP_STEPS,
  setupPath,
  signinBlocked,
  stepLabel,
  stepChecks,
  stepPassed,
  stepState,
  stepTitle,
  type SetupFacts,
} from '../lib/setup-logic';
import { Link, navigate, useSearch } from '../router';
import { useSetup } from '../setup-store';
import { useTerminal } from '../terminal-store';
import { FolderTab, OriginTab } from './AddProjectPage';
import { NewProjectFlow } from './NewProjectPage';
import { PushSection } from './PushSettings';

// ---- Shared parts ------------------------------------------------------------------

const CHECK_TAG: Record<ReadinessCheck['state'], { text: string; tone: string }> = {
  pass: { text: 'Passed', tone: 'ok' },
  fail: { text: 'Failed', tone: 'danger' },
  unchecked: { text: 'Not checked', tone: 'neutral' },
};

/** The results of a step's checks. A screen reader hears each change. */
function CheckResults({ checks }: { checks: ReadinessCheck[] }) {
  const { running } = useSetup();
  return (
    <ul className="checks setup-checks" aria-live="polite" data-testid="setup-checks">
      {checks.map((c) => {
        const busy = isRunning(c, running);
        const tag = busy ? { text: 'Checking', tone: 'accent' } : CHECK_TAG[c.state];
        return (
          <li key={c.id} className={`check check--${!busy && c.state === 'fail' ? 'fail' : 'pass'}`} data-testid={`check-${c.id}`}>
            <span className={`tag tag--${tag.tone}`}>{tag.text}</span>
            <div>
              <p className="check-title">{c.title}</p>
              {(!busy || c.running) && <p className="check-reason">{c.message}</p>}
              {!busy && c.fix && (
                <p className="setup-fix">
                  <strong>How to fix it:</strong> {c.fix}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Back, the way on, and one sentence that says why the way on is closed. */
function StepFooter({ step, blocked, children }: { step: SetupStepId; blocked: string | null; children?: ReactNode }) {
  const back = previousStep(step);
  const next = nextStep(step);
  const id = useId();
  return (
    <div className="setup-footer">
      {back && (
        <button type="button" className="btn" onClick={() => navigate(setupPath(back))}>
          Back
        </button>
      )}
      {children ??
        (next && (
          <button type="button" className="btn btn-primary" disabled={blocked !== null} aria-describedby={blocked ? id : undefined} onClick={() => navigate(setupPath(next))}>
            Continue to {stepTitle(next).toLowerCase()}
          </button>
        ))}
      {blocked && (
        <span className="hint" id={id}>
          {blocked}
        </span>
      )}
    </div>
  );
}

// ---- Step 0: System -----------------------------------------------------------------

function SystemStep({ status }: { status: SetupStatus }) {
  const { running, check } = useSetup();
  const checks = stepChecks(status, 'system');
  const busy = checks.some((c) => isRunning(c, running));
  const failed = checks.filter((c) => c.state === 'fail').length;
  return (
    <>
      <p className="page-desc">ACC checks its own container by itself. You have nothing to fill in here.</p>
      <CheckResults checks={checks} />
      <div className="actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void check(SYSTEM_CHECKS)}>
          {busy ? 'Checking…' : 'Run these checks again'}
        </button>
      </div>
      <StepFooter
        step="system"
        blocked={stepPassed(status, 'system') ? null : busy ? 'Wait for the checks to finish.' : failed > 0 ? 'Fix the failed checks first. Then run them again.' : 'Run the checks first.'}
      />
    </>
  );
}

// ---- Step 1: Model provider -----------------------------------------------------------

function ProviderStep({ status }: { status: SetupStatus }) {
  const { running, check } = useSetup();
  const [view, setView] = useState<ProviderSettingsView | null>(null);
  const [draft, setDraft] = useState({ projectId: '', region: 'global' });
  // Where the values in the fields came from. A save clears it.
  const [source, setSource] = useState<'private-defaults' | 'acc-environment' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const terminal = useTerminal();
  const noTerminal = signinBlocked(status);
  const id = useId();

  useEffect(() => {
    providerApi.get().then(
      (v) => {
        setView(v);
        const pre = status.prefill.provider;
        const from = pre?.source ?? (v.source === 'private-defaults' || v.source === 'acc-environment' ? v.source : null);
        const projectId = pre?.projectId ?? (v.isPlaceholder ? '' : v.projectId);
        setDraft({ projectId, region: pre?.region || v.region || 'global' });
        setSource(projectId ? from : null);
      },
      (e: Error) => setError(e.message),
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const busy = saving || running.has('provider');
  const projectId = draft.projectId.trim();
  const problem = !projectId || isPlaceholder(projectId) ? 'Enter the ID of your own Vertex project.' : /\s/.test(projectId) ? "A project ID can't hold a space." : null;
  const saved = view !== null && view.source === 'saved' && !view.isPlaceholder;
  const dirty = !saved || projectId !== view.projectId || (draft.region.trim() || 'global') !== view.region;
  const passed = stepPassed(status, 'provider');

  const save = async () => {
    setTried(true);
    setError(null);
    if (problem) {
      input.current?.focus();
      return;
    }
    setSaving(true);
    try {
      if (dirty) {
        setView(await providerApi.save(projectId, draft.region.trim() || 'global'));
        setSource(null);
      }
      await check(['provider']);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const mark = source && <span className="tag tag--accent">{prefillText(source)}</span>;
  return (
    <>
      <p className="page-desc">Claude runs on Vertex AI. ACC uses this project for every new session, unless a project names its own.</p>
      {!view && !error ? (
        <p className="muted">Loading the model provider…</p>
      ) : (
        <form
          className="form-grid setup-form"
          noValidate
          aria-label="Model provider"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void save();
          }}
        >
          <div className="field">
            <div className="field-label-row">
              <label htmlFor={`${id}-pid`}>Vertex project ID</label>
              {mark}
            </div>
            <input
              id={`${id}-pid`}
              ref={input}
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={draft.projectId}
              aria-invalid={tried && problem ? true : undefined}
              aria-describedby={`${id}-pid-h`}
              onChange={(e) => setDraft({ ...draft, projectId: e.target.value })}
            />
            <p className={tried && problem ? 'error' : 'hint'} id={`${id}-pid-h`}>
              {tried && problem ? problem : 'The Google Cloud project that has Claude turned on.'}
            </p>
          </div>
          <div className="field">
            <div className="field-label-row">
              <label htmlFor={`${id}-reg`}>Region</label>
              {mark}
            </div>
            <input
              id={`${id}-reg`}
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={draft.region}
              aria-describedby={`${id}-reg-h`}
              onChange={(e) => setDraft({ ...draft, region: e.target.value })}
            />
            <p className="hint" id={`${id}-reg-h`}>
              An empty field means global.
            </p>
          </div>
          {source && <p className="hint form-grid-wide">ACC has not saved these values. Check them, then save.</p>}
          <div className="actions form-grid-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {saving && !running.has('provider') ? 'Saving…' : busy ? 'Checking…' : dirty ? 'Save and check' : 'Check again'}
            </button>
            <span className="hint">The check makes one small model call, which costs a little.</span>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <CheckResults checks={stepChecks(status, 'provider')} />
      <div className="subsection">
        <h3>Google sign-in</h3>
        <p className="hint">
          Sessions use ACC&rsquo;s Google sign-in to reach Vertex. {passed ? 'The last check used it with success.' : 'Sign in here when the check says that the sign-in is missing or old.'}
        </p>
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={noTerminal !== null}
            aria-describedby={noTerminal ? `${id}-noterm` : undefined}
            onClick={(e) =>
              terminal.open(
                { purpose: 'google' },
                // A finished sign-in is worth a new check, but only for a provider that Dave already saved.
                { opener: e.currentTarget, onEnd: () => (saved ? void check(['provider']) : undefined) },
              )
            }
          >
            <TerminalIcon /> Open a terminal to sign in
          </button>
          <Link to="/settings#models" className="btn btn-quiet">
            Change the default model
          </Link>
        </div>
        {noTerminal && (
          <p className="hint" id={`${id}-noterm`}>
            {noTerminal}
          </p>
        )}
      </div>
      <StepFooter step="provider" blocked={passed ? null : 'The check must pass before you can go on.'} />
    </>
  );
}

// ---- Step 2: Version control -------------------------------------------------------------

/** GitHub, Bitbucket, and NAS as tabs. The optional step reuses it for more accounts. */
function VcAccounts({ status, level = 3, openWhenEmpty, setup = false }: { status: SetupStatus; level?: 3 | 4; openWhenEmpty: boolean; setup?: boolean }) {
  const { accounts } = useAccounts();
  const [picked, setPicked] = useState<VcKind | null>(null);
  const count = (k: VcKind) => (accounts ?? []).filter((a) => a.kind === k).length;
  const waiting = (k: VcKind) => status.prefill.accounts.filter((p) => p.kind === k).length;
  const kind = picked ?? VC_KINDS.find((k) => count(k) > 0) ?? VC_KINDS.find((k) => waiting(k) > 0) ?? 'github';
  return (
    <Tabs
      label="Kind of account"
      value={kind}
      onChange={setPicked}
      tabs={VC_KINDS.map((k) => ({
        id: k,
        label: KIND_NAMES[k],
        note:
          count(k) > 0 ? <span className="tab-note"> {count(k)} added</span> : waiting(k) > 0 ? <span className="tab-note"> {waiting(k)} to confirm</span> : undefined,
      }))}
    >
      <AccountList key={kind} kind={kind} prefill={status.prefill.accounts} level={level} openWhenEmpty={openWhenEmpty} setup={setup} />
    </Tabs>
  );
}

function VersionControlStep({ status }: { status: SetupStatus }) {
  const { accounts } = useAccounts();
  const passed = stepPassed(status, 'version-control');
  return (
    <>
      <p className="page-desc">Add at least one account. ACC clones, commits, and pushes with it. One account of any kind is enough to go on.</p>
      <VcAccounts status={status} openWhenEmpty setup />
      {/* Until a check passes, each account already says what it needs. */}
      {passed && <CheckResults checks={stepChecks(status, 'version-control')} />}
      <StepFooter step="version-control" blocked={passed ? null : (vcStepBlocked(accounts ?? []) ?? 'ACC is reading the check.')} />
    </>
  );
}

// ---- Step 3: Optional settings -------------------------------------------------------------

const ITEMS: Record<OptionalItem, { title: string; text: string }> = {
  'more-accounts': { title: 'More version control accounts', text: 'Add another GitHub, Bitbucket, or NAS account. Each project picks one.' },
  asana: { title: 'Asana accounts', text: 'ACC lists your open Asana tasks when you start a task. It only reads Asana.' },
  'phone-alerts': { title: 'Phone alerts', text: 'ACC can push a short alert through ntfy when an agent needs you.' },
  'owner-map': { title: 'Owner map', text: 'ACC suggests an account from the GitHub or Bitbucket owner of a project\u2019s remote.' },
};
const ITEM_TAG = { done: { text: 'Done', tone: 'ok' }, skipped: { text: 'Skipped', tone: 'neutral' }, open: { text: 'Optional', tone: 'neutral' } } as const;

function OptionalStep({ status, facts, setFacts }: { status: SetupStatus; facts: SetupFacts; setFacts: (p: Partial<SetupFacts>) => void }) {
  const { skip } = useSetup();
  const [open, setOpen] = useState<OptionalItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const left = openItems(status, facts);

  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (item: OptionalItem) => {
    if (open === item) return setOpen(null);
    setOpen(item);
    if (itemState(item, status, facts) === 'skipped') void run(() => skip(item, false));
  };
  const goOn = () =>
    run(async () => {
      for (const item of left) await skip(item, true);
      navigate(setupPath('first-project'));
    });

  const content: Record<OptionalItem, () => ReactNode> = {
    'more-accounts': () => <VcAccounts status={status} level={4} openWhenEmpty={false} />,
    asana: () => <AccountList kind="asana" prefill={status.prefill.accounts} level={4} openWhenEmpty />,
    'phone-alerts': () => <PushSection bare onStatus={(s) => setFacts({ phoneAlerts: s.topicConfigured })} />,
    'owner-map': () => <OwnerMapEditor onSaved={(ownerCount) => setFacts({ ownerCount })} />,
  };

  return (
    <>
      <p className="page-desc">None of these is needed to add a project. Anything that you skip stays on the Settings page.</p>
      <ul className="setup-items">
        {OPTIONAL_ITEMS.map((item) => {
          const state = itemState(item, status, facts);
          const tag = ITEM_TAG[state];
          const isOpen = open === item;
          return (
            <li key={item} className="setup-item" data-testid={`optional-${item}`}>
              <div className="setup-item-head">
                <div className="setup-item-text">
                  <h3 id={`${id}-${item}`}>
                    {ITEMS[item].title} <span className={`tag tag--${tag.tone}`}>{tag.text}</span>
                  </h3>
                  <p className="hint">{ITEMS[item].text}</p>
                </div>
                <div className="actions">
                  <button type="button" className="btn btn-sm" aria-expanded={isOpen} aria-describedby={`${id}-${item}`} onClick={() => toggle(item)}>
                    <ChevronIcon open={isOpen} /> {isOpen ? 'Close' : state === 'done' ? 'Change' : 'Set up'}
                  </button>
                  {state === 'open' && (
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet"
                      disabled={busy}
                      aria-describedby={`${id}-${item}`}
                      onClick={() => {
                        if (isOpen) setOpen(null);
                        void run(() => skip(item, true));
                      }}
                    >
                      Skip
                    </button>
                  )}
                </div>
              </div>
              {isOpen && <div className="setup-item-body">{content[item]()}</div>}
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <StepFooter step="optional" blocked={null}>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void goOn()}>
          {left.length === 0 ? 'Continue to first project' : left.length === OPTIONAL_ITEMS.length ? 'Skip all and continue' : 'Skip the rest and continue'}
        </button>
      </StepFooter>
    </>
  );
}

// ---- Step 4: First project ---------------------------------------------------------------------

type Way = 'new' | 'origin' | 'folder';
const WAYS: { id: Way; label: string }[] = [
  { id: 'new', label: 'New project' },
  { id: 'origin', label: 'Git origin' },
  { id: 'folder', label: 'Local folder' },
];

function FirstProjectStep({ status, facts }: { status: SetupStatus; facts: SetupFacts }) {
  const { complete } = useSetup();
  const [way, setWay] = useState<Way>('new');
  const [add, setAdd] = useState<AddProjectStatus | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    addApi.status().then(setAdd, setError);
  }, []);

  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      await complete();
      navigate('/');
    } catch (e) {
      setError(e as Error);
      setBusy(false);
    }
  };
  const onFinish = () => void finish();
  const has = facts.projectCount > 0;

  return (
    <>
      <p className="page-desc">
        {has ? 'ACC already has a project. You can add another one here, or finish now.' : 'Create a project, clone one from a git origin, or point ACC at a folder that you already have.'}
      </p>
      <Tabs tabs={WAYS} value={way} onChange={setWay} label="How to add the project">
        {way === 'new' ? (
          <NewProjectFlow onFinish={onFinish} />
        ) : !add ? (
          !error && <p className="muted">Loading…</p>
        ) : way === 'origin' ? (
          <OriginTab status={add} onFinish={onFinish} />
        ) : (
          <FolderTab status={add} onUseOrigin={() => setWay('origin')} onFinish={onFinish} />
        )}
      </Tabs>
      <ActionError error={error} />
      <StepFooter step="first-project" blocked={null}>
        <button type="button" className={`btn${has ? ' btn-primary' : ''}`} disabled={busy} onClick={onFinish} data-testid="setup-later">
          {busy ? 'Finishing…' : has ? (status.complete ? 'Close setup' : 'Finish setup') : 'Later'}
        </button>
        {!has && <span className="hint">Later finishes setup without a project. You can add one from Home at any time.</span>}
      </StepFooter>
    </>
  );
}

// ---- The screen ------------------------------------------------------------------------------------

function Progress({ status, step, facts }: { status: SetupStatus; step: SetupStepId; facts: SetupFacts }) {
  const { running } = useSetup();
  const blocked = firstBlockedStep(status);
  return (
    <nav aria-label="Setup steps" className="setup-progress">
      <ol>
        {SETUP_STEPS.map((s) => {
          const state = stepState(status, s.id, facts, running);
          const open = canOpenStep(status, s.id);
          const inside = (
            <>
              <span className={`setup-state setup-state--${state}`}>{stepLabel(state, open)}</span>
              <span className="setup-step-title">
                {s.title}
                {!s.required && s.id === 'first-project' && <span className="hint"> optional</span>}
              </span>
            </>
          );
          return (
            <li key={s.id} data-testid={`step-${s.id}`}>
              {open ? (
                <Link to={setupPath(s.id)} className="setup-step" aria-current={s.id === step ? 'step' : undefined}>
                  {inside}
                </Link>
              ) : (
                <span className="setup-step is-locked">
                  {inside}
                  <span className="visually-hidden">. Finish the {stepTitle(blocked ?? 'system')} step first.</span>
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function SetupPage() {
  const { status, error, check, refresh } = useSetup();
  const { accounts } = useAccounts();
  const requested = new URLSearchParams(useSearch()).get('step');
  const [extra, setExtra] = useState({ ownerCount: 0, phoneAlerts: false, projectCount: 0 });
  const setFacts = useCallback((p: Partial<SetupFacts>) => setExtra((f) => ({ ...f, ...p })), []);
  const title = useRef<HTMLHeadingElement>(null);
  const shown = useRef<SetupStepId | null>(null);
  const facts: SetupFacts = { ...extra, accounts: accounts ?? [] };
  const step = status ? resolveStep(status, requested) : null;

  // Step 0 runs as soon as the screen opens (section 4.3). Dave enters nothing.
  useEffect(() => void check(SYSTEM_CHECKS), [check]);

  useEffect(() => {
    pushApi.get().then((s) => setFacts({ phoneAlerts: s.topicConfigured }), () => {});
    accountsApi.ownerMap().then((m) => setFacts({ ownerCount: Object.keys(m).length }), () => {});
    api.projects().then((l) => setFacts({ projectCount: l.length }), () => {});
  }, [setFacts]);

  // The address names the step, so a check that passes never moves Dave on by itself.
  useEffect(() => {
    if (step && !requested) navigate(setupPath(step), { replace: true });
  }, [step, requested]);

  // A new step starts at its heading. The first one leaves focus where the browser put it.
  useEffect(() => {
    if (!step) return;
    if (shown.current && shown.current !== step) {
      window.scrollTo(0, 0);
      title.current?.focus({ preventScroll: true });
    }
    shown.current = step;
  }, [step]);

  return (
    <div className="page page-setup">
      <header className="page-head">
        <div className="page-title">
          <h1>{status?.complete ? 'Setup' : 'Set up Agent Command Center'}</h1>
          {status?.complete && (
            <Link to="/" className="btn btn-sm page-title-tool">
              Close setup
            </Link>
          )}
        </div>
        <p className="page-desc">
          {status?.complete
            ? 'Go through the steps again to change or check a value. Nothing that you saved is reset.'
            : 'ACC needs a working model provider and one version control account before it can add a project.'}
        </p>
      </header>
      {error && (
        <div className="problems" role="alert">
          <p>ACC could not read or run the setup checks. {error}</p>
          <div className="actions">
            <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
              Try again
            </button>
          </div>
        </div>
      )}
      {status && step && (
        <div className="setup-grid">
          <Progress status={status} step={step} facts={facts} />
          <section className="panel setup-panel" aria-labelledby="setup-step-title" data-testid={`setup-${step}`}>
            <h2 id="setup-step-title" ref={title} tabIndex={-1}>
              {stepTitle(step)}
            </h2>
            {step === 'system' && <SystemStep status={status} />}
            {step === 'provider' && <ProviderStep status={status} />}
            {step === 'version-control' && <VersionControlStep status={status} />}
            {step === 'optional' && <OptionalStep status={status} facts={facts} setFacts={setFacts} />}
            {step === 'first-project' && <FirstProjectStep status={status} facts={facts} />}
          </section>
        </div>
      )}
    </div>
  );
}
