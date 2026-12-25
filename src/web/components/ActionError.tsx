// An error from a project route. A 409 with the code `setup-not-ready` lists
// each failing check with a link to the setup step that fixes it (Phase 8
// spec section 4.1, item 3). Any other error shows its own sentence.
import { notReadyBody, setupPath, stepOfCheck, stepTitle } from '../lib/setup-logic';
import { HttpError } from '../phase3-api';
import { Link } from '../router';

export function ActionError({ error }: { error: Error | null }) {
  if (!error) return null;
  const body = error instanceof HttpError ? notReadyBody(error.body) : null;
  if (!body) {
    return (
      <p role="alert" className="error">
        {error.message}
      </p>
    );
  }
  return (
    <div role="alert" className="problems" data-testid="not-ready">
      <h3>ACC can&rsquo;t add a project until setup passes</h3>
      <ul className="error-list">
        {body.failing.map((c) => (
          <li key={c.id}>
            <strong>{c.title}.</strong> {c.message} <Link to={setupPath(stepOfCheck(c.id))}>Fix it in the {stepTitle(stepOfCheck(c.id))} step</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
