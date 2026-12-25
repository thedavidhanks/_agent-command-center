// Project creation (spec section 6.11).
//
// Creation has two steps. The preview lists every file with its contents,
// every git command, the remote that ACC will create, the push, and the ACC
// container definition. The create call must carry the preview's plan key.
// ACC plans again and answers 409 when anything changed since the preview.
//
// Files go only into ACC's own projects/<slug>/ folder, which the creation
// form's confirm step allows (CLAUDE.md rule 2). A GitHub repo needs its own
// confirmation on top of that: the create call must name the exact repo from
// the preview in confirmGitHubRepo (spec section 6.11, item 5). The container
// definition goes through the runtime manager's setDefinition, which writes
// containers/<slug>/ only with confirm (spec section 6.4).
//
// ACC pushes once, to send the first commit. It never pushes on a schedule
// (spec section 6.11, item 7).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import '../../shared/creation.js';
import type {
  CreationForm,
  CreationPreview,
  CreationRemotePlan,
  CreationResult,
  CreationStep,
  PlannedCommand,
  PlannedFile,
} from '../../shared/creation.js';
import { ACC_ADDONS, ACC_TEMPLATES, type AccAddon, type AccTemplate } from '../../shared/runtime.js';
import type { EventBus } from '../../shared/events.js';
import type { CatalogService } from '../catalog/service.js';
import { mergeBundles } from '../catalog/rules.js';
import { KIND_NAMES } from '../../shared/account-model.js';
import type { AccountsService } from '../accounts/service.js';
import { displayNameOf, type AsanaAccount, type VcAccount } from '../accounts/store.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import type { GitRunner } from '../git/exec.js';
import type { Indexer } from '../indexing/indexer.js';
import type { BitbucketService } from '../bitbucket/service.js';
import { BITBUCKET_API_URL, createRepoBody } from '../bitbucket/client.js';
import { RecordFolderIndex } from '../claude-records.js';
import { PathTranslator } from '../paths.js';
import { inspectProjectFolder } from '../project-folder.js';
import type { ProjectsStore } from '../projects-store.js';
import type { RuntimeManager } from '../runtime/index.js';
import type { Settings } from '../settings.js';
import { shellQuote, type GitHubExecutor, type PushExecutor, type SshExecutor } from './executors.js';
import type { NasService } from './nas.js';
import { resolveSelection } from './selection.js';

export interface CreationServiceDeps {
  db: Db;
  bus: EventBus;
  config: Pick<Config, 'accRepoDir' | 'workspaceDir'> & Partial<Pick<Config, 'hostWorkspaceDir' | 'hostClaudeProjectsDir'>>;
  settings: Settings;
  accounts: AccountsService;
  catalog: CatalogService;
  runtime: RuntimeManager;
  indexer: Indexer;
  store: ProjectsStore;
  git: GitRunner;
  nas: NasService;
  ssh: SshExecutor;
  github: GitHubExecutor;
  push: PushExecutor;
  /** Bitbucket repo creation (milestone M19). */
  bitbucket: BitbucketService;
  /** The shared translator, which follows a detected host path (Phase 8 spec section 4.3). Defaults to one built from the config. */
  translator?: PathTranslator;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface CreateInput extends CreationForm {
  planKey: string;
  /** Must equal the preview's remote.githubRepo when the remote is GitHub. */
  confirmGitHubRepo?: string | null;
  /** Must equal the preview's remote.bitbucketRepo when the remote is Bitbucket (milestone M19). */
  confirmBitbucketRepo?: string | null;
}

interface NormalForm {
  name: string;
  slug: string;
  description: string;
  instructions: string | null;
  kind: 'code' | 'topic';
  /** Null when Dave picked none, which is a problem, because creation needs a remote. */
  account: VcAccount | null;
  asana: AsanaAccount | null;
  template: AccTemplate | null;
  addons: AccAddon[];
  catalogItems: string[];
  bundles: (string | number)[];
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const FIRST_BRANCH = 'main';

/** Proposes a folder name from the project name. */
export function proposeSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return slug || 'project';
}

function text(v: unknown, max: number, what: string, problems: string[]): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') {
    problems.push(`The ${what} must be text.`);
    return '';
  }
  const t = v.trim();
  if (t.length > max) problems.push(`The ${what} is longer than ${max} characters.`);
  return t;
}

/** The commit identity of an account. The placeholders show only in a preview that has problems. */
function identityOf(account: VcAccount | null): { name: string; email: string; account: string } {
  return { name: account?.commitName ?? 'missing', email: account?.commitEmail ?? 'missing', account: account ? displayNameOf(account) : 'none' };
}

function ofKind<K extends VcAccount['kind']>(account: VcAccount | null, kind: K): Extract<VcAccount, { kind: K }> {
  if (account?.kind !== kind) throw new Error(`The project needs a ${KIND_NAMES[kind]} account.`);
  return account as Extract<VcAccount, { kind: K }>;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

export class CreationService {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: CreationServiceDeps) {}

  private get projectsDir(): string {
    return path.join(this.deps.config.accRepoDir, 'projects');
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private normalize(form: CreationForm, problems: string[]): NormalForm {
    const name = text(form.name, 100, 'name', problems);
    if (!name) problems.push('The project needs a name.');
    const rawSlug = text(form.slug, 63, 'folder name', problems);
    const slug = rawSlug || proposeSlug(name);
    if (!SLUG.test(slug)) problems.push('The folder name may hold only lowercase letters, digits, and "-", and it must start with a letter or digit.');
    const description = text(form.description, 2000, 'description', problems);
    if (!description) problems.push('The project needs a description.');
    const instructions = text(form.instructions, 20000, 'instructions', problems) || null;
    const kind = form.kind === 'topic' ? 'topic' : 'code';
    if (form.kind !== 'code' && form.kind !== 'topic') problems.push('The kind must be "code" or "topic".');
    // Creation pushes the first commit, so it needs an account. The account's
    // kind decides the remote (Phase 8 spec section 5.4, item 2).
    const account = this.deps.accounts.vcFrom(form.vcAccountId);
    const asana = this.deps.accounts.asanaFrom(form.asanaAccountId);
    if (!account) problems.push('Pick a version control account. ACC creates the remote with it and pushes the first commit there.');
    else {
      if (form.remote !== account.kind) {
        problems.push(`The remote and the account don't match. The account "${displayNameOf(account)}" is a ${KIND_NAMES[account.kind]} account, so the remote must be on ${KIND_NAMES[account.kind]}.`);
      }
      if (!account.commitName || !account.commitEmail) {
        problems.push(`The account "${displayNameOf(account)}" has no commit name and email. Set them on the Settings page, under Accounts.`);
      }
    }

    const rawTemplate = form.template ?? null;
    let template: AccTemplate | null = null;
    if (rawTemplate !== null && rawTemplate !== 'none') {
      if ((ACC_TEMPLATES as readonly string[]).includes(rawTemplate)) template = rawTemplate as AccTemplate;
      else problems.push(`The template "${String(rawTemplate)}" is not known.`);
    }
    const addons: AccAddon[] = [];
    for (const a of form.addons ?? []) {
      if ((ACC_ADDONS as readonly string[]).includes(a)) {
        if (!addons.includes(a)) addons.push(a);
      } else problems.push(`The add-on "${String(a)}" is not known.`);
    }
    addons.sort();
    return {
      name,
      slug,
      description,
      instructions,
      kind,
      account,
      asana,
      template,
      addons,
      catalogItems: [...new Set((form.catalogItems ?? []).map(String))],
      bundles: [...new Set(form.bundles ?? [])],
    };
  }

  /** Returns exactly what creation will do. It writes nothing. */
  preview(form: CreationForm): CreationPreview {
    const problems: string[] = [];
    const warnings: string[] = [];
    const actions: string[] = [];
    const f = this.normalize(form, problems);
    const folder = `projects/${f.slug}`;
    const projectDir = path.join(this.projectsDir, f.slug);

    if (existsSync(projectDir)) problems.push(`The folder ${folder} already exists. Pick another folder name.`);
    const taken = this.deps.db.prepare('SELECT rel_path FROM projects WHERE slug = ?').get(f.slug) as { rel_path: string } | undefined;
    if (taken) problems.push(`The project ${taken.rel_path} already uses the slug "${f.slug}". Pick another folder name.`);
    if (existsSync(path.join(this.deps.runtime.definitionsDir, f.slug))) {
      problems.push(`The folder containers/${f.slug} already exists. Pick another folder name.`);
    }

    // Catalog items (spec section 6.12, item 2) and bundles (item 3).
    const selection = resolveSelection(this.deps.catalog, f.catalogItems);
    problems.push(...selection.problems);
    warnings.push(...selection.warnings);
    let permissions = { allow: [] as string[], deny: [] as string[] };
    try {
      permissions = mergeBundles(this.deps.catalog.bundles.getMany(f.bundles));
    } catch (err) {
      problems.push((err as Error).message);
    }

    // The container definition (spec sections 6.4 and 6.11, item 3).
    let definition: CreationPreview['definition'] = null;
    try {
      const d = this.deps.runtime.previewNewDefinition(f.slug, f.template, f.addons);
      if (d) {
        definition = {
          folder: this.relToRepo(d.folder),
          files: d.files.map((x) => ({ path: this.relToRepo(x.path), content: x.content })),
        };
      }
    } catch (err) {
      problems.push((err as Error).message);
    }

    // The remote (spec section 6.11, item 5).
    const remote = this.planRemote(f, problems);

    // The files (spec section 6.11, item 3).
    const files = this.renderFiles(f, folder, selection, permissions, remote.url);

    const identity = identityOf(f.account);
    const commitMessage = `Create ${f.name} with Agent Command Center`;
    const gitCommands: PlannedCommand[] = [
      { where: 'local-git', argv: ['git', 'init', '-b', FIRST_BRANCH], description: `ACC creates a git repo in ${folder} on the branch "${FIRST_BRANCH}".` },
      { where: 'local-git', argv: ['git', 'config', 'user.name', identity.name], description: `ACC sets the repo's commit name to "${identity.name}".` },
      { where: 'local-git', argv: ['git', 'config', 'user.email', identity.email], description: `ACC sets the repo's commit email to "${identity.email}" from the account "${identity.account}".` },
      { where: 'local-git', argv: ['git', 'add', '-A'], description: 'ACC stages every new file.' },
      { where: 'local-git', argv: ['git', 'commit', '-m', commitMessage], description: `ACC makes the first commit, "${commitMessage}".` },
    ];
    const push: PlannedCommand = {
      where: 'push',
      argv: ['git', 'push', '-u', 'origin', FIRST_BRANCH],
      description: `ACC pushes the first commit to ${remote.url} once. ACC never pushes on a schedule.`,
    };

    actions.push(`ACC creates the folder ${folder} and writes ${files.length} files in it.`);
    actions.push(...gitCommands.map((c) => c.description));
    actions.push(...remote.commands.map((c) => c.description));
    actions.push(push.description);
    actions.push('ACC adds the new project to its list, so it appears on the home page.');
    actions.push(
      definition
        ? `ACC writes the container definition in ${definition.folder}. The project runs in its own ACC container.`
        : 'The project runs in an ACC container from the acc-runner image unchanged, so ACC writes no container definition.',
    );
    actions.push('ACC writes no .devcontainer folder (spec section 6.11, item 3).');

    const material = { slug: f.slug, files, gitCommands, remote, push, definition, plugins: selection.plugins, permissions, vcAccountId: f.account?.id ?? null, asanaAccountId: f.asana?.id ?? null, kind: f.kind };
    const planKey = createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
    return {
      slug: f.slug,
      folder,
      files,
      gitCommands,
      remote,
      push,
      definition,
      enabledPlugins: selection.plugins,
      mcpServers: Object.keys(selection.mcpServers),
      permissions,
      actions,
      warnings,
      problems,
      suggestedVcAccountId: this.deps.accounts.vcAccounts().length === 1 ? this.deps.accounts.vcAccounts()[0]!.id : null,
      remoteKind: { kind: f.account?.kind ?? null, supported: true },
      planKey,
    };
  }

  private relToRepo(abs: string): string {
    return path.relative(this.deps.config.accRepoDir, abs).split(path.sep).join('/');
  }

  private planRemote(f: NormalForm, problems: string[]): CreationRemotePlan {
    const { account } = f;
    if (!account) return { kind: 'nas', url: '', githubRepo: null, githubLogin: null, nasPath: null, commands: [] };
    if (account.kind === 'bitbucket') {
      const { workspace, projectKey } = account.settings;
      if (!this.deps.bitbucket.tokens.has(account.id)) problems.push(`ACC has no token for the Bitbucket account "${displayNameOf(account)}". Paste one on the Settings page, under Accounts, first.`);
      const repo = `${workspace}/${f.slug}`;
      const url = `https://bitbucket.org/${repo}.git`;
      const body = createRepoBody({ projectKey, description: f.description });
      const where = projectKey ? ` in the project ${projectKey}` : '';
      return {
        kind: 'bitbucket',
        url,
        githubRepo: null,
        githubLogin: null,
        bitbucketRepo: repo,
        nasPath: null,
        commands: [
          {
            where: 'bitbucket',
            argv: ['POST', `${BITBUCKET_API_URL}/repositories/${repo}`, JSON.stringify(body)],
            description: `ACC creates the private Bitbucket repo ${repo}${where} through the Bitbucket Cloud REST API with the token of the account "${displayNameOf(account)}". This step needs its own confirmation.`,
          },
          { where: 'local-git', argv: ['git', 'remote', 'add', 'origin', url], description: `ACC adds ${url} as origin.` },
        ],
      };
    }
    if (account.kind === 'github') {
      const login = account.identifier;
      const repo = `${login}/${f.slug}`;
      const argv = ['gh', 'repo', 'create', repo, '--private'];
      const desc = f.description.replace(/\s+/g, ' ').slice(0, 300);
      if (desc) argv.push('--description', desc);
      return {
        kind: 'github',
        url: `https://github.com/${repo}.git`,
        githubRepo: repo,
        githubLogin: login,
        nasPath: null,
        commands: [
          { where: 'github', argv, description: `ACC creates the private GitHub repo ${repo} under the account ${login}. This step needs its own confirmation.` },
          { where: 'local-git', argv: ['git', 'remote', 'add', 'origin', `https://github.com/${repo}.git`], description: `ACC adds https://github.com/${repo}.git as origin.` },
        ],
      };
    }
    const nas = account.settings;
    const connection = this.deps.nas.for(account);
    if (!connection.keyStatus().exists) problems.push('The NAS account has no key yet. Make one on the Settings page, under Accounts, and add it to the NAS first.');
    if (!connection.pinnedHostKey()) problems.push('ACC has not trusted the host key of this NAS yet. Check it and trust it on the Settings page, under Accounts, first.');
    const nasPath = `${nas.basePath}/${f.slug}.git`;
    const portPart = nas.port === 22 ? '' : `:${nas.port}`;
    const url = `ssh://${nas.user}@${nas.host}${portPart}${nasPath}`;
    const q = shellQuote(nasPath);
    const command =
      `if test -e ${q}; then echo "ACC: ${nasPath.replace(/["\\$`]/g, '')} already exists." >&2; exit 3; fi && ` +
      `mkdir -p ${shellQuote(nas.basePath)} && git init --bare -q ${q} && git --git-dir=${q} symbolic-ref HEAD refs/heads/${FIRST_BRANCH}`;
    return {
      kind: 'nas',
      url,
      githubRepo: null,
      githubLogin: null,
      nasPath,
      commands: [
        { where: 'nas-ssh', argv: [command], description: `ACC signs in to ${nas.user}@${nas.host} over SSH and creates the bare repo ${nasPath}. It stops if that folder exists.` },
        { where: 'local-git', argv: ['git', 'remote', 'add', 'origin', url], description: `ACC adds ${url} as origin.` },
      ],
    };
  }

  private renderFiles(
    f: NormalForm,
    folder: string,
    selection: ReturnType<typeof resolveSelection>,
    permissions: { allow: string[]; deny: string[] },
    remoteUrl: string,
  ): PlannedFile[] {
    const identity = identityOf(f.account);
    const date = this.now().toISOString().slice(0, 10);
    const claudeMd = [
      `# ${f.name}`,
      '',
      f.description,
      '',
      ...(f.instructions ? ['## Instructions', '', f.instructions, ''] : []),
      '## About this project',
      '',
      `1. Agent Command Center created this ${f.kind} project on ${date}.`,
      `2. It uses Dave's ${f.account ? KIND_NAMES[f.account.kind] : 'missing'} account "${identity.account}". Commits use ${identity.name} <${identity.email}>.`,
      `3. Its git remote is ${remoteUrl}.`,
      '4. It runs in an ACC container. Its definition lives in ACC\'s own repo, not here.',
      '',
    ].join('\n');

    // Spec section 6.14: the provider environment and model. Settings already
    // resolves the default Vertex project ID and region (a saved value, the
    // private defaults file, ACC's own environment, then the placeholder), so
    // this reads only the settings value instead of ACC's environment directly.
    const defaultProvider = this.deps.settings.get('sessions.defaultProvider');
    const settings: Record<string, unknown> = {
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      model: this.deps.settings.get('models.opus'),
      env: {
        CLAUDE_CODE_USE_VERTEX: '1',
        ANTHROPIC_VERTEX_PROJECT_ID: defaultProvider.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'your-gcp-project',
        CLOUD_ML_REGION: defaultProvider.env.CLOUD_ML_REGION ?? 'global',
      },
      permissions: { allow: permissions.allow, deny: permissions.deny },
    };
    if (Object.keys(selection.marketplaces).length > 0) settings.extraKnownMarketplaces = selection.marketplaces;
    if (selection.plugins.length > 0) settings.enabledPlugins = Object.fromEntries(selection.plugins.map((p) => [p, true]));

    const files: PlannedFile[] = [
      { path: `${folder}/CLAUDE.md`, content: claudeMd },
      { path: `${folder}/.claude/settings.json`, content: json(settings) },
      {
        path: `${folder}/.gitignore`,
        content: '# Local Claude Code settings and task worktrees never belong in git.\n.claude/settings.local.json\n.claude/worktrees/\n',
      },
    ];
    if (Object.keys(selection.mcpServers).length > 0) {
      files.push({ path: `${folder}/.mcp.json`, content: json({ mcpServers: selection.mcpServers }) });
    }
    // Agents that Dave adopted into ACC's catalog after a trial (spec section 6.20, item 19).
    for (const a of selection.accAgents) files.push({ path: `${folder}/.claude/agents/${a.name}.md`, content: a.content });
    return files;
  }

  /** Creates the project. The input must carry the plan key of the preview that Dave saw. */
  create(input: CreateInput): Promise<{ preview: CreationPreview; result: CreationResult }> {
    const run = this.lock.catch(() => undefined).then(() => this.createLocked(input));
    this.lock = run;
    return run;
  }

  private async createLocked(input: CreateInput): Promise<{ preview: CreationPreview; result: CreationResult }> {
    const preview = this.preview(input);
    if (preview.problems.length > 0) throw new ConflictError(preview.problems.join(' '), { preview });
    if (input.planKey !== preview.planKey) {
      throw new ConflictError('The plan changed since the preview. Check the new preview and confirm again.', { preview });
    }
    if (preview.remote.kind === 'bitbucket' && input.confirmBitbucketRepo !== preview.remote.bitbucketRepo) {
      throw new InvalidInputError(
        `Creating the Bitbucket repo ${preview.remote.bitbucketRepo} needs its own confirmation. Send "confirmBitbucketRepo": "${preview.remote.bitbucketRepo}".`,
      );
    }
    if (preview.remote.kind === 'github' && input.confirmGitHubRepo !== preview.remote.githubRepo) {
      throw new InvalidInputError(
        `Creating the GitHub repo ${preview.remote.githubRepo} needs its own confirmation. Send "confirmGitHubRepo": "${preview.remote.githubRepo}".`,
      );
    }

    const f = this.normalize(input, []);
    const steps: CreationStep[] = [];
    const repoDir = this.deps.config.accRepoDir;
    const projectDir = path.join(this.projectsDir, preview.slug);
    const finish = (status: CreationResult['status'], projectId: number | null): CreationResult => {
      const ok = status !== 'failed';
      const now = this.now().toISOString();
      this.deps.db.prepare('DELETE FROM project_creations WHERE slug = ? AND project_id IS NULL').run(preview.slug);
      const info = this.deps.db
        .prepare(`INSERT INTO project_creations (project_id, slug, name, form_json, remote_kind, remote_url, status, steps_json, error, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          projectId,
          preview.slug,
          f.name,
          JSON.stringify({ ...f, account: undefined, asana: undefined, vcAccountId: f.account?.id ?? null, asanaAccountId: f.asana?.id ?? null }),
          preview.remote.kind,
          ok ? preview.remote.url : null,
          status,
          JSON.stringify(steps),
          steps.find((s) => !s.ok)?.message ?? null,
          now,
          now,
        );
      const result: CreationResult = {
        creationId: Number(info.lastInsertRowid),
        status,
        projectId,
        folder: preview.folder,
        remoteUrl: ok ? preview.remote.url : null,
        steps,
      };
      this.deps.bus.publish('project.created', { creationId: result.creationId, projectId, status });
      return result;
    };

    // 1. Files, only inside projects/<slug>/.
    try {
      mkdirSync(this.projectsDir, { recursive: true });
      mkdirSync(projectDir); // Fails when the folder appeared since the preview.
      for (const file of preview.files) {
        const abs = path.resolve(repoDir, file.path);
        if (!abs.startsWith(projectDir + path.sep)) throw new Error(`ACC refused to write ${file.path}, which is outside the project folder.`);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, file.content, { flag: 'wx' });
      }
      steps.push({ step: 'files', ok: true, message: `ACC wrote ${preview.files.length} files in ${preview.folder}.` });
    } catch (err) {
      const created = existsSync(projectDir);
      if (created && (err as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(projectDir, { recursive: true, force: true });
      steps.push({ step: 'files', ok: false, message: `ACC could not write the files. ${(err as Error).message}` });
      return { preview, result: finish('failed', null) };
    }

    // 2. git init, identity, and the first commit (spec section 6.11, item 4).
    try {
      for (const c of preview.gitCommands) await this.git(projectDir, c.argv);
      steps.push({ step: 'git', ok: true, message: 'ACC created the repo and made the first commit.' });
    } catch (err) {
      steps.push({ step: 'git', ok: false, message: `Git failed. ${(err as Error).message}` });
      return { preview, result: finish('failed', null) };
    }

    // 3. The remote (spec section 6.11, item 5).
    let remoteOk = false;
    try {
      const [create, addOrigin] = preview.remote.commands;
      if (preview.remote.kind === 'nas') {
        const nas = this.deps.nas.for(ofKind(f.account, 'nas'));
        await nas.requireTrustedHostKey();
        const res = await this.deps.ssh.run(nas.target(), create!.argv[0]!, { timeoutMs: 60_000 });
        if (res.code !== 0) throw new Error(firstLine(res.stderr) || `SSH exited with code ${res.code}.`);
      } else if (preview.remote.kind === 'bitbucket') {
        const [workspace, slug] = preview.remote.bitbucketRepo!.split('/');
        const account = ofKind(f.account, 'bitbucket');
        await this.deps.bitbucket.createRepo(account, { workspace: workspace!, slug: slug!, projectKey: account.settings.projectKey, description: f.description });
      } else {
        const res = await this.deps.github.run(preview.remote.githubLogin!, create!.argv);
        if (res.code !== 0) throw new Error(firstLine(res.stderr) || `gh exited with code ${res.code}.`);
      }
      await this.git(projectDir, addOrigin!.argv);
      remoteOk = true;
      steps.push({ step: 'remote', ok: true, message: `ACC created the remote ${preview.remote.url} and added it as origin.` });
    } catch (err) {
      steps.push({ step: 'remote', ok: false, message: `ACC could not create the remote. ${(err as Error).message}` });
    }

    // 4. The first push (spec section 6.11, item 6).
    let pushOk = false;
    if (remoteOk) {
      try {
        const res = await this.deps.push.push({
          projectDir,
          remoteKind: preview.remote.kind,
          branch: FIRST_BRANCH,
          githubLogin: preview.remote.githubLogin,
          bitbucketAccountId: preview.remote.kind === 'bitbucket' ? f.account!.id : null,
          sshKeyPath: preview.remote.kind === 'nas' ? this.deps.nas.for(ofKind(f.account, 'nas')).keyPath() : null,
        });
        if (res.code !== 0) throw new Error(firstLine(res.stderr) || `git push exited with code ${res.code}.`);
        pushOk = true;
        steps.push({ step: 'push', ok: true, message: `ACC pushed the first commit to ${preview.remote.url}.` });
      } catch (err) {
        steps.push({ step: 'push', ok: false, message: `The first push failed. ${(err as Error).message}` });
      }
    } else {
      steps.push({ step: 'push', ok: false, message: 'ACC skipped the push, because the remote is missing.' });
    }

    // 5. Add the project, so it gets a row and appears on the home page.
    //    ACC reads only this one folder. It never scans the workspace (milestone M19).
    let projectId: number | null = null;
    try {
      const translator = this.deps.translator ?? new PathTranslator(this.deps.config.workspaceDir, this.deps.config.hostWorkspaceDir ?? null);
      const facts = inspectProjectFolder(projectDir.split(path.sep).join('/'), {
        translator,
        records: new RecordFolderIndex(this.deps.config.hostClaudeProjectsDir ?? path.join(this.deps.config.workspaceDir, '.no-records')),
        accRepoDir: this.deps.config.accRepoDir,
      });
      projectId = this.deps.store.addProject(facts, { vcAccountId: f.account?.id ?? null, asanaAccountId: f.asana?.id ?? null }).id;
      this.deps.store.patch(projectId, { description: f.description, descriptionLocked: true });
      this.deps.bus.publish('project.updated', { projectId });
      steps.push({ step: 'index', ok: true, message: 'ACC added the project to its list.' });
    } catch (err) {
      steps.push({ step: 'index', ok: false, message: `ACC could not add the project to its list. ${(err as Error).message}` });
    }

    // 6. The container definition, through the runtime manager (spec 6.4).
    if (preview.definition) {
      if (projectId === null) {
        steps.push({ step: 'definition', ok: false, message: 'ACC skipped the container definition, because the project has no row yet.' });
      } else {
        try {
          const project = this.deps.store.get(projectId)!;
          if (project.slug !== preview.slug) throw new Error(`The project's slug is "${project.slug}", not "${preview.slug}".`);
          this.deps.runtime.setDefinition(projectId, f.template, f.addons, true);
          steps.push({ step: 'definition', ok: true, message: `ACC wrote the container definition in ${preview.definition.folder}.` });
        } catch (err) {
          steps.push({ step: 'definition', ok: false, message: `ACC could not write the container definition. ${(err as Error).message}` });
        }
      }
    }

    const allOk = steps.every((s) => s.ok) && pushOk;
    return { preview, result: finish(allOk ? 'created' : 'partial', projectId) };
  }

  private async git(cwd: string, argv: string[]): Promise<void> {
    if (argv[0] !== 'git') throw new Error('Only git commands run locally.');
    await this.deps.git.run(argv.slice(1), { cwd, config: ['commit.gpgsign=false', 'init.defaultBranch=main'] });
  }

  /** The creation records, newest first. */
  list(): { id: number; projectId: number | null; slug: string; name: string; remoteKind: string; remoteUrl: string | null; status: string; steps: CreationStep[]; createdAt: string }[] {
    const rows = this.deps.db.prepare('SELECT * FROM project_creations ORDER BY id DESC').all() as {
      id: number; project_id: number | null; slug: string; name: string; remote_kind: string; remote_url: string | null; status: string; steps_json: string; created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      slug: r.slug,
      name: r.name,
      remoteKind: r.remote_kind,
      remoteUrl: r.remote_url,
      status: r.status,
      steps: JSON.parse(r.steps_json) as CreationStep[],
      createdAt: r.created_at,
    }));
  }
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0]?.slice(0, 300) ?? '';
}
