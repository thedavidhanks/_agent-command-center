// The page-wide setup status (Phase 8 spec section 4). Routes.tsx reads it to
// decide whether the setup screen takes over, and the banner reads it to name
// a check that fails later. GET /api/setup/status starts no check, so reading
// it again is cheap.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { READINESS_CHECKS, type OptionalItem, type ReadinessCheckId, type SetupStatus } from '../shared/setup';
import { subscribeEvents } from './api';
import { createLatest } from './lib/latest';
import { setupApi } from './setup-api';

interface SetupContextValue {
  /** Null until the first answer, and after a failed first load. */
  status: SetupStatus | null;
  loading: boolean;
  error: string | null;
  running: ReadonlySet<ReadinessCheckId>;
  refresh(): Promise<void>;
  /** Runs checks. A failed request sets `error` and resolves to null. */
  check(checks?: readonly ReadinessCheckId[]): Promise<SetupStatus | null>;
  skip(item: OptionalItem, skipped: boolean): Promise<void>;
  /** Sets the setup-complete flag. It rejects when a required check does not pass. */
  complete(): Promise<void>;
}

const none: ReadonlySet<ReadinessCheckId> = new Set();
const SetupContext = createContext<SetupContextValue>({
  status: null,
  loading: true,
  error: null,
  running: none,
  refresh: async () => {},
  check: async () => null,
  skip: async () => {},
  complete: async () => {},
});

export const useSetup = (): SetupContextValue => useContext(SetupContext);

export function SetupProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<ReadonlySet<ReadinessCheckId>>(none);
  // Counts the runs of each check, so an overlapping run keeps it marked.
  const counts = useRef(new Map<ReadinessCheckId, number>());

  const mark = useCallback((ids: readonly ReadinessCheckId[], by: 1 | -1) => {
    for (const id of ids) counts.current.set(id, (counts.current.get(id) ?? 0) + by);
    setRunning(new Set([...counts.current].filter(([, n]) => n > 0).map(([id]) => id)));
  }, []);

  // A read that started before a check must not replace the check's answer.
  const [latest] = useState(() =>
    createLatest<SetupStatus>((s) => {
      setStatus(s);
      setError(null);
    }),
  );
  const adopt = latest.wrote;

  const refresh = useCallback(
    () =>
      latest
        .read(setupApi.status)
        .catch((e: Error) => setError(e.message))
        .finally(() => setLoading(false)),
    [latest],
  );

  const check = useCallback(
    async (checks?: readonly ReadinessCheckId[]) => {
      const ids = checks ?? READINESS_CHECKS;
      mark(ids, 1);
      try {
        const s = await setupApi.check(checks);
        adopt(s);
        return s;
      } catch (e) {
        setError((e as Error).message);
        return null;
      } finally {
        mark(ids, -1);
      }
    },
    [adopt, mark],
  );

  const skip = useCallback(async (item: OptionalItem, skipped: boolean) => adopt(await setupApi.skip(item, skipped)), [adopt]);
  const complete = useCallback(async () => adopt(await setupApi.complete()), [adopt]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    const stop = subscribeEvents((e) => {
      // The server publishes setup.changed after every check. A reconnect may have missed one.
      if (e.type === 'hello' || e.type === 'setup.changed') void refresh();
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      stop();
    };
  }, [refresh]);

  // An image build runs for minutes. The event ends the wait, and this covers a dropped connection.
  const building = status?.checks.some((c) => c.running) ?? false;
  useEffect(() => {
    if (!building) return;
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [building, refresh]);

  const value = useMemo(
    () => ({ status, loading, error, running, refresh, check, skip, complete }),
    [status, loading, error, running, refresh, check, skip, complete],
  );
  return <SetupContext.Provider value={value}>{children}</SetupContext.Provider>;
}
