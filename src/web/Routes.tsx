// Picks the page for the current path (spec section 6.16).
import { AlertsProvider } from './alerts-store';
import { HomePage } from './pages/HomePage';
import { CatalogPage } from './pages/CatalogPage';
import { NewProjectPage } from './pages/NewProjectPage';
import { ConversationsPage } from './pages/ConversationsPage';
import { NotFoundPage } from './pages/PlaceholderPage';
import { ReviewPage } from './pages/ReviewPage';
import { ProjectSettingsPage } from './pages/ProjectSettingsPage';
import { ProjectPage } from './pages/ProjectPage';
import { SettingsPage } from './pages/SettingsPage';
import { TaskPage } from './pages/TaskPage';
import { usePathname } from './router';
import { Shell } from './Shell';

function Page({ pathname }: { pathname: string }) {
  if (pathname === '/' || pathname === '') return <HomePage />;
  if (/^\/projects\/new\/?$/.test(pathname)) return <NewProjectPage />;
  const project = /^\/projects\/(\d+)\/?$/.exec(pathname);
  if (project) return <ProjectPage key={project[1]} id={Number(project[1])} />;
  const projectSettings = /^\/projects\/(\d+)\/settings\/?$/.exec(pathname);
  if (projectSettings) return <ProjectSettingsPage key={projectSettings[1]} id={Number(projectSettings[1])} />;
  const task = /^\/tasks\/(\d+)\/?$/.exec(pathname);
  if (task) return <TaskPage key={task[1]} id={Number(task[1])} />;
  if (pathname.startsWith('/catalog')) return <CatalogPage />;
  if (pathname.startsWith('/review')) return <ReviewPage />;
  if (pathname.startsWith('/conversations')) return <ConversationsPage />;
  if (pathname.startsWith('/settings')) return <SettingsPage />;
  return <NotFoundPage />;
}

export function Routes() {
  const pathname = usePathname();
  return (
    <AlertsProvider>
      <Shell>
        <Page pathname={pathname} />
      </Shell>
    </AlertsProvider>
  );
}
