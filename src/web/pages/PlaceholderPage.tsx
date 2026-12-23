// The placeholder frame and the page for unknown paths. Each one says what it will hold, so the
// navigation never leads to a blank screen.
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
