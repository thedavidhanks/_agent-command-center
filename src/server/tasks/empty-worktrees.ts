// Removes the empty worktrees of tasks that have been idle for 7 days (spec
// section 6.13, items 13 to 17). TaskService.removeIfEmpty makes every check.
import type { Project } from '../../shared/types.js';
import { isVolumeProject } from '../volume-project.js';
import type { ProjectsStore } from '../projects-store.js';
import type { TaskService } from './service.js';
import type { TaskStore } from './store.js';

export const IDLE_DAYS = 7;
const HOUR_MS = 60 * 60_000;

export interface EmptyWorktreeCleanerOptions {
  tasks: TaskService;
  store: TaskStore;
  projects: ProjectsStore;
  /** Whether the project's container runs now. ACC starts no container for this check. */
  isRunning: (project: Project) => Promise<boolean>;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class EmptyWorktreeCleaner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<number[]> | null = null;

  constructor(private readonly o: EmptyWorktreeCleanerOptions) {}

  /** Checks every idle task once and returns the tasks whose worktree it removed. */
  sweep(): Promise<number[]> {
    this.running ??= this.sweepNow().finally(() => (this.running = null));
    return this.running;
  }

  private async sweepNow(): Promise<number[]> {
    const before = new Date((this.o.now?.() ?? Date.now()) - IDLE_DAYS * 24 * HOUR_MS).toISOString();
    const removed: number[] = [];
    for (const task of this.o.store.idleWithOwnBranch(before)) {
      const project = this.o.projects.get(task.projectId);
      if (!project) continue;
      // A volume project's git runs in its own container.
      if (isVolumeProject(project) && !(await this.o.isRunning(project).catch(() => false))) continue;
      if (await this.o.tasks.removeIfEmpty(task.id)) removed.push(task.id);
    }
    return removed;
  }

  start(intervalMs = HOUR_MS): void {
    if (this.timer) return;
    const tick = () => void this.sweep().catch((err: unknown) => this.o.log?.('the empty worktree check failed', { error: String(err) }));
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  /** Stops the timer and waits for a check that is under way. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => {});
  }
}
