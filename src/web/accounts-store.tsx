// The accounts, shared by Settings, the setup screen, the pickers, and the
// project rows (Phase 8 spec section 5). A change also reads the setup status
// again, because the server works out the version-control check and the
// pre-filled accounts from the saved accounts. Removing the only working
// account therefore raises the banner at once (section 4.1, item 4).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AccountResult, AccountView } from '../shared/account-model';
import { accountsApi } from './accounts-api';
import { useSetup } from './setup-store';

type Workspaces = Record<string, { gid: string; name: string }[]>;

interface AccountsContextValue {
  /** Null until the first answer. */
  accounts: AccountView[] | null;
  error: string | null;
  /** The Asana workspaces that the last check of each account returned. */
  workspaces: Workspaces;
  reload(): Promise<void>;
  /** Puts a changed account in the list. */
  apply(r: AccountResult): void;
  drop(account: AccountView): void;
}

const AccountsContext = createContext<AccountsContextValue>({
  accounts: null,
  error: null,
  workspaces: {},
  reload: async () => {},
  apply: () => {},
  drop: () => {},
});

export const useAccounts = (): AccountsContextValue => useContext(AccountsContext);

export function AccountsProvider({ children }: { children: ReactNode }) {
  const [accounts, setAccounts] = useState<AccountView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspaces>({});
  const { refresh } = useSetup();

  const reload = useCallback(
    () =>
      accountsApi.list().then(
        (list) => {
          setAccounts(list);
          setError(null);
        },
        (e: Error) => setError(e.message),
      ),
    [],
  );
  useEffect(() => void reload(), [reload]);

  const apply = useCallback(
    (r: AccountResult) => {
      setAccounts((list) => {
        const l = list ?? [];
        return l.some((a) => a.id === r.account.id) ? l.map((a) => (a.id === r.account.id ? r.account : a)) : [...l, r.account];
      });
      if (r.workspaces) setWorkspaces((w) => ({ ...w, [r.account.id]: r.workspaces! }));
      void refresh();
    },
    [refresh],
  );

  const drop = useCallback(
    (account: AccountView) => {
      setAccounts((list) => (list ?? []).filter((a) => a.id !== account.id));
      void refresh();
    },
    [refresh],
  );

  const value = useMemo(() => ({ accounts, error, workspaces, reload, apply, drop }), [accounts, error, workspaces, reload, apply, drop]);
  return <AccountsContext.Provider value={value}>{children}</AccountsContext.Provider>;
}
