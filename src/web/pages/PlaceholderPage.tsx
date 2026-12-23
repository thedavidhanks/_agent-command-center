// Pages that later milestones build, and the page for unknown paths. Each one says what it will hold, so the
// navigation never leads to a blank screen.
import { useAlerts } from '../alerts-store';
import { Link } from '../router';

export function PlaceholderPage({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="page page-placeholder">
      <header className="page-head">
        <div className="page-title">
          <h1>{title}</h1>
          <span className="tag">not built yet</span>
        </div>
      </header>
      <section className="panel panel--placeholder">{children}</section>
    </div>
  );
}

export function ReviewPage() {
  const { list } = useAlerts();
  const n = list.counts.openFindings;
  return (
    <PlaceholderPage title="Review">
      <p>
        {n === 0 ? 'There are no open findings.' : `There are ${n} open findings.`} Findings never enter the needs-you list. They wait here
        until you choose to review them (spec section 6.19).
      </p>
      <p className="hint">This page will show warning signs, the judge's findings, and proposed changes with Apply, Dismiss, and Later. Phase 5 builds it.</p>
    </PlaceholderPage>
  );
}

export function NotFoundPage() {
  return (
    <PlaceholderPage title="Page not found">
      <p>ACC has no page at this address.</p>
      <p>
        <Link to="/">Go to Home</Link>
      </p>
    </PlaceholderPage>
  );
}
