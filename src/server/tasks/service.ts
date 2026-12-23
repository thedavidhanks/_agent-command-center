// The task service (spec sections 5, item 3, and 6.13, "Task worktrees").
//
// A task in a git project gets a branch and a worktree at
// .claude/worktrees/<branch>. The preview tells Dave exactly what the start
// button will do, and create() refuses to act unless Dave saw that same plan.
// Pressing start is Dave's approval under anti-goal 2 (spec section 6.13, item 4).
import { isVolumeProject, volumeUnavailable, volumeWhere } from '../volume-project.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type {
  BranchList,
  ChangesResult,
  DiffResult,
  FileContent,
  GitHubIssue,
  Task,
  TaskDoneReport,
  TaskMode,
  TaskPreview,
  TaskStatus,
  TreeResult,
  WorktreeInfo,
} from '../../shared/tasks.js';
import type { AsanaTask } from '../../shared/asana.js';
import type { Project } from '../../shared/types.js';
import type { ProjectsStore } from '../projects-store.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import { parseGitVersion, supportsRelativeWorktrees, type GitService } from '../git/service.js';
import { assertBranchName, assertRef } from '../git/validate.js';
import { UnavailableAsanaSource, type AsanaTaskSource } from './asana-source.js';
import { proposeBranchName, uniqueBranchName } from './branch-name.js';
import type { IssueSource } from './issues.js';
import type { RuntimeGitProbe } from './runtime-git.js';
import { TaskStore, type TaskPatch } from './store.js';

/** The folder that holds task worktrees, relative to the project root (spec 6.13, item 5). */
export const WORKTREES_DIR = '.claude/worktrees';
export const EXCLUDE_ENTRY = '.claude/worktrees/';

export interface IssueRef {
  number: number;
  title: string;
  url?: string | null;
  body?: string | null;
}

/** What the start form sends. */
export interface TaskStartInput {
  name: string;
  description?: string | null;
  doneCriteria?: string | null;
  issue?: IssueRef | null;
  asanaUrl?: string | null;
  /** The gid of an open Asana task that Dave picked (spec 6.13, item 1.2). */
  asanaTaskGid?: string | null;
  modelPin?: string | null;
  /** "worktree" (the default) or "main_checkout" (spec 6.13, item 10). */
  mode?: 'worktree' | 'main_checkout';
  /** Dave's edit of the proposed branch. */
  branch?: string | null;
  /** Dave's choice of base. Defaults to the default branch. */
  base?: string | null;
}

export interface TaskCreateInput extends TaskStartInput {
  /** The planKey of the preview that Dave saw. */
  planKey: string;
}

/** Where a task's conversations work. The session manager (M3) uses this. */
export interface TaskWorkingFolder {
  taskId: number;
  projectId: number;
  mode: TaskMode;
  /** The folder relative to the project root. "" means the project folder. */
  relPath: string;
  /** The folder as ACC's container sees it. */
  accPath: string;
  branch: string | null;
  /** False for an absolute-path worktree. M3 then runs "git worktree repair" in the runtime first (6.13, item 8c). */
  worktreeRelative: boolean;
  /** True when the task's worktree was removed, so conversations fall back to the project folder. */
  worktreeRemoved: boolean;
}

export interface TaskServiceDeps {
  store: ProjectsStore;
  tasks: TaskStore;
  git: GitService;
  bus: EventBus;
  runtimeGit: RuntimeGitProbe;
  issues: IssueSource;
  /** Reads Asana tasks for the start form (spec 6.13, item 1.2). Without it, an Asana task can't start. */
  asana?: AsanaTaskSource;
}

interface Plan {
  preview: TaskPreview;
  projectDir: string;
  worktreeAbs: string | null;
  createBranch: boolean;
  runtimeGitVersion: string | null;
  /** The task name, which is the Asana task's title when Dave left the name empty. */
  name: string | null;
  asanaTask: AsanaTask | null;
}

const ASANA_GID = /^[0-9]{1,30}$/;
const MODEL_PIN = /^[A-Za-z0-9._@:/-]{1,100}$/;

function cleanText(v: string | null | undefined, max: number, what: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new InvalidInputError(`The ${what} must be text.`);
  const t = v.trim();
  if (t.length > max) throw new InvalidInputError(`The ${what} is longer than ${max} characters.`);
  return t || null;
}

function cleanUrl(v: string | null | undefined, what: string): string | null {
  const t = cleanText(v, 500, what);
  if (t === null) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new InvalidInputError(`The ${what} is not a link.`);
  }
  if (u.protocol !== 'https:') throw new InvalidInputError(`The ${what} must start with https://.`);
  return u.toString();
}

function cleanModelPin(v: string | null | undefined): string | null {
  const t = cleanText(v, 100, 'model pin');
  if (t !== null && !MODEL_PIN.test(t)) throw new InvalidInputError('The model pin has a character that is not allowed.');
  return t;
}

function cleanIssue(issue: IssueRef | null | undefined): IssueRef | null {
  if (!issue) return null;
  if (!Number.isInteger(issue.number) || issue.number < 1) throw new InvalidInputError('The issue number is not valid.');
  return {
    number: issue.number,
    title: cleanText(issue.title, 500, 'issue title') ?? `Issue ${issue.number}`,
    url: cleanUrl(issue.url ?? null, 'issue link'),
    body: cleanText(issue.body ?? null, 20000, 'issue body'),
  };
}

/**
 * Builds the text that seeds a task's first message (spec section 6.13, item
 * 1.2). The text holds the title, then the description, then the done
 * criteria, then the Asana link. The session manager sends it as the first
 * message, and the preview shows it.
 */
export function firstMessageSeed(input: {
  name: string;
  description?: string | null;
  doneCriteria?: string | null;
  asanaUrl?: string | null;
}): string {
  const parts = [input.name.trim()];
  const description = input.description?.trim();
  const done = input.doneCriteria?.trim();
  const url = input.asanaUrl?.trim();
  if (description) parts.push(description);
  if (done) parts.push(`What done looks like:\n${done}`);
  if (url) parts.push(`Asana task: ${url}`);
  return parts.join('\n\n');
}

function planKeyOf(p: Omit<TaskPreview, 'planKey' | 'actions' | 'problems' | 'accGitVersion' | 'runtimeGitVersion'>): string {
  const material = JSON.stringify([
    p.mode,
    p.branch,
    p.branchExists,
    p.base,
    p.folder,
    p.addsExcludeEntry,
    p.relativePaths,
    p.changesGitConfig,
  ]);
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

export class TaskService {
  private readonly locks = new Map<number, Promise<unknown>>();
  private readonly asana: AsanaTaskSource;

  constructor(private readonly deps: TaskServiceDeps) {
    this.asana = deps.asana ?? new UnavailableAsanaSource();
  }

  /** Runs fn after every earlier call for the same project finished. */
  private async withProjectLock<T>(projectId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(projectId, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(projectId) === next) this.locks.delete(projectId);
    }
  }

  private project(projectId: number): Project {
    const project = this.deps.store.get(projectId);
    if (!project) throw new NotFoundError('Project not found.');
    return project;
  }

  task(taskId: number): Task {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new NotFoundError('Task not found.');
    return task;
  }

  list(projectId: number): Task[] {
    this.project(projectId);
    return this.deps.tasks.listByProject(projectId);
  }

  // ---- Planning and creation -------------------------------------------------

  /** Proposes a branch name that no local branch and no worktree folder uses yet. */
  async proposeBranch(projectId: number, input: { name: string; issue?: IssueRef | null }): Promise<string> {
    const project = this.project(projectId);
    const dir = project.containerPath;
    const proposal = proposeBranchName({ name: input.name, issue: input.issue ?? null });
    return uniqueBranchName(proposal, async (name) => {
      if (existsSync(path.join(dir, WORKTREES_DIR, name))) return true;
      return this.deps.git.localBranchExists(dir, name).catch(() => false);
    });
  }

  /** Returns exactly what the start button will do (spec section 6.13, items 4 and 8b). */
  async preview(projectId: number, input: TaskStartInput): Promise<TaskPreview> {
    return (await this.plan(this.project(projectId), input)).preview;
  }

  private async plan(project: Project, input: TaskStartInput): Promise<Plan> {
    const git = this.deps.git;
    const dir = project.containerPath;
    const problems: string[] = [];
    const actions: string[] = [];
    const accVersion = await git.version();
    const accGitVersion = accVersion?.raw ?? null;
    let name = cleanText(input.name, 200, 'task name');
    const issue = cleanIssue(input.issue);

    // An Asana task fills in the name when Dave left it empty (spec 6.13, item 1.2).
    // ACC only reads the Asana task (spec 6.10, item 10).
    let asanaTask: AsanaTask | null = null;
    const asanaGid = cleanText(input.asanaTaskGid, 30, 'Asana task ID');
    if (asanaGid !== null) {
      if (!ASANA_GID.test(asanaGid)) throw new InvalidInputError('The Asana task ID must contain only digits.');
      if (issue) throw new InvalidInputError('Pick either a GitHub issue or an Asana task, not both.');
      try {
        asanaTask = await this.asana.getTaskForProject(project, asanaGid);
      } catch (err) {
        problems.push(`ACC could not read the Asana task. ${(err as Error).message}`);
      }
    }
    if (!name && asanaTask) name = asanaTask.name.trim().slice(0, 200).trim() || null;
    if (!name) problems.push('The task needs a name.');
    if (asanaTask) {
      actions.push(
        `ACC copies the title and notes of the Asana task "${asanaTask.name.trim()}" into the first message and stores a link to it. ACC does not change the Asana task.`,
      );
    }
    const description = cleanText(input.description, 20000, 'description') ?? issue?.body ?? (asanaTask?.notes.trim() || null);
    const seed = name
      ? firstMessageSeed({
          name,
          description,
          doneCriteria: cleanText(input.doneCriteria, 4000, 'done criteria'),
          asanaUrl: asanaTask ? asanaTask.url || null : cleanUrl(input.asanaUrl, 'Asana link'),
        })
      : null;

    const base = {
      branch: null as string | null,
      branchExists: false,
      base: null as string | null,
      folder: '',
      addsExcludeEntry: false,
      relativePaths: false,
      changesGitConfig: false,
    };
    const finish = (mode: TaskMode, extra: Partial<typeof base>, rest: Partial<Plan> = {}): Plan => {
      const fields = { ...base, ...extra, mode };
      return {
        preview: {
          ...fields,
          runtimeGitVersion: rest.runtimeGitVersion ?? null,
          accGitVersion,
          actions,
          problems,
          planKey: planKeyOf(fields),
          asanaTask: asanaTask ? { gid: asanaTask.gid, name: asanaTask.name, url: asanaTask.url } : null,
          firstMessageSeed: seed,
        },
        projectDir: dir,
        worktreeAbs: rest.worktreeAbs ?? null,
        createBranch: rest.createBranch ?? false,
        runtimeGitVersion: rest.runtimeGitVersion ?? null,
        name,
        asanaTask,
      };
    };

    // A volume project's files live in its own Docker volume, which ACC's
    // git can't reach (milestone M19). Its tasks work in the project folder
    // inside its container, where the agent can still run git.
    if (isVolumeProject(project)) {
      actions.push(
        `The task works in the project folder inside its ACC container. ${volumeWhere(project)} ACC creates no branch and no worktree for a volume project yet.`,
      );
      actions.push('ACC changes no files.');
      return finish('project_folder', {});
    }

    if (!existsSync(dir)) {
      problems.push('The project folder is missing.');
      return finish('project_folder', {});
    }

    // A topic project without git has no worktree (spec section 6.13, item 9).
    if (!(await git.isRepoRoot(dir))) {
      const root = await git.repoRoot(dir);
      actions.push(
        root
          ? 'The task works in the project folder. The folder sits inside a larger repo, so ACC creates no branch and no worktree.'
          : 'The task works in the project folder. The project has no git repo, so ACC creates no branch and no worktree.',
      );
      actions.push('ACC changes no files.');
      return finish('project_folder', {});
    }

    const defaultBranch = await git.defaultBranch(dir);
    let baseRef: string | null = cleanText(input.base, 250, 'base') ?? defaultBranch;
    if (baseRef !== null) {
      try {
        assertRef(baseRef, 'base');
        if (!(await git.resolveCommit(dir, baseRef))) {
          problems.push(`Git can't find the base "${baseRef}".`);
        }
      } catch (err) {
        problems.push((err as Error).message);
        baseRef = null;
      }
    }

    // Work in the main checkout (spec section 6.13, item 10).
    if (input.mode === 'main_checkout') {
      const cur = await git.currentBranch(dir);
      actions.push(
        cur.branch
          ? `The task works in the main checkout, on the branch "${cur.branch}" that is checked out now.`
          : 'The task works in the main checkout. Its HEAD is detached.',
      );
      actions.push('ACC creates no branch and no folder, and it changes no files.');
      if (baseRef) actions.push(`The task page compares changes with "${baseRef}".`);
      return finish('main_checkout', { branch: cur.branch, base: baseRef });
    }

    // A task worktree (spec section 6.13, items 2 to 8).
    let branch: string | null = cleanText(input.branch, 100, 'branch name');
    if (!branch && name) branch = await this.proposeBranch(project.id, { name, issue });
    if (branch) {
      try {
        assertBranchName(branch);
      } catch (err) {
        problems.push((err as Error).message);
        branch = null;
      }
    }
    if (!baseRef) problems.push('The repo has no default branch. Pick a base.');

    let branchExists = false;
    let worktreeAbs: string | null = null;
    let folder = '';
    if (branch) {
      branchExists = await git.localBranchExists(dir, branch);
      if (branchExists) {
        const holders = (await git.worktrees(dir)).filter((w) => w.branch === branch);
        if (holders.length > 0) {
          problems.push(`The branch "${branch}" is already checked out in ${holders[0]!.path}. Pick another name.`);
        }
      }
      folder = `${WORKTREES_DIR}/${branch}`;
      worktreeAbs = path.join(dir, ...folder.split('/'));
      if (existsSync(worktreeAbs)) problems.push(`The folder ${folder} already exists. Pick another branch name.`);
    }

    const addsExcludeEntry = !(await git.isIgnored(dir, EXCLUDE_ENTRY));

    // Relative paths only when the runtime's git is 2.48 or later (items 8a to 8c).
    const runtimeRaw = await this.deps.runtimeGit.gitVersion(project).catch(() => null);
    const runtimeVersion = parseGitVersion(runtimeRaw);
    const relativePaths = supportsRelativeWorktrees(runtimeVersion) && supportsRelativeWorktrees(accVersion);
    const alreadyRelative = (await git.getConfig(dir, 'extensions.relativeworktrees')) === 'true';
    const changesGitConfig = relativePaths && !alreadyRelative;

    if (branch) {
      actions.push(
        branchExists
          ? `ACC checks out the existing branch "${branch}". It does not create a new branch.`
          : `ACC creates the branch "${branch}" from "${baseRef ?? '?'}".`,
      );
      actions.push(`ACC creates the worktree folder ${folder} inside the project.`);
      if (branchExists && baseRef) actions.push(`The task page compares changes with "${baseRef}".`);
    }
    if (addsExcludeEntry) {
      actions.push(`ACC adds the line "${EXCLUDE_ENTRY}" to .git/info/exclude. That file stays local and is never committed.`);
    } else {
      actions.push('Git already ignores .claude/worktrees/, so ACC leaves .git/info/exclude unchanged.');
    }
    if (relativePaths) {
      actions.push(
        `Git stores the worktree's links as relative paths, because the runtime has git ${runtimeVersion!.raw}.`,
      );
      actions.push(
        changesGitConfig
          ? "The repo's .git/config changes. Git sets core.repositoryformatversion=1 and extensions.relativeworktrees=true. Git older than 2.48 then refuses to work in this repo."
          : "The repo's .git/config already allows relative worktrees, so it does not change.",
      );
    } else {
      actions.push(
        runtimeVersion
          ? `Git stores the worktree's links as absolute paths, because the runtime has git ${runtimeVersion.raw}, which is older than 2.48.`
          : "Git stores the worktree's links as absolute paths, because ACC does not know the runtime's git version yet.",
      );
      actions.push("The repo's .git/config does not change. ACC runs \"git worktree repair\" before each git operation on the worktree.");
      if (alreadyRelative && runtimeVersion && !supportsRelativeWorktrees(runtimeVersion)) {
        actions.push("This repo already uses relative worktrees, so the runtime's older git can't work in it.");
      }
    }
    actions.push('ACC never pushes the branch and never deletes it.');

    return finish(
      'worktree',
      { branch, branchExists, base: baseRef, folder, addsExcludeEntry, relativePaths, changesGitConfig },
      { worktreeAbs, createBranch: !branchExists, runtimeGitVersion: runtimeRaw ? (runtimeVersion?.raw ?? runtimeRaw) : null },
    );
  }

  /** Creates the task. For a worktree task this creates the branch and the worktree. */
  async create(projectId: number, input: TaskCreateInput): Promise<Task> {
    const project = this.project(projectId);
    return this.withProjectLock(projectId, async () => {
      const plan = await this.plan(project, input);
      const p = plan.preview;
      if (p.problems.length > 0) throw new ConflictError(p.problems.join(' '), { preview: p });
      if (input.planKey !== p.planKey) {
        throw new ConflictError('The plan changed since the preview. Check the new preview and press start again.', {
          preview: p,
        });
      }

      if (p.mode === 'worktree') {
        if (p.addsExcludeEntry) await this.addExcludeEntry(plan.projectDir);
        await mkdir(path.join(plan.projectDir, ...WORKTREES_DIR.split('/')), { recursive: true });
        await this.deps.git.worktreeAdd(plan.projectDir, {
          folder: plan.worktreeAbs!,
          branch: p.branch!,
          createBranch: plan.createBranch,
          base: p.base,
          relative: p.relativePaths,
        });
      }

      const issue = cleanIssue(input.issue);
      const asanaTask = plan.asanaTask;
      const task = this.deps.tasks.insert({
        projectId,
        name: plan.name!,
        description:
          cleanText(input.description, 20000, 'description') ?? issue?.body ?? (asanaTask?.notes.trim() || null),
        doneCriteria: cleanText(input.doneCriteria, 4000, 'done criteria'),
        source: issue ? 'github_issue' : asanaTask ? 'asana' : 'manual',
        sourceRef: asanaTask?.gid ?? null,
        issueNumber: issue?.number ?? null,
        issueUrl: issue?.url ?? null,
        asanaUrl: asanaTask?.url ? asanaTask.url : cleanUrl(input.asanaUrl, 'Asana link'),
        mode: p.mode,
        branch: p.branch,
        baseBranch: p.base,
        worktreeRelPath: p.mode === 'worktree' ? p.folder : null,
        worktreePath: p.mode === 'worktree' ? plan.worktreeAbs : null,
        worktreeRelative: p.mode === 'worktree' && p.relativePaths,
        runtimeGitVersion: plan.runtimeGitVersion,
        modelPin: cleanModelPin(input.modelPin),
      });
      this.deps.bus.publish('task.created', { taskId: task.id, projectId });
      return task;
    });
  }

  /** Adds ".claude/worktrees/" to the repo's local exclude file (spec section 6.13, item 6). */
  private async addExcludeEntry(dir: string): Promise<void> {
    const commonDir = await this.deps.git.commonDir(dir);
    const infoDir = path.join(commonDir, 'info');
    const file = path.join(infoDir, 'exclude');
    await mkdir(infoDir, { recursive: true });
    const current = existsSync(file) ? await readFile(file, 'utf8') : '';
    if (current.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_ENTRY)) return;
    const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
    await appendFile(file, `${prefix}# Added by Agent Command Center for task worktrees.\n${EXCLUDE_ENTRY}\n`);
  }

  // ---- Updates, done, and removal --------------------------------------------

  update(taskId: number, patch: { name?: string; description?: string | null; doneCriteria?: string | null; status?: TaskStatus; modelPin?: string | null; asanaUrl?: string | null }): Task {
    const task = this.task(taskId);
    const p: TaskPatch = {};
    if (patch.name !== undefined) {
      const name = cleanText(patch.name, 200, 'task name');
      if (!name) throw new InvalidInputError('The task needs a name.');
      p.name = name;
    }
    if (patch.description !== undefined) p.description = cleanText(patch.description, 20000, 'description');
    if (patch.doneCriteria !== undefined) p.doneCriteria = cleanText(patch.doneCriteria, 4000, 'done criteria');
    if (patch.modelPin !== undefined) p.modelPin = cleanModelPin(patch.modelPin);
    if (patch.asanaUrl !== undefined) p.asanaUrl = cleanUrl(patch.asanaUrl, 'Asana link');
    if (patch.status !== undefined) {
      if (!['active', 'waiting', 'done'].includes(patch.status)) throw new InvalidInputError('The status is not valid.');
      p.status = patch.status;
    }
    const updated = this.deps.tasks.patch(taskId, p)!;
    this.deps.bus.publish('task.updated', { taskId, projectId: task.projectId, status: updated.status });
    return updated;
  }

  /** Sets the status, for the session manager and the prompt broker. */
  setStatus(taskId: number, status: TaskStatus): Task {
    return this.update(taskId, { status });
  }

  /**
   * Marks the task done (spec section 6.13, item 11). It reports commits that
   * no remote holds, so the page can warn before it offers worktree removal.
   */
  async markDone(taskId: number): Promise<TaskDoneReport> {
    this.task(taskId);
    const task = this.update(taskId, { status: 'done' });
    return this.doneReport(task);
  }

  async doneReport(task: Task): Promise<TaskDoneReport> {
    const project = this.project(task.projectId);
    let unpushed = null;
    if (task.branch && task.mode !== 'project_folder') {
      unpushed = await this.deps.git.unpushed(project.containerPath, task.branch).catch(() => null);
    }
    return { task, unpushed, canRemoveWorktree: this.worktreeExists(project, task) };
  }

  private worktreeAbs(project: Project, task: Task): string | null {
    if (task.mode !== 'worktree' || !task.worktreeRelPath) return null;
    return path.join(project.containerPath, ...task.worktreeRelPath.split('/'));
  }

  private worktreeExists(project: Project, task: Task): boolean {
    const abs = this.worktreeAbs(project, task);
    return abs !== null && !task.worktreeRemovedAt && existsSync(abs);
  }

  /**
   * Removes a done task's worktree after Dave confirms. It refuses a worktree
   * with uncommitted work. It never deletes the branch and never pushes.
   */
  async removeWorktree(taskId: number): Promise<TaskDoneReport> {
    const task = this.task(taskId);
    const project = this.project(task.projectId);
    return this.withProjectLock(project.id, async () => {
      if (task.status !== 'done') throw new ConflictError('Mark the task done before removing its worktree.');
      const abs = this.worktreeAbs(project, task);
      if (!abs || task.worktreeRemovedAt) throw new ConflictError('The task has no worktree to remove.');
      if (existsSync(abs)) {
        if (!task.worktreeRelative) await this.deps.git.worktreeRepair(project.containerPath, [abs]);
        await this.deps.git.worktreeRemove(project.containerPath, abs);
      }
      const updated = this.deps.tasks.patch(taskId, { worktreeRemovedAt: new Date().toISOString() })!;
      this.deps.bus.publish('task.worktree_removed', { taskId, projectId: project.id });
      return this.doneReport(updated);
    });
  }

  // ---- Lookups for other modules ---------------------------------------------

  /**
   * The folder where the task's conversations work (spec section 6.13, item 7).
   * M3 translates accPath or relPath for the project's container.
   */
  workingFolder(taskId: number): TaskWorkingFolder {
    const task = this.task(taskId);
    const project = this.project(task.projectId);
    const removed = task.worktreeRemovedAt !== null;
    const relPath = task.mode === 'worktree' && !removed && task.worktreeRelPath ? task.worktreeRelPath : '';
    return {
      taskId,
      projectId: project.id,
      mode: task.mode,
      relPath,
      accPath: relPath ? path.join(project.containerPath, ...relPath.split('/')) : project.containerPath,
      branch: task.branch,
      worktreeRelative: task.worktreeRelative,
      worktreeRemoved: removed,
    };
  }

  // ---- Git views for the task page -------------------------------------------

  /** Picks the folder, head, and base for the task's git views. */
  private async gitTarget(task: Task): Promise<{ dir: string; head: string; base: string; workingTree: boolean; branchRef: string }> {
    const project = this.project(task.projectId);
    if (isVolumeProject(project)) throw volumeUnavailable(project, 'The branch file views');
    if (task.mode === 'project_folder') throw new ConflictError('This task has no git repo.');
    const git = this.deps.git;
    const base = task.baseBranch ?? (await git.defaultBranch(project.containerPath));
    if (!base) throw new ConflictError('The repo has no base branch to compare with.');
    if (task.mode === 'worktree' && this.worktreeExists(project, task)) {
      const abs = this.worktreeAbs(project, task)!;
      // Absolute-path worktrees need a repair in this environment first (item 8c).
      if (!task.worktreeRelative) await git.worktreeRepair(project.containerPath, [abs]);
      return { dir: abs, head: 'HEAD', base, workingTree: true, branchRef: 'HEAD' };
    }
    if (task.mode === 'worktree') {
      if (!task.branch || !(await git.localBranchExists(project.containerPath, task.branch))) {
        throw new NotFoundError(`The branch "${task.branch ?? ''}" no longer exists.`);
      }
      return { dir: project.containerPath, head: task.branch, base, workingTree: false, branchRef: task.branch };
    }
    return { dir: project.containerPath, head: 'HEAD', base, workingTree: true, branchRef: 'HEAD' };
  }

  async changes(taskId: number): Promise<ChangesResult> {
    const t = await this.gitTarget(this.task(taskId));
    return this.deps.git.changedFiles(t.dir, t.base, { head: t.head, workingTree: t.workingTree });
  }

  async diff(taskId: number, filePath?: string): Promise<DiffResult> {
    const t = await this.gitTarget(this.task(taskId));
    return this.deps.git.diff(t.dir, t.base, { head: t.head, workingTree: t.workingTree, path: filePath });
  }

  async tree(taskId: number, treePath?: string, ref?: string): Promise<TreeResult> {
    const t = await this.gitTarget(this.task(taskId));
    return this.deps.git.tree(t.dir, ref ? assertRef(ref) : t.branchRef, treePath);
  }

  async file(taskId: number, filePath: string, ref?: string): Promise<FileContent> {
    const t = await this.gitTarget(this.task(taskId));
    return this.deps.git.readFile(t.dir, ref ? assertRef(ref) : t.branchRef, filePath);
  }

  // ---- Project-level git views -----------------------------------------------

  private async gitProjectDir(projectId: number): Promise<string> {
    const project = this.project(projectId);
    if (isVolumeProject(project)) throw volumeUnavailable(project, 'The branch and worktree lists');
    if (!(await this.deps.git.isRepoRoot(project.containerPath))) {
      throw new ConflictError('This project is not the top folder of a git repo.');
    }
    return project.containerPath;
  }

  async branches(projectId: number): Promise<BranchList> {
    return this.deps.git.branches(await this.gitProjectDir(projectId));
  }

  /** Every worktree of the project's repo, with ACC tasks marked (spec 6.13, item 12). */
  async worktrees(projectId: number): Promise<WorktreeInfo[]> {
    const dir = await this.gitProjectDir(projectId);
    const root = await realpath(dir).catch(() => dir);
    const tasks = this.deps.tasks
      .listByProject(projectId)
      .filter((t) => t.mode === 'worktree' && t.worktreeRelPath && !t.worktreeRemovedAt);
    const raw = await this.deps.git.worktrees(dir);
    const out: WorktreeInfo[] = [];
    for (const w of raw) {
      const real = await realpath(w.path).catch(() => w.path);
      const rel = path.relative(root, real);
      const relPath = rel === '' ? '' : rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
      const owner = relPath ? tasks.find((t) => t.worktreeRelPath === relPath) : undefined;
      out.push({
        ...w,
        relPath,
        taskId: owner?.id ?? null,
        kind: w.isMain ? 'main' : owner ? 'task' : 'other',
      });
    }
    return out;
  }

  async issues(projectId: number): Promise<GitHubIssue[]> {
    return this.deps.issues.listOpenIssues(this.project(projectId));
  }
}
