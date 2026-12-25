// The "Setup needs attention" banner (Phase 8 spec section 4.1, item 4). It
// shows on every page once setup is complete and a required check fails. It
// replaced the placeholder warning, because a placeholder now fails a check.
import { failingChecks, isRunning, setupPath, stepOfCheck, stepTitle } from '../lib/setup-logic';
import { Link } from '../router';
import { useSetup } from '../setup-store';

export function SetupBanner() {
  const { status, running, check } = useSetup();
  const failing = failingChecks(status);
  if (failing.length === 0) return null;
  const busy = failing.some((c) => isRunning(c, running));
  return (
    <section className="setup-banner" aria-labelledby="setup-banner-title" data-testid="setup-banner">
      <div className="setup-banner-body" role="status">
        <h2 id="setup-banner-title">Setup needs attention</h2>
        <ul className="plain-list">
          {failing.map((c) => (
            <li key={c.id}>
              <strong>{c.title}.</strong> {c.message} <Link to={setupPath(stepOfCheck(c.id))}>Open the {stepTitle(stepOfCheck(c.id))} step</Link>
            </li>
          ))}
        </ul>
        <p className="hint">ACC can&rsquo;t add a project until this passes. Your existing projects stay as they are.</p>
      </div>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void check(failing.map((c) => c.id))}>
        {busy ? 'Checking…' : 'Check again'}
      </button>
    </section>
  );
}
