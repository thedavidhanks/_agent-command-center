// Puts an existing project on the NAS, and pushes its later commits there
// (spec section 6.11, items 8 to 10).
//
// The NAS key stays in ACC (spec section 6.11, item 5), so no agent can push
// to the NAS. Dave presses a button instead. Each action has a preview, and
// the confirm call must carry the preview's plan key. ACC plans again and
// answers 409 when anything changed.
//
// ACC never forces a push, so a push can only add commits to a NAS branch.
// It reaches the NAS from a clean temporary repo (clean-repo.ts), because an
// agent can write to the project's own .git/config.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { appendFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type { NasActionResult, NasLinkInput, NasLinkPreview, NasProjectStatus, NasPushInput, NasPushPreview, NasStep } from '../../shared/nas-projects.js';
import type { Project } from '../../shared/types.js';
import { remoteHost } from '../accounts/remote.js';
import type { AccountsService } from '../accounts/service.js';
import { displayNameOf, type AccountsStore, type NasAccount } from '../accounts/store.js';
import { RecordFolderIndex } from '../claude-records.js';
import type { Config } from '../config.js';
import type { NasGitExecutor } from '../creation/executors.js';
import type { NasConnection, NasService } from '../creation/nas.js';
import { FIRST_BRANCH, proposeSlug } from '../creation/service.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { GitRunner } from '../git/exec.js';
import { GitService } from '../git/service.js';
import type { PathTranslator } from '../paths.js';
import { inspectProjectFolder, sanitizeRemote } from '../project-folder.js';
import type { ProjectsStore } from '../projects-store.js';
import { isVolumeProject, volumeWhere } from '../volume-project.js';
import { withCleanRepo } from './clean-repo.js';
import { ALWAYS_LEFT_OUT, ignoreLine, looksSecret } from './leave-out.js';

export interface NasProjectsDeps {
  config: Config;
  store: ProjectsStore;
  accounts: AccountsService;
  accountsStore: AccountsStore;
  nas: NasService;
  git: GitRunner;
  nasGit: NasGitExecutor;
  translator: PathTranslator;
  bus: EventBus;
}

/** More files than this mean that the folder holds something that does not belong in git. */
const MAX_FILES = 20_000;
const BIG_FILE = 100 * 1024 * 1024;
const BIG_TOTAL = 1024 * 1024 * 1024;
/** A first commit and its push can hold gigabytes. */
const LONG_MS = 10 * 60_000;
const SHORT_MS = 30_000;
const COMMITS_SHOWN = 20;

const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO_PATH = /^\/[A-Za-z0-9._@/ -]+$/;

/** What a project folder holds: no repo, a repo without commits, or a repo with commits. */
type Local =
  | { state: 'no-git' }
  | { state: 'empty'; branch: string | null; origin: string | null }
  | { state: 'commits'; branch: string | null; origin: string | null; head: string };

interface LinkPlan {
  preview: NasLinkPreview;
  project: Project;
  account: NasAccount;
  connection: NasConnection;
  repoPath: string;
  local: Local;
  ignoreLines: string[];
  message: string;
}

interface PushPlan {
  preview: NasPushPreview;
  project: Project;
  connection: NasConnection;
  repoPath: string;
  sha: string | null;
}

/** What the NAS lacks of one branch. */
interface Gap {
  /** The commit that the NAS branch holds, or null when the NAS lacks the branch. */
  nasHead: string | null;
  /** True when the NAS branch has commits that the local branch lacks. */
  diverged: boolean;
  count: number;
  commits: { sha: string; subject: string }[];
}

const planKeyOf = (material: unknown) => createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
const count = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** The line of git's error output that says what went wrong. */
export function gitErrorLine(stderr: string, fallback: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /^(fatal|error|remote: (fatal|error))\b|rejected|denied/i.test(l)) ?? lines.at(-1) ?? fallback).slice(0, 300);
}

/**
 * The repo path on the NAS that an origin URL names, or why ACC can't use it.
 * ACC accepts only a path inside the account's base path, on the account's own
 * host and port.
 */
export function nasRepoPath(origin: string, account: Pick<NasAccount, 'settings'>): { path: string } | { problem: string } {
  const s = account.settings;
  const raw = origin.trim();
  if (remoteHost(raw) !== s.host.toLowerCase()) return { problem: `The project's remote ${sanitizeRemote(raw)} is not on ${s.host}.` };
  let repo: string;
  const scp = /^(?:[^@/\s:]+@)?[^/\s:]+:(?!\/\/)(.*)$/.exec(raw);
  if (/^ssh:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      const port = Number(u.port || 22);
      if (port !== s.port) return { problem: `The project's remote uses the SSH port ${port}, and the NAS account uses ${s.port}.` };
      repo = decodeURIComponent(u.pathname);
    } catch {
      return { problem: `ACC can't read the remote ${sanitizeRemote(raw)}.` };
    }
  } else if (scp) repo = scp[1]!;
  else return { problem: `ACC reaches the NAS only over SSH, and the remote is ${sanitizeRemote(raw)}.` };
  if (!REPO_PATH.test(repo) || repo.split('/').includes('..')) return { problem: `ACC can't use the remote's path ${repo} on the NAS.` };
  repo = path.posix.normalize(repo).replace(/\/+$/, '');
  if (!repo.startsWith(`${s.basePath}/`)) return { problem: `The remote's path ${repo} is outside the NAS account's base path ${s.basePath}.` };
  return { path: repo };
}

export class NasProjectsService {
  private lock: Promise<unknown> = Promise.resolve();
  private readonly git: GitService;

  constructor(private readonly d: NasProjectsDeps) {
    this.git = new GitService(d.git);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.catch(() => undefined).then(fn);
    this.lock = run;
    return run;
  }

  private project(id: number): Project {
    const p = this.d.store.get(id);
    if (!p) throw new NotFoundError('Project not found.');
    return p;
  }

  private async text(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
    return (await this.d.git.run(args, { cwd, timeoutMs })).stdout.toString('utf8');
  }

  /** Reads the folder's git state. It writes nothing. */
  private async local(project: Project): Promise<Local | { problem: string }> {
    const dir = project.containerPath;
    if (!existsSync(dir)) return { problem: `The folder ${project.relPath} is missing.` };
    const gitDir = lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
    if (!gitDir) return { state: 'no-git' };
    if (!gitDir.isDirectory()) return { problem: `The .git in ${project.relPath} is a file or a link, not a folder. ACC can put only a whole repo on the NAS.` };
    if (!(await this.git.isRepoRoot(dir))) return { problem: `Git can't read the repo in ${project.relPath}.` };
    const { branch, head } = await this.git.currentBranch(dir);
    const origin = await this.git.getConfig(dir, 'remote.origin.url');
    return head ? { state: 'commits', branch, origin, head } : { state: 'empty', branch, origin };
  }

  async status(projectId: number): Promise<NasProjectStatus> {
    const project = this.project(projectId);
    const accounts = this.d.accountsStore.vcAccounts().filter((a) => a.kind === 'nas');
    const base: NasProjectStatus = { mode: 'none', reason: null, accounts: [], suggestedAccountId: null, suggestedRepoName: '', remoteUrl: null, branches: [] };
    const onNas = (remote: string | null) => this.d.accounts.remoteKind(remote).kind === 'nas';
    if (isVolumeProject(project)) {
      return onNas(project.gitRemote) ? { ...base, reason: `ACC can't push a project in an ACC volume to the NAS yet. ${volumeWhere(project)}` } : base;
    }
    // Without a NAS account, no remote counts as the NAS, so there is nothing to offer.
    if (accounts.length === 0) return base;
    const local = await this.local(project);
    if ('problem' in local) return { ...base, reason: local.problem };
    const origin = local.state === 'no-git' ? null : local.origin;
    if (!origin) {
      return {
        ...base,
        mode: 'link',
        accounts: accounts.map((a) => ({ id: a.id, name: displayNameOf(a) })),
        suggestedAccountId: (accounts.find((a) => a.id === project.vcAccountId) ?? (accounts.length === 1 ? accounts[0] : undefined))?.id ?? null,
        suggestedRepoName: proposeSlug(project.name),
      };
    }
    if (!onNas(origin)) return base;
    const names = (await this.git.branches(project.containerPath)).local.map((b) => b.name);
    if (local.state !== 'commits' || names.length === 0) return { ...base, reason: 'The project has no commit yet, so there is nothing to push to the NAS.' };
    return {
      ...base,
      mode: 'push',
      remoteUrl: sanitizeRemote(origin),
      branches: local.branch ? [local.branch, ...names.filter((n) => n !== local.branch)] : names,
    };
  }

  /** What stops any NAS action with this account, before ACC reaches the NAS. */
  private accountProblems(connection: NasConnection): string[] {
    const problems: string[] = [];
    if (!connection.keyStatus().exists) problems.push('The NAS account has no key yet. Make one on the Settings page, under Accounts, and add it to the NAS first.');
    if (!connection.pinnedHostKey()) problems.push('ACC has not trusted the host key of this NAS yet. Check it and trust it on the Settings page, under Accounts, first.');
    return problems;
  }

  // ---- Putting a project on the NAS ------------------------------------------------

  /** Every file that a first commit would hold. Git itself applies the folder's own .gitignore files. */
  private async candidateFiles(dir: string, local: Local): Promise<string[]> {
    const args = ['ls-files', '--others', '--exclude-standard', ...ALWAYS_LEFT_OUT.map((p) => `--exclude=${p}`), '-z'];
    const list = async (opts: string[]) => (await this.text(dir, [...opts, ...args], 120_000)).split('\0').filter(Boolean).sort();
    if (local.state !== 'no-git') return list([]);
    // Git lists files only for a repo, so ACC uses a throwaway repo outside the folder.
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'acc-nas-list-'));
    try {
      await this.d.git.run(['init', '--quiet', '--template=', '.'], { cwd: tmp });
      return await list([`--git-dir=${path.join(tmp, '.git')}`, `--work-tree=${dir}`]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  private async measure(dir: string, files: string[]): Promise<{ total: number; big: string[] }> {
    let total = 0;
    const big: string[] = [];
    for (let i = 0; i < files.length; i += 200) {
      const part = files.slice(i, i + 200);
      const sizes = await Promise.all(part.map((f) => lstat(path.join(dir, f)).then((s) => s.size, () => 0)));
      sizes.forEach((n, j) => {
        total += n;
        if (n > BIG_FILE) big.push(`${part[j]!} (${size(n)})`);
      });
    }
    return { total, big };
  }

  /** Plans the first commit, and adds its problems, warnings, and actions to the lists. */
  private async planFirstCommit(
    project: Project,
    account: NasAccount,
    local: Local,
    includeSecrets: boolean,
    out: { problems: string[]; warnings: string[]; actions: string[] },
  ): Promise<{ files: string[]; secrets: string[]; totalBytes: number }> {
    const dir = project.containerPath;
    if (local.state === 'empty' && (await this.text(dir, ['ls-files', '--cached', '-z'])) !== '') {
      out.problems.push('The repo has staged files but no commit yet. Commit them or unstage them first.');
    }
    const all = await this.candidateFiles(dir, local);
    // Git lists a repo inside the folder as one name with a slash at its end.
    const nested = all.filter((f) => f.endsWith('/'));
    const plain = all.filter((f) => !f.endsWith('/'));
    if (plain.some((f) => f.includes('\n'))) out.problems.push('A file name in the folder holds a line break. Rename the file first.');
    const secrets = plain.filter(looksSecret);
    let files = includeSecrets ? plain : plain.filter((f) => !looksSecret(f));
    let totalBytes = 0;
    if (files.length === 0) out.problems.push('The folder holds no file that ACC can commit.');
    const total = files.length;
    if (total > MAX_FILES) {
      out.problems.push(`The first commit would hold ${count(total, 'file')}, and ACC stops at ${MAX_FILES.toLocaleString('en-US')}. Add a .gitignore file that leaves out generated folders.`);
      files = files.slice(0, MAX_FILES);
    } else {
      const m = await this.measure(dir, files);
      totalBytes = m.total;
      if (m.big.length > 0) out.warnings.push(`The first commit holds very large files, and git keeps every version of them: ${m.big.slice(0, 5).join(', ')}.`);
      if (m.total > BIG_TOTAL) out.warnings.push(`The first commit holds ${size(m.total)}, so the commit and the push can take many minutes.`);
    }
    if (nested.length > 0) {
      out.warnings.push(`The folder holds ${count(nested.length, 'other git repo')}, which ACC leaves out: ${nested.slice(0, 5).join(', ')}. Add each one to ACC as its own project.`);
    }
    if (secrets.length > 0) {
      out.warnings.push(
        includeSecrets
          ? `The first commit holds ${count(secrets.length, 'file')} that may hold secrets. Git keeps them in its history even after you delete them.`
          : `ACC leaves out ${count(secrets.length, 'file')} that may hold secrets. The NAS gets no copy of them.`,
      );
    }
    if (local.state === 'no-git') {
      const parent = await this.git.repoRoot(dir);
      if (parent) out.warnings.push(`The folder sits inside the git repo ${parent}. That repo then treats this folder as a separate repo.`);
      out.actions.push(`ACC creates a git repo in ${project.relPath} on the branch "${FIRST_BRANCH}". Commits use ${account.commitName ?? 'missing'} <${account.commitEmail ?? 'missing'}>.`);
    }
    out.actions.push(`ACC commits ${count(total, 'file')} (${size(totalBytes)}). It changes no file in the folder.`);
    out.actions.push('ACC tells git to ignore dependency folders and the files that it leaves out. It writes that list to .git/info/exclude.');
    return { files, secrets, totalBytes };
  }

  private async planLink(projectId: number, input: NasLinkInput): Promise<LinkPlan> {
    const project = this.project(projectId);
    const account = this.d.accounts.vcFrom(input.accountId);
    if (account?.kind !== 'nas') throw new InvalidInputError('Pick a NAS account.');
    if (isVolumeProject(project)) throw new ConflictError(`ACC can't put a project in an ACC volume on the NAS yet. ${volumeWhere(project)}`);
    const connection = this.d.nas.for(account);
    const problems = this.accountProblems(connection);
    const reachable = problems.length === 0;
    const warnings: string[] = [];
    const actions: string[] = [];
    const { host, user, basePath } = account.settings;

    const repoName = input.repoName.trim().replace(/\.git$/i, '');
    const nameOk = REPO_NAME.test(repoName);
    if (!nameOk) problems.push('The repo name may hold only letters, digits, ".", "_", and "-", and it must start with a letter or digit.');
    const repoPath = `${basePath}/${nameOk ? repoName : 'repo'}.git`;
    const url = connection.urlOf(repoPath);
    if (!account.commitName || !account.commitEmail) {
      problems.push(`The account "${displayNameOf(account)}" has no commit name and email. Set them on the Settings page, under Accounts.`);
    }

    const accountChanges = project.vcAccountId !== account.id;
    if (accountChanges) {
      const old = project.vcAccountId === null ? null : this.d.accountsStore.vc(project.vcAccountId);
      actions.push(`ACC makes "${displayNameOf(account)}" the project's version control account.`);
      warnings.push(
        old
          ? `The project's agents lose the login of "${displayNameOf(old)}", because a project on the NAS uses the NAS account. ACC closes the project's open conversations, and you can continue them afterward.`
          : 'ACC closes the project\'s open conversations to change its account. You can continue them afterward.',
      );
    }

    const read = await this.local(project);
    const local: Local = 'problem' in read ? { state: 'no-git' } : read;
    if ('problem' in read) problems.push(read.problem);
    if (local.state !== 'no-git' && local.origin) problems.push(`The project already has the remote ${sanitizeRemote(local.origin)}.`);
    const branch = local.state === 'no-git' ? FIRST_BRANCH : local.branch;
    if (!branch) problems.push('The project has no branch checked out. Check out a branch first.');

    const includeSecrets = input.includeSecrets === true;
    let first: { files: string[]; secrets: string[]; totalBytes: number } = { files: [], secrets: [], totalBytes: 0 };
    if (!('problem' in read)) {
      if (local.state !== 'commits') first = await this.planFirstCommit(project, account, local, includeSecrets, { problems, warnings, actions });
      else if (await this.git.isDirty(project.containerPath)) {
        warnings.push('The folder has changes that are not committed. The NAS gets only commits, so it does not get these changes.');
      }
    }

    let basePathExists = true;
    if (reachable && nameOk) {
      try {
        const remote = await connection.repoState(repoPath);
        basePathExists = remote.basePathExists;
        if (remote.state !== 'missing') problems.push(`The NAS already has ${repoPath}. Pick another repo name.`);
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    if (!basePathExists) warnings.push(`The base path ${basePath} does not exist on the NAS, so ACC creates it. Check the path if you expected it to be there.`);
    actions.push(`ACC signs in to ${user}@${host} and creates the folder ${repoPath} as an empty git repo.`);
    actions.push(`ACC adds ${url} as the project's origin.`);
    actions.push(`ACC pushes the branch "${branch ?? FIRST_BRANCH}" to the NAS.`);

    const { files, secrets, totalBytes } = first;
    const ignoreLines = [...ALWAYS_LEFT_OUT, ...(includeSecrets ? [] : secrets.map(ignoreLine))];
    const identity = [account.id, account.commitName, account.commitEmail];
    const planKey = planKeyOf({ projectId, identity, accountChanges, url, local, branch, files, secrets, includeSecrets, basePathExists, problems });
    return {
      preview: { projectId, accountId: account.id, repoName, url, branch: branch ?? FIRST_BRANCH, files, totalBytes, secrets, includeSecrets, actions, warnings, problems, planKey },
      project,
      account,
      connection,
      repoPath,
      local,
      ignoreLines,
      message: `Add ${project.name} to git with Agent Command Center`,
    };
  }

  async previewLink(projectId: number, input: NasLinkInput): Promise<NasLinkPreview> {
    return (await this.planLink(projectId, input)).preview;
  }

  link(projectId: number, input: NasLinkInput & { planKey: string }): Promise<NasActionResult> {
    return this.serial(async () => {
      const plan = await this.planLink(projectId, input);
      const { preview, project, account, connection, repoPath, local } = plan;
      if (preview.problems.length > 0) throw new ConflictError(preview.problems.join(' '), { preview });
      if (input.planKey !== preview.planKey) throw new ConflictError('The plan changed since the preview. Check the new preview and confirm again.', { preview });
      const dir = project.containerPath;
      const steps: NasStep[] = [];
      const step = async (name: NasStep['step'], done: string, failed: string, fn: () => Promise<unknown>): Promise<boolean> => {
        try {
          await fn();
          steps.push({ step: name, ok: true, message: done });
          return true;
        } catch (err) {
          steps.push({ step: name, ok: false, message: `${failed} ${(err as Error).message}` });
          return false;
        }
      };

      // The account comes first. A busy agent can block only this step, and it touches no file.
      if (project.vcAccountId !== account.id) {
        this.refresh(project);
        await this.d.accounts.setProjectAccounts(projectId, { vcAccountId: account.id });
        steps.push({ step: 'account', ok: true, message: `The project now uses the account "${displayNameOf(account)}".` });
      }
      try {
        if (local.state !== 'commits') {
          const committed = await step('git', `ACC committed ${count(preview.files.length, 'file')}.`, 'ACC could not make the first commit.', () => this.firstCommit(plan));
          if (!committed) return { ok: false, steps };
        }
        const made = await step('remote', `ACC created ${repoPath} on the NAS and added it as origin.`, 'ACC could not create the repo on the NAS.', async () => {
          await connection.createRepo(repoPath, preview.branch);
          await this.d.git.run(['remote', 'add', 'origin', preview.url], { cwd: dir });
        });
        if (!made) return { ok: false, steps };
        const pushed = await step('push', `ACC pushed "${preview.branch}" to the NAS.`, 'The push failed.', async () => {
          const sha = await this.git.resolveCommit(dir, `refs/heads/${preview.branch}`);
          if (!sha) throw new ConflictError(`The branch "${preview.branch}" has no commit.`);
          await this.pushCommit({ project, connection, repoPath, branch: preview.branch, sha });
        });
        return { ok: pushed, steps };
      } finally {
        this.refresh(project);
        this.d.bus.publish('project.updated', { projectId });
      }
    });
  }

  /** Makes the first commit from exactly the files that the preview named. */
  private async firstCommit({ preview, project, account, local, ignoreLines, message }: LinkPlan): Promise<void> {
    const dir = project.containerPath;
    const created = local.state === 'no-git';
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'acc-nas-add-'));
    try {
      if (created) {
        await this.d.git.run(['init', '-b', FIRST_BRANCH], { cwd: dir });
        await this.d.git.run(['config', 'user.name', account.commitName!], { cwd: dir });
        await this.d.git.run(['config', 'user.email', account.commitEmail!], { cwd: dir });
      }
      await mkdir(path.join(dir, '.git', 'info'), { recursive: true });
      await appendFile(path.join(dir, '.git', 'info', 'exclude'), `\n# Agent Command Center left these out of the first commit.\n${ignoreLines.join('\n')}\n`);
      const list = path.join(tmp, 'files');
      await writeFile(list, preview.files.join('\0'));
      const config = ['commit.gpgsign=false', ...(await this.git.filterOverrides(dir)), `user.name=${account.commitName!}`, `user.email=${account.commitEmail!}`];
      await this.d.git.run(['--literal-pathspecs', 'add', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], { cwd: dir, config, timeoutMs: LONG_MS });
      await this.d.git.run(['commit', '--quiet', '-m', message], { cwd: dir, config, timeoutMs: LONG_MS });
    } catch (err) {
      // ACC undoes its own part, so Dave can try again. It removes only a repo that it made just now.
      const head = await this.git.resolveCommit(dir, 'HEAD').catch(() => 'unknown');
      if (head === null && created) await rm(path.join(dir, '.git'), { recursive: true, force: true });
      else if (head === null) await this.d.git.run(['read-tree', '--empty'], { cwd: dir }).catch(() => undefined);
      throw err;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ---- Pushing later commits -------------------------------------------------------

  /** Pushes one commit to one branch. Git refuses it when the NAS branch holds other commits, because ACC never forces. */
  private async pushCommit(p: { project: Project; connection: NasConnection; repoPath: string; branch: string; sha: string }): Promise<void> {
    const dir = p.project.containerPath;
    await p.connection.requireTrustedHostKey();
    await withCleanRepo(this.d.git, dir, async (gitDir) => {
      // The option names git itself, because a NAS may lack git-receive-pack on its path.
      const args = ['push', '--receive-pack=git receive-pack', '--', p.connection.urlOf(p.repoPath), `${p.sha}:refs/heads/${p.branch}`];
      const r = await this.d.nasGit.run({ gitDir, keyPath: p.connection.keyPath(), args, timeoutMs: LONG_MS });
      if (r.code !== 0) throw new ConflictError(gitErrorLine(r.stderr, `Git exited with code ${r.code}.`));
    });
    // The push ran outside the project's repo, so ACC records there what the NAS now has.
    // The push already worked, so a failure here only leaves that record old.
    try {
      await this.d.git.run(['update-ref', `refs/remotes/origin/${p.branch}`, p.sha], { cwd: dir });
      if (!(await this.git.getConfig(dir, `branch.${p.branch}.remote`))) {
        await this.d.git.run(['branch', `--set-upstream-to=origin/${p.branch}`, p.branch], { cwd: dir });
      }
    } catch {
      // See above.
    }
  }

  /** Compares a commit with the branches that the NAS repo holds. */
  private gap(dir: string, connection: NasConnection, repoPath: string, branch: string, sha: string, repoExists: boolean): Promise<Gap> {
    return withCleanRepo(this.d.git, dir, async (gitDir) => {
      const known: string[] = [];
      let nasHead: string | null = null;
      if (repoExists) {
        const args = ['ls-remote', '--heads', '--upload-pack=git upload-pack', '--', connection.urlOf(repoPath)];
        const r = await this.d.nasGit.run({ gitDir, keyPath: connection.keyPath(), args, timeoutMs: SHORT_MS });
        if (r.code !== 0) throw new ConflictError(`ACC could not read the branches on the NAS. ${gitErrorLine(r.stderr, `Git exited with code ${r.code}.`)}`);
        for (const line of r.stdout.split('\n')) {
          const m = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line.trim());
          if (!m) continue;
          if (m[2] === branch) nasHead = m[1]!;
          if ((await this.d.git.run(['cat-file', '-e', `${m[1]!}^{commit}`], { cwd: gitDir, okCodes: [0, 1, 128] })).code === 0) known.push(m[1]!);
        }
      }
      if (nasHead) {
        const contained = known.includes(nasHead) && (await this.d.git.run(['merge-base', '--is-ancestor', nasHead, sha], { cwd: gitDir, okCodes: [0, 1] })).code === 0;
        if (!contained) return { nasHead, diverged: true, count: 0, commits: [] };
      }
      const range = [sha, ...(known.length > 0 ? ['--not', ...known] : [])];
      const total = Number((await this.text(gitDir, ['rev-list', '--count', ...range])).trim());
      const log = await this.text(gitDir, ['log', '-n', String(COMMITS_SHOWN), '--format=%H %s', ...range]);
      const commits = log.split('\n').filter(Boolean).map((l) => ({ sha: l.split(' ')[0]!, subject: l.slice(l.indexOf(' ') + 1) }));
      return { nasHead, diverged: false, count: total, commits };
    });
  }

  private async planPush(projectId: number, input: NasPushInput): Promise<PushPlan> {
    const project = this.project(projectId);
    if (isVolumeProject(project)) throw new ConflictError(`ACC can't push a project in an ACC volume to the NAS yet. ${volumeWhere(project)}`);
    // ACC uses only the project's own account. It never falls back to another account's key (anti-goal 1).
    const account = this.d.accounts.vcFrom(project.vcAccountId);
    if (account?.kind !== 'nas') throw new ConflictError("The project does not use a NAS account. Pick one in the project's settings, under Accounts.");
    const connection = this.d.nas.for(account);
    const local = await this.local(project);
    if ('problem' in local) throw new ConflictError(local.problem);
    if (local.state === 'no-git' || !local.origin) throw new ConflictError('The project has no remote yet. Put it on the NAS first.');
    const where = nasRepoPath(local.origin, account);
    if ('problem' in where) throw new ConflictError(where.problem);

    const dir = project.containerPath;
    const { branch } = input;
    const { host, user, basePath } = account.settings;
    const problems = this.accountProblems(connection);
    const warnings: string[] = [];
    const actions: string[] = [];
    let repoPath = where.path;
    const sha = (await this.git.localBranchExists(dir, branch)) ? await this.git.resolveCommit(dir, `refs/heads/${branch}`) : null;
    if (!sha) problems.push(`The project has no branch "${branch}".`);
    if ((await this.text(dir, ['rev-parse', '--is-shallow-repository'])).trim() === 'true') {
      problems.push('The project is a shallow clone, which lacks older commits. Run "git fetch --unshallow" in it first.');
    }

    let createsRepo = false;
    let gap: Gap = { nasHead: null, diverged: false, count: 0, commits: [] };
    if (problems.length === 0 && sha) {
      try {
        let remote = await connection.repoState(repoPath);
        // Git also finds "notes.git" on the server when the URL says "notes".
        if (remote.state === 'missing' && !repoPath.endsWith('.git')) {
          repoPath = `${repoPath}.git`;
          remote = await connection.repoState(repoPath);
        }
        if (remote.state === 'other') problems.push(`The NAS folder ${repoPath} is not a bare git repo, so ACC can't push to it.`);
        else {
          createsRepo = remote.state === 'missing';
          if (createsRepo && !remote.basePathExists) warnings.push(`The base path ${basePath} does not exist on the NAS, so ACC creates it. Check the path if you expected it to be there.`);
          gap = await this.gap(dir, connection, repoPath, branch, sha, !createsRepo);
          if (gap.diverged) problems.push(`The branch "${branch}" on the NAS has commits that this project's branch lacks. ACC never overwrites them. Merge them into the project first.`);
        }
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        problems.push(err.message);
      }
    }

    const upToDate = sha !== null && gap.nasHead === sha;
    if (problems.length === 0 && !upToDate) {
      if (createsRepo) actions.push(`The NAS has no repo at ${repoPath}. ACC signs in to ${user}@${host} and creates that folder as an empty git repo.`);
      actions.push(
        gap.count > 0
          ? `ACC pushes ${count(gap.count, 'commit')} on the branch "${branch}" to ${repoPath}. It never overwrites commits on the NAS.`
          : `ACC adds the branch "${branch}" to ${repoPath}. The NAS already has its commits.`,
      );
    }
    if (branch === local.branch && (await this.git.isDirty(dir))) {
      warnings.push('The folder has changes that are not committed. The NAS gets only commits, so it does not get these changes.');
    }
    const clean = sanitizeRemote(local.origin);
    const sharing = this.d.store.list().filter((p) => p.id !== projectId && p.gitRemote === clean);
    if (sharing.length > 0) warnings.push(`Another project uses the same repo on the NAS: ${sharing.map((p) => p.name).join(', ')}.`);

    const url = connection.urlOf(repoPath);
    const planKey = planKeyOf({ projectId, account: account.id, url, branch, sha, nasHead: gap.nasHead, createsRepo, problems });
    return {
      preview: { projectId, branch, url, upToDate, createsRepo, commitCount: gap.count, commits: gap.commits, actions, warnings, problems, planKey },
      project,
      connection,
      repoPath,
      sha,
    };
  }

  async previewPush(projectId: number, input: NasPushInput): Promise<NasPushPreview> {
    return (await this.planPush(projectId, input)).preview;
  }

  push(projectId: number, input: NasPushInput & { planKey: string }): Promise<NasActionResult> {
    return this.serial(async () => {
      const { preview, project, connection, repoPath, sha } = await this.planPush(projectId, input);
      const { branch } = preview;
      if (preview.problems.length > 0 || !sha) throw new ConflictError(preview.problems.join(' '), { preview });
      if (input.planKey !== preview.planKey) throw new ConflictError('The plan changed since the preview. Check the new preview and confirm again.', { preview });
      if (preview.upToDate) return { ok: true, steps: [{ step: 'push', ok: true, message: `The NAS already has every commit of "${branch}".` }] };
      const steps: NasStep[] = [];
      if (preview.createsRepo) {
        try {
          await connection.createRepo(repoPath, (await this.git.defaultBranch(project.containerPath)) ?? branch);
          steps.push({ step: 'remote', ok: true, message: `ACC created ${repoPath} on the NAS.` });
        } catch (err) {
          return { ok: false, steps: [{ step: 'remote', ok: false, message: `ACC could not create the repo on the NAS. ${(err as Error).message}` }] };
        }
      }
      try {
        await this.pushCommit({ project, connection, repoPath, branch, sha });
        steps.push({ step: 'push', ok: true, message: `ACC pushed "${branch}" to the NAS.` });
      } catch (err) {
        steps.push({ step: 'push', ok: false, message: `The push failed. ${(err as Error).message}` });
      }
      this.refresh(project);
      this.d.bus.publish('project.updated', { projectId });
      return { ok: steps.every((s) => s.ok), steps };
    });
  }

  /** Reads the folder's facts again, so the project's page shows its repo and its remote at once. */
  private refresh(project: Project): void {
    const facts = inspectProjectFolder(project.containerPath, {
      translator: this.d.translator,
      records: new RecordFolderIndex(this.d.config.hostClaudeProjectsDir ?? path.join(this.d.config.workspaceDir, '.no-records')),
      accRepoDir: this.d.config.accRepoDir,
    });
    this.d.store.refreshFacts(project.id, facts);
  }
}
