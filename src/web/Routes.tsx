// Picks the page for the current path (spec section 6.16).
import { App } from './App';
import { ProjectPage } from './ProjectPage';
import { TaskPage } from './TaskPage';
import { usePathname } from './router';

export function Routes() {
  const pathname = usePathname();
  const project = /^\/projects\/(\d+)\/?$/.exec(pathname);
  if (project) return <ProjectPage key={project[1]} id={Number(project[1])} />;
  const task = /^\/tasks\/(\d+)\/?$/.exec(pathname);
  if (task) return <TaskPage key={task[1]} id={Number(task[1])} />;
  return <App />;
}
