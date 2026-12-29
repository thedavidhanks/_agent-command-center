// The alert list for the whole page (spec section 6.9). The header count, the
// tab title, and the "needs you" bay all read this one copy, and it stays
// fresh from /ws events.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { tabTitle, type AlertList } from '../shared/alerts';
import type { ServerEvent } from '../shared/events';
import { api, subscribeEvents } from './api';

const EMPTY: AlertList = { needYou: [], later: [], review: [], counts: { needYou: 0, later: 0, openFindings: 0 } };

// findings.count changes only the separate open-findings count (spec section 6.19, item 25).
const RELOAD_ON = new Set<string>(['hello', 'alert.raised', 'alert.updated', 'alert.resolved', 'alerts.counts', 'prompt.answered', 'findings.count']);

interface AlertsState {
  list: AlertList;
  loaded: boolean;
  error: string | null;
  reload: () => Promise<AlertList | null>;
}

const AlertsContext = createContext<AlertsState>({ list: EMPTY, loaded: false, error: null, reload: async () => null });

export function AlertsProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<AlertList>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    () =>
      api.alerts().then(
        (l) => {
          setList(l);
          setLoaded(true);
          setError(null);
          return l;
        },
        (e: Error) => {
          setError(e.message);
          return null;
        },
      ),
    [],
  );

  useEffect(() => {
    void reload();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeEvents((e: ServerEvent) => {
      if (!RELOAD_ON.has(e.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void reload(), 80);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [reload]);

  // The tab title shows the same count as the header and leaves out
  // postponed alerts (spec section 6.9, items 2 and 10).
  useEffect(() => {
    document.title = tabTitle(list.counts.needYou);
  }, [list.counts.needYou]);

  const value = useMemo(() => ({ list, loaded, error, reload }), [list, loaded, error, reload]);
  return <AlertsContext.Provider value={value}>{children}</AlertsContext.Provider>;
}

export function useAlerts(): AlertsState {
  return useContext(AlertsContext);
}
