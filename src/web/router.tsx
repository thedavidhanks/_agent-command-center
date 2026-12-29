// A minimal client-side router. It uses the History API, so the server and
// Vite both serve index.html for page paths such as /projects/3.
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type Ref } from 'react';

const listeners = new Set<() => void>();

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  window.addEventListener('popstate', cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('popstate', cb);
  };
}

// Counts every navigate() call, including one to the page already shown. A
// page can react to a repeated link, such as the header count's /#needs-you.
let navigations = 0;

function notify(): void {
  navigations += 1;
  for (const l of [...listeners]) l();
}

/** Opens a page. `replace` swaps the current history entry instead of adding one. */
export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const current = location.pathname + location.search + location.hash;
  if (to === current) {
    notify();
    return;
  }
  const samePath = new URL(to, location.href).pathname === location.pathname;
  if (opts.replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  notify();
  if (!samePath) window.scrollTo(0, 0);
}

/** The current path, such as "/tasks/4". */
export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

/** A number that changes on every navigation, even to the same address. */
export function useNavigationCount(): number {
  return useSyncExternalStore(subscribe, () => navigations);
}

/** The current query string, such as "?q=climb". */
export function useSearch(): string {
  return useSyncExternalStore(subscribe, () => location.search);
}

export function Link({ to, onClick, ...rest }: { to: string; ref?: Ref<HTMLAnchorElement> } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest} />;
}
