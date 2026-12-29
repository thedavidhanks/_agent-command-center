// Picks the page for the current path (spec section 6.16). Until setup is
// complete, the setup screen takes every path (Phase 8 spec section 4.1).
// The sign-in terminal sits outside the pages, so a setup step can open it.
import { AccountsProvider } from './accounts-store';
import { AlertsProvider } from './alerts-store';
import { SetupBanner } from './components/SetupBanner';
import { routeMode } from './lib/setup-logic';
import { HomePage } from './pages/HomePage';
import { CatalogPage } from './pages/CatalogPage';
import { AddProjectPage } from './pages/AddProjectPage';
import { ConversationsPage } from './pages/ConversationsPage';
import { NotFoundPage } from './pages/PlaceholderPage';
import { ReviewPage } from './pages/ReviewPage';
import { ProjectSettingsPage } from './pages/ProjectSettingsPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ProjectPage } from './pages/ProjectPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import { TaskPage } from './pages/TaskPage';
import { NewTrialPage, TrialPage } from './pages/TrialPage';
import { UsagePage } from './pages/UsagePage';
import { usePathname } from './router';
import { SetupProvider, useSetup } from './setup-store';
import { Shell } from './Shell';
import { TerminalProvider } from './terminal-store';

function Page({ pathname }: { pathname: string }) {
  if (pathname === '/' || pathname === '') return <HomePage />;
  if (/^\/projects\/?$/.test(pathname)) return <ProjectsPage />;
  // New project is a tab of Add project. Its old address still works.
  if (/^\/projects\/new\/?$/.test(pathname)) return <AddProjectPage tab="new" />;
  if (/^\/projects\/add\/?$/.test(pathname)) return <AddProjectPage />;
  const project = /^\/projects\/(\d+)\/?$/.exec(pathname);
  if (project) return <ProjectPage key={project[1]} id={Number(project[1])} />;
  const projectSettings = /^\/projects\/(\d+)\/settings\/?$/.exec(pathname);
  if (projectSettings) return <ProjectSettingsPage key={projectSettings[1]} id={Number(projectSettings[1])} />;
  const task = /^\/tasks\/(\d+)\/?$/.exec(pathname);
  if (task) return <TaskPage key={task[1]} id={Number(task[1])} />;
  if (pathname.startsWith('/catalog')) return <CatalogPage />;
  if (/^\/review\/trials\/new\/?$/.test(pathname)) return <NewTrialPage />;
  const trial = /^\/review\/trials\/(\d+)\/?$/.exec(pathname);
  if (trial) return <TrialPage key={trial[1]} id={Number(trial[1])} />;
  if (/^\/review\/usage\/?$/.test(pathname)) return <UsagePage />;
  if (pathname.startsWith('/review')) return <ReviewPage />;
  if (pathname.startsWith('/conversations')) return <ConversationsPage />;
  if (pathname.startsWith('/settings')) return <SettingsPage />;
  return <NotFoundPage />;
}

function Gate() {
  const pathname = usePathname();
  const { status, loading } = useSetup();
  const mode = routeMode(pathname, status);
  if (loading) {
    // The page waits for the first answer, so Home never flashes before the setup screen.
    return (
      <Shell mode="loading">
        <div className="page">
          <p className="muted">Loading…</p>
        </div>
      </Shell>
    );
  }
  return (
    <Shell mode={status && !status.complete ? 'setup' : 'app'}>
      {mode === 'setup' && <SetupPage />}
      {mode === 'settings-part' && <SettingsPage duringSetup />}
      {mode === 'page' && (
        <>
          <SetupBanner />
          <Page pathname={pathname} />
        </>
      )}
    </Shell>
  );
}

export function Routes() {
  return (
    <SetupProvider>
      <AccountsProvider>
        <AlertsProvider>
          <TerminalProvider>
            <Gate />
          </TerminalProvider>
        </AlertsProvider>
      </AccountsProvider>
    </SetupProvider>
  );
}
