// The unsent text of each conversation. Dave can open another conversation in
// the middle of a sentence and find his words again when he comes back. The
// text lives in memory only.
import { useCallback, useState } from 'react';

const drafts = new Map<string, string>();

export function useDraftText(key: string): [string, (text: string | ((cur: string) => string)) => void] {
  const [, render] = useState(0);
  const set = useCallback(
    (text: string | ((cur: string) => string)) => {
      const next = typeof text === 'function' ? text(drafts.get(key) ?? '') : text;
      if (next) drafts.set(key, next);
      else drafts.delete(key);
      render((n) => n + 1);
    },
    [key],
  );
  return [drafts.get(key) ?? '', set];
}
