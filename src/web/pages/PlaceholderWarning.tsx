// The upgrade-safety warning for Settings and Home (milestone M23, spec
// section 12, item 70). An instance that upgraded from before this milestone
// may still run on the ship-time placeholders for the GitHub identities, the
// NAS host and user, and the Vertex project ID, and nothing else on either
// page would tell Dave that. This banner reads /api/settings/placeholders and
// shows one sentence per placeholder that matters, plus how to fix each one.
import { useEffect, useState } from 'react';
import { accountsApi } from '../accounts-api';

export function PlaceholderWarning() {
  const [messages, setMessages] = useState<string[] | null>(null);

  useEffect(() => {
    accountsApi.placeholders().then(
      (w) => setMessages(w.hasWarning ? w.messages : []),
      () => setMessages([]),
    );
  }, []);

  if (!messages || messages.length === 0) return null;

  return (
    <div className="notice" role="status" data-testid="placeholder-warning">
      <p>ACC is still running on placeholder values that real actions need:</p>
      <ul>
        {messages.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
      <p>Fix a placeholder on the Settings page.</p>
      <ol>
        <li>Fix the GitHub identities under Accounts.</li>
        <li>Fix the Vertex project ID under Model provider.</li>
        <li>Fix the NAS host and user under NAS.</li>
      </ol>
      <p>The private defaults file is another way to supply a real value, before ACC starts.</p>
    </div>
  );
}
