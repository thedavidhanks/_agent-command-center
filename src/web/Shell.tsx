// The app shell: the rail with navigation, the search bar, the "N need you,
// M later" count, and the separate open-findings count (spec sections 6.9
// item 1, 6.16, and 6.19 item 25).
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { countsLabel } from '../shared/alerts';
import { liveStatus, subscribeLiveStatus } from './api';
import { useAlerts } from './alerts-store';
import { SearchIcon } from './components/icons';
import { Link, navigate, usePathname, useSearch } from './router';

const NAV: { to: string; label: string; match: (p: string) => boolean }[] = [
  { to: '/', label: 'Home', match: (p) => p === '/' },
  { to: '/projects', label: 'Projects', match: (p) => (p.startsWith('/projects') && !p.startsWith('/projects/new')) || p.startsWith('/tasks') },
  { to: '/projects/new', label: 'New project', match: (p) => p.startsWith('/projects/new') },
  { to: '/catalog', label: 'Catalog', match: (p) => p.startsWith('/catalog') },
  { to: '/conversations', label: 'Conversations', match: (p) => p.startsWith('/conversations') },
  { to: '/review', label: 'Review', match: (p) => p.startsWith('/review') },
  { to: '/settings', label: 'Settings', match: (p) => p.startsWith('/settings') },
];

function isField(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el as HTMLElement).isContentEditable;
}

const searchHref = (q: string) => (q.trim() ? `/projects?q=${encodeURIComponent(q.trim())}` : '/projects');

function SearchBar() {
  const pathname = usePathname();
  const search = useSearch();
  const urlQuery = new URLSearchParams(search).get('q') ?? '';
  const [value, setValue] = useState(urlQuery);
  const input = useRef<HTMLInputElement>(null);

  // Keep the field in step with the address, such as after Back.
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(urlQuery);
  }, [urlQuery]);

  // "/" moves to the search bar from anywhere outside a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isField(document.activeElement)) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const apply = (q: string) => {
    // On Projects the list narrows as Dave types. Elsewhere, Enter opens Projects.
    if (pathname === '/projects') navigate(searchHref(q), { replace: true });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    navigate(searchHref(value), { replace: pathname === '/projects' });
  };

  return (
    <form role="search" className="rail-search" onSubmit={submit}>
      <label htmlFor="global-search" className="visually-hidden">
        Search projects
      </label>
      <SearchIcon />
      <input
        id="global-search"
        ref={input}
        type="search"
        autoComplete="off"
        spellCheck={false}
        placeholder="Search projects by name or related words"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          apply(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            if (value) {
              setValue('');
              apply('');
            } else {
              input.current?.blur();
            }
          }
        }}
      />
      <kbd className="rail-kbd" aria-hidden="true">
        /
      </kbd>
    </form>
  );
}

function LiveIndicator() {
  const status = useSyncExternalStore(subscribeLiveStatus, liveStatus);
  const label = status === 'live' ? 'Live' : status === 'connecting' ? 'Connecting' : 'Reconnecting';
  return (
    <span className={`live live--${status}`} title={status === 'live' ? 'Live updates are on.' : 'Live updates are off. ACC is reconnecting.'}>
      <span className="live-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Writes the rail's real height to the --rail-live custom property on the
 * root element. The rail wraps onto several lines on a phone, so its height
 * changes with the width and the counts. The html rule uses --rail-live for
 * scroll-padding-top, so a focused control never ends up behind the sticky
 * rail (WCAG 2.2 criterion 2.4.11, Focus Not Obscured).
 */
function useRailHeight() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const rail = ref.current;
    if (!rail) return;
    const root = document.documentElement;
    const write = () => root.style.setProperty('--rail-live', `${Math.ceil(rail.getBoundingClientRect().height)}px`);
    write();
    if (typeof ResizeObserver === 'undefined') return () => root.style.removeProperty('--rail-live');
    const observer = new ResizeObserver(write);
    observer.observe(rail);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--rail-live');
    };
  }, []);
  return ref;
}

/**
 * `setup` keeps only the name and the live indicator in the rail, because no
 * other page opens before setup is complete (Phase 8 spec section 4.1, item 2).
 * `loading` shows the same bare rail until ACC knows which one applies.
 */
export function Shell({ children, mode = 'app' }: { children: ReactNode; mode?: 'app' | 'setup' | 'loading' }) {
  const pathname = usePathname();
  const { list } = useAlerts();
  const { counts } = list;
  const railRef = useRailHeight();

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="rail" ref={railRef}>
        <Link to="/" className="rail-brand">
          <span className="rail-mark" aria-hidden="true">
            ACC
          </span>
          <span className="rail-name">Agent Command Center</span>
        </Link>
        {mode === 'app' && (
          <nav aria-label="Main" className="rail-nav">
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <Link to={n.to} aria-current={n.match(pathname) ? 'page' : undefined}>
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {mode === 'app' && <SearchBar />}
        <div className="rail-status">
          {mode === 'app' && (
            <>
              <Link
                to="/#needs-you"
                className={`rail-count${counts.needYou > 0 ? ' rail-count--hot' : ''}`}
                title="Open the needs-you list"
                data-testid="header-count"
              >
                {countsLabel(counts)}
              </Link>
              <Link to="/review" className="rail-findings" title="Open findings wait on the Review page." data-testid="findings-count">
                {counts.openFindings} {counts.openFindings === 1 ? 'finding' : 'findings'}
              </Link>
            </>
          )}
          <LiveIndicator />
        </div>
      </header>
      {mode === 'app' && (
        <div className="visually-hidden" aria-live="polite" data-testid="count-announcer">
          {countsLabel(counts)}
        </div>
      )}
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </>
  );
}
