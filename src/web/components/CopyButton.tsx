// A small button that copies text and says so in a live region. The Phase 3
// pages use it for the NAS public key and for ACC project rules that Dave
// pastes into a repo's CLAUDE.md himself (spec section 6.19, item 15a).
import { useState } from 'react';
import { CopyIcon } from './icons';

export function CopyButton({ text, label = 'Copy', what }: { text: string; label?: string; what?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const copy = () => {
    const done = () => {
      setState('done');
      setTimeout(() => setState('idle'), 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done, () => setState('failed'));
    } else {
      setState('failed');
    }
  };
  return (
    <span className="copy">
      <button type="button" className="btn btn-sm btn-quiet" onClick={copy} aria-label={what ? `${label} ${what}` : undefined}>
        <CopyIcon /> {state === 'done' ? 'Copied' : label}
      </button>
      <span className="visually-hidden" aria-live="polite">
        {state === 'done' ? 'Copied to the clipboard.' : state === 'failed' ? 'The browser refused to copy. Select the text and copy it yourself.' : ''}
      </span>
    </span>
  );
}
