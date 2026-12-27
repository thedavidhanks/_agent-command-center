// Adding a project by its folder or by its git origin, and removing one
// (milestone M19).
//
// Dave decided on 2026-12-23 that ACC never scans ~/workspace for projects.
// He adds each project himself, in one of two ways:
//   1. By folder. The folder must sit inside the workspace mount. ACC reads
//      it and adds a row to its database. It writes nothing in the folder.
//   2. By git origin. ACC clones the repo into the project's own Docker
//      volume, never into ~/workspace, so the project also works on a
//      computer without that mount. The project's ACC container mounts only
//      that volume.
// Each way has a preview with a plan key. The confirm call plans again and
// answers 409 with the new preview when anything changed (CLAUDE.md rule 2).
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type {
  AccountRepoList,
  AddCloneInput,
  AddClonePreview,
  AddCloneResult,
  AddFolderInput,
  AddFolderPreview,
  AddFolderResult,
  AddProjectStatus,
  CloneProvider,
  FolderFactsView,
  ProviderPreview,
  RemoveProjectInput,
  RemoveProjectPreview,
} from '../../shared/add-project.js';
import type { EventBus } from '../../shared/events.js';
import { KIND_NAMES } from '../../shared/account-model.js';
import type { Project } from '../../shared/types.js';
import type { TokenReader } from '../accounts/gh-volumes.js';
import { remoteOwner } from '../accounts/remote.js';
import type { AccountsService } from '../accounts/service.js';
import { displayNameOf, type VcAccount } from '../accounts/store.js';
import type { BitbucketService } from '../bitbucket/service.js';
import { RecordFolderIndex } from '../claude-records.js';
import type { Config } from '../config.js';
import type { NasService } from '../creation/nas.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { Indexer } from '../indexing/indexer.js';
import type { PathTranslator } from '../paths.js';
import { inspectProjectFolder, resolveWorkspacePath, type ProjectFacts } from '../project-folder.js';
import { volumeWorkFolder, type ProjectsStore } from '../projects-store.js';
import type { RuntimeManager } from '../runtime/index.js';
import type { Settings } from '../settings.js';
import { cloneFolderName, parseCloneUrl, type ParsedCloneUrl } from './clone-url.js';
import { buildCloneProviderPreview, buildFolderProviderPreview, EMPTY_PROVIDER_PREVIEW, type DefaultProvider } from './provider-preview.js';
import type { RepoAccess } from './repo-access.js';
import { PROJECT_MOUNT, projectVolumeName, volumeProjectFacts, type CloneSecret, type ProjectVolumes } from './volumes.js';

export interface AddProjectDeps {
  config: Pick<Config, 'workspaceDir' | 'accRepoDir' | 'hostClaudeProjectsDir' | 'instance'>;
  store: ProjectsStore;
  settings: Settings;
  accounts: AccountsService;
  translator: PathTranslator;
  bus: EventBus;
  indexer: Indexer;
  volumes: ProjectVolumes;
  /** False under tests unless a test opts in. A clone then gets a clear problem instead of a refusing runner. */
  dockerEnabled: boolean;
  runtime: RuntimeManager;
  nas: NasService;
  bitbucket: BitbucketService;
  /** Reads one GitHub login's token. Under Vitest the default refuses every call. */
  ghToken: TokenReader;
  /** Lists an account's repos and checks that a clone URL can be read. */
  repoAccess: RepoAccess;
  /** The image of the throwaway containers. */
  image: () => string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

function planKeyOf(material: unknown): string {
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export class AddProjectService {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: AddProjectDeps) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.catch(() => undefined).then(fn);
    this.lock = run;
    return run;
  }

  status(): AddProjectStatus {
    return {
      workspaceMounted: isDirectory(this.d.config.workspaceDir),
      workspaceDir: this.d.translator.containerRoot,
      hostWorkspaceDir: this.d.translator.host?.root ?? null,
      dockerEnabled: this.d.dockerEnabled,
    };
  }

  // ---- Accounts ----------------------------------------------------------------

  /** The account rules of Phase 8 spec section 5.4, item 2, and warnings about an unusual choice. */
  private accountRules(remote: string | null, account: VcAccount | null, problems: string[], warnings: string[]): void {
    const problem = this.d.accounts.mismatch(account, remote);
    if (problem) problems.push(problem);
    if (!account) {
      warnings.push('The project has no version control account, so its agents get no login and no commit identity.');
      return;
    }
    const suggested = this.d.accounts.suggest(remote);
    if (!problem && suggested && suggested.id !== account.id) {
      warnings.push(`The owner ${remoteOwner(remote) ?? 'of the remote'} usually goes with the account "${displayNameOf(suggested)}", and you picked "${displayNameOf(account)}".`);
    }
  }

  private accountSentence(account: VcAccount | null, asana: string | null): string {
    const vc = account
      ? `The project uses the ${KIND_NAMES[account.kind]} account "${displayNameOf(account)}" for its login and commit identity.`
      : 'The project uses no version control account, so its agents get no login.';
    return asana ? `${vc} Its Asana tasks come from the account "${asana}".` : vc;
  }

  // ---- Adding by folder ----------------------------------------------------------

  private defaultProvider(): DefaultProvider {
    const p = this.d.settings.get('sessions.defaultProvider');
    return { projectId: p.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'your-gcp-project', region: p.env.CLOUD_ML_REGION ?? 'global' };
  }

  private planFolder(input: AddFolderInput): { preview: AddFolderPreview; facts: ProjectFacts | null; providerJson: string | null } {
    const problems: string[] = [];
    const warnings: string[] = [];
    const actions: string[] = [];
    const account = this.d.accounts.vcFrom(input.vcAccountId);
    const asana = this.d.accounts.asanaFrom(input.asanaAccountId);
    const ids = { vcAccountId: account?.id ?? null, asanaAccountId: asana?.id ?? null };
    let facts: ProjectFacts | null = null;
    let folder: FolderFactsView | null = null;
    let providerPreview: ProviderPreview = EMPTY_PROVIDER_PREVIEW;
    let providerJson: string | null = null;
    let detection: unknown = null;

    if (!this.status().workspaceMounted) {
      problems.push(
        `ACC's container has no workspace mount at ${this.d.translator.containerRoot}, so it can't add a folder on this computer. Add the project by its git origin instead.`,
      );
    } else {
      const resolved = resolveWorkspacePath(String(input.path ?? ''), { translator: this.d.translator, mustExist: true });
      if (!resolved.ok) problems.push(resolved.problem);
      else {
        facts = inspectProjectFolder(resolved.containerPath, {
          translator: this.d.translator,
          records: new RecordFolderIndex(this.d.config.hostClaudeProjectsDir),
          accRepoDir: this.d.config.accRepoDir,
        });
        const existing = this.d.store.getByRelPath(facts.relPath);
        const listed = existing && this.d.store.list().some((p) => p.id === existing.id);
        if (listed) problems.push(`ACC already has the project ${existing!.name} for the folder ${facts.relPath}.`);
        const parent = this.d.store
          .list()
          .filter((p) => p.storage === 'workspace' && facts!.relPath.startsWith(`${p.relPath}/`))
          .sort((a, b) => b.relPath.length - a.relPath.length)[0];
        const runtime = facts.kind !== 'created' && facts.hasDevcontainer ? 'devcontainer' : 'acc';
        folder = {
          relPath: facts.relPath,
          containerPath: facts.containerPath,
          hostPath: facts.hostPath,
          name: facts.name,
          slug: this.d.store.proposeSlug(facts),
          kind: facts.kind,
          hasGit: facts.hasGit,
          gitRemote: facts.gitRemote,
          hasDevcontainer: facts.hasDevcontainer,
          hasClaudeFiles: facts.hasClaudeFiles,
          conversationFolders: facts.recordFolders.length,
          runtime,
          parentRelPath: parent?.relPath ?? null,
        };
        this.accountRules(facts.gitRemote, account, problems, warnings);

        const pr = buildFolderProviderPreview(input.modelProvider, facts.containerPath, this.d.translator.containerRoot, facts.hasDevcontainer, this.defaultProvider());
        providerPreview = pr.preview;
        providerJson = pr.json;
        detection = pr.detection;
        problems.push(...pr.problems);
        warnings.push(...pr.warnings);
        if (existing && !listed) {
          const prevJson = this.d.store.providerJsonOf(facts.relPath);
          if (prevJson !== pr.json) {
            warnings.push("ACC already had a provider saved for this folder. Confirming this preview replaces it with the choice below.");
          }
        }

        actions.push(`ACC adds the folder ${facts.relPath} to its database as the ${facts.kind} project "${facts.name}" with the slug ${folder.slug}.`);
        actions.push('ACC writes nothing in the folder. It only creates its own database record.');
        actions.push(
          runtime === 'devcontainer'
            ? "The project's agents run in the folder's own dev container."
            : `The project's agents run in the ACC container ${this.d.config.instance === 'daily' ? 'acc-' : 'acc-dev-'}${folder.slug}, which mounts only this folder.`,
        );
        actions.push(this.accountSentence(account, asana && displayNameOf(asana)));
        actions.push("ACC's indexer reads the folder's CLAUDE.md, README, and package manifest and asks Claude for a description.");
        if (existing && !listed) actions.push('ACC had this folder before. It brings back the project with its tasks and history.');
        if (parent) warnings.push(`The folder sits inside the project ${parent.relPath}. ACC hides it from that project's ACC container.`);
        if (facts.kind === 'topic') warnings.push('The folder has no CLAUDE.md, no .claude folder, and no git repo, so ACC adds it as a topic project.');
      }
    }
    // The plan key folds in `providerJson` and `detection`, which already carry every
    // difference a provider choice can make. It leaves out the raw `input.modelProvider`
    // field, because the client sometimes omits that field and sometimes echoes back the
    // same effective choice explicitly; folding in the raw field made two preview calls
    // that resolve to the same provider look like a changed plan.
    const material = { relPath: facts?.relPath ?? null, ...ids, folder, problems, providerJson, detection };
    return {
      preview: {
        folder,
        ...ids,
        suggestedVcAccountId: this.d.accounts.suggest(facts?.gitRemote ?? null)?.id ?? null,
        remoteKind: this.d.accounts.remoteKind(facts?.gitRemote ?? null),
        actions,
        warnings,
        problems,
        modelProvider: providerPreview,
        planKey: planKeyOf(material),
      },
      facts,
      providerJson,
    };
  }

  previewFolder(input: AddFolderInput): AddFolderPreview {
    return this.planFolder(input).preview;
  }

  addFolder(input: AddFolderInput & { planKey: string }): Promise<AddFolderResult> {
    return this.serial(async () => {
      const { preview, facts, providerJson } = this.planFolder(input);
      if (preview.problems.length > 0 || !facts) throw new ConflictError(preview.problems.join(' ') || 'ACC could not read the folder.', { preview });
      if (input.planKey !== preview.planKey) {
        throw new ConflictError('The folder changed since the preview. Check the new preview and confirm again.', { preview });
      }
      const project = this.d.store.addProject(facts, preview, { providerJson });
      this.d.bus.publish('project.updated', { projectId: project.id });
      this.describeSoon(project.id);
      return {
        project,
        messages: [`ACC added ${facts.relPath} as the project "${project.name}".`, 'ACC wrote nothing in the folder.'],
      };
    });
  }

  private describeSoon(projectId: number): void {
    this.d.indexer.run('project added', { projectIds: [projectId] }).catch((err: unknown) => {
      this.d.log?.('add: describe failed', { projectId, error: (err as Error).message });
    });
  }

  // ---- Adding by git origin --------------------------------------------------------

  private credentials(p: ParsedCloneUrl, account: VcAccount | null, problems: string[]): { sentence: string; secret: () => Promise<CloneSecret> } {
    const none = { sentence: 'ACC sends no credentials, so the clone works only for a public repo.', secret: async (): Promise<CloneSecret> => ({ kind: 'none' }) };
    if (p.provider === 'github') {
      if (account?.kind !== 'github') return none;
      const login = account.identifier;
      return {
        sentence: `ACC reads the GitHub token of ${login} for this clone only and passes it to the clone container on stdin. The token never appears on a command line, in the volume, or in a log.`,
        secret: async () => ({ kind: 'token', username: 'x-access-token', token: await this.d.ghToken(login) }),
      };
    }
    if (p.provider === 'bitbucket') {
      if (account?.kind !== 'bitbucket') return none;
      const { id } = account;
      if (!this.d.bitbucket.gitCredentials(id)) problems.push(`ACC has no token for the Bitbucket account "${displayNameOf(account)}". Paste one on the Settings page, under Accounts, first.`);
      return {
        sentence: "ACC passes the API token of the project's own Bitbucket account to the clone container on stdin. The token never appears on a command line, in the volume, or in a log.",
        secret: async () => {
          const creds = this.d.bitbucket.gitCredentials(id);
          if (!creds) throw new ConflictError('ACC has no token for this Bitbucket account.');
          return { kind: 'token', username: creds.username, token: creds.token };
        },
      };
    }
    if (p.provider === 'nas') {
      if (p.scheme !== 'ssh') {
        problems.push('ACC reaches the NAS over SSH. Use the ssh:// URL of the bare repo.');
        return none;
      }
      if (!account) problems.push(`Cloning from ${p.host} needs the key of its NAS account. Pick that account.`);
      if (account?.kind !== 'nas' || this.d.accounts.mismatch(account, p.url)) return none;
      const nas = this.d.nas.for(account);
      if (!nas.keyStatus().exists) problems.push('The NAS account has no key yet. Make one on the Settings page, under Accounts, and add it to the NAS first.');
      if (!nas.pinnedHostKey()) problems.push('ACC has not trusted the host key of this NAS yet. Check it and trust it on the Settings page, under Accounts, first.');
      return {
        sentence:
          "ACC passes the SSH key of the project's NAS account, and the host key Dave trusted for it, to the clone container on stdin. Both live only in that container's temp files, which disappear with the container. The clone refuses a NAS host key that does not match the trusted one.",
        secret: async () => {
          const check = await nas.checkHostKey();
          if (!check.ok) throw new ConflictError(check.message);
          return { kind: 'ssh-key', privateKey: readFileSync(nas.keyPath(), 'utf8'), knownHostsLine: check.pinned!.line };
        },
      };
    }
    if (p.scheme === 'ssh') {
      problems.push(`ACC has SSH keys only for NAS accounts, and none of them is for ${p.host}. Add a NAS account for that host, or use an https URL for ${p.host}.`);
    }
    return none;
  }

  /** The repos that Dave can pick for this account (Phase 8 spec section 2, item 17). */
  async repos(accountId: string): Promise<AccountRepoList> {
    const account = this.d.accounts.vcFrom(accountId);
    if (!account) throw new InvalidInputError('Pick a version control account first.');
    return this.d.repoAccess.list(account);
  }

  private async planClone(
    input: AddCloneInput,
  ): Promise<{ preview: AddClonePreview; parsed: ParsedCloneUrl | null; secret: (() => Promise<CloneSecret>) | null; providerJson: string | null }> {
    const problems: string[] = [];
    const warnings: string[] = [];
    const actions: string[] = [];
    const account = this.d.accounts.vcFrom(input.vcAccountId);
    const asana = this.d.accounts.asanaFrom(input.asanaAccountId);
    const ids = { vcAccountId: account?.id ?? null, asanaAccountId: asana?.id ?? null };
    const image = this.d.image();
    const parsedResult = parseCloneUrl(String(input.url ?? ''), { nasHosts: this.d.accounts.nasHosts() });
    const parsed = parsedResult.ok ? parsedResult.parsed : null;
    if (!parsedResult.ok) problems.push(parsedResult.problem);

    let slug: string | null = null;
    const typed = typeof input.slug === 'string' ? input.slug.trim() : '';
    if (typed) {
      if (!SLUG.test(typed)) problems.push('The name may hold only lowercase letters, digits, and "-", and it must start with a letter or digit.');
      else if (!this.d.store.slugFree(typed)) problems.push(`ACC already has a project with the slug "${typed}". Pick another name.`);
      else slug = typed;
    } else if (parsed) {
      slug = this.d.store.uniqueSlug(cloneFolderName(parsed.repoName));
    }

    let place: AddClonePreview['place'] = null;
    if (slug) {
      const volume = projectVolumeName(this.d.config.instance, slug);
      place = { volume, workFolder: volumeWorkFolder(slug), container: this.d.config.instance === 'daily' ? `acc-${slug}` : `acc-dev-${slug}` };
      if (this.d.dockerEnabled) {
        try {
          if (await this.d.volumes.exists(volume)) problems.push(`Docker already has a volume named ${volume}. ACC leaves it alone, so pick another name.`);
        } catch (err) {
          problems.push(`ACC could not ask Docker about the volume ${volume}. ${(err as Error).message}`);
        }
      }
    }
    if (!this.d.dockerEnabled) problems.push("ACC can't reach Docker, so it can't create the project's volume. Adding by git origin needs Docker.");

    let credentials = '';
    let secret: (() => Promise<CloneSecret>) | null = null;
    let contacts = '';
    if (parsed) {
      const c = this.credentials(parsed, account, problems);
      credentials = c.sentence;
      secret = c.secret;
      contacts = `The clone contacts ${parsed.host} over ${parsed.scheme === 'https' ? 'https' : 'SSH'}. Nothing else leaves ACC.`;
      this.accountRules(parsed.url, account, problems, warnings);
      // The check needs a plan that could work, so any earlier problem comes first (Phase 8 spec section 2, item 18).
      if (problems.length === 0) {
        const access = await this.d.repoAccess.check(parsed, account, secret);
        if (access.problem) problems.push(access.problem);
        if (access.warning) warnings.push(access.warning);
      }
      if (parsed.provider === 'other' && parsed.scheme === 'https') warnings.push(`ACC sends no credentials to ${parsed.host}, so the clone works only for a public repo.`);
    }
    const command = parsed ? ['git', '-c', 'core.hooksPath=/dev/null', 'clone', '--no-recurse-submodules', '--', parsed.url, PROJECT_MOUNT] : [];

    if (parsed && place) {
      if (parsed.convertedFromSsh) {
        actions.push(`ACC uses ${parsed.url} instead of the SSH address that you gave, because it signs in to ${parsed.host} with a token and not with an SSH key. The clone keeps the https URL as its origin.`);
      }
      actions.push(`ACC creates the Docker volume ${place.volume} with the labels acc.kind=project-volume, acc.instance=${this.d.config.instance}, and acc.project-id.`);
      actions.push(`ACC starts a throwaway container from ${image} that mounts only that volume at ${PROJECT_MOUNT}. The container runs the clone command below.`);
      actions.push(contacts);
      actions.push('A second throwaway container without a network reads the repo, so ACC learns whether it has CLAUDE.md, a git remote, and a dev container.');
      actions.push(`ACC adds the project "${parsed.repoName}" to its database with the slug ${place.container.replace(/^acc-(dev-)?/, '')}.`);
      actions.push(`The project's agents run in the ACC container ${place.container}. It mounts only the volume ${place.volume} at ${place.workFolder}, and never ~/workspace or another project's volume.`);
      actions.push('ACC writes nothing in ~/workspace.');
      actions.push(this.accountSentence(account, asana && displayNameOf(asana)));
      warnings.push(
        'A repo with its own .devcontainer folder still runs in an ACC container here, because the devcontainer CLI needs a folder on the host. ACC records the dev container as present but not used.',
      );
    }

    const providerResult = buildCloneProviderPreview(input.modelProvider, this.defaultProvider());
    problems.push(...providerResult.problems);
    warnings.push(...providerResult.warnings);

    // See the folder plan's own comment above: the plan key uses the resolved
    // `providerJson`, not the raw `input.modelProvider` field, for the same reason.
    const material = { url: parsed?.url ?? null, ...ids, place, command, credentials, problems, providerJson: providerResult.json };
    return {
      preview: {
        url: parsed?.url ?? null,
        convertedFromSsh: parsed?.convertedFromSsh ?? false,
        provider: parsed?.provider ?? null,
        host: parsed?.host ?? null,
        ...ids,
        suggestedVcAccountId: this.d.accounts.suggest(parsed?.url ?? null)?.id ?? null,
        remoteKind: this.d.accounts.remoteKind(parsed?.url ?? null),
        slug,
        place,
        command,
        image,
        credentials,
        contacts,
        actions,
        warnings,
        problems,
        modelProvider: providerResult.preview,
        planKey: planKeyOf(material),
      },
      parsed,
      secret,
      providerJson: providerResult.json,
    };
  }

  async previewClone(input: AddCloneInput): Promise<AddClonePreview> {
    return (await this.planClone(input)).preview;
  }

  clone(input: AddCloneInput & { planKey: string }): Promise<AddCloneResult> {
    return this.serial(async () => {
      const { preview, parsed, secret, providerJson } = await this.planClone(input);
      if (preview.problems.length > 0 || !parsed || !preview.place || !preview.slug || !secret) {
        throw new ConflictError(preview.problems.join(' ') || 'ACC could not plan the clone.', { preview });
      }
      if (input.planKey !== preview.planKey) throw new ConflictError('The plan changed since the preview. Check the new preview and confirm again.', { preview });

      const { volume } = preview.place;
      const messages: string[] = [];
      const project = this.d.store.addVolumeProject(
        { slug: preview.slug, name: parsed.repoName, volumeName: volume, facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: parsed.url } },
        preview,
        { providerJson },
      );
      let created = false;
      try {
        await this.d.volumes.create(volume, project.id);
        created = true;
        messages.push(`ACC created the volume ${volume}.`);
        await this.d.volumes.clone(volume, project.id, parsed.url, await secret());
        messages.push(`ACC cloned ${parsed.url} into the volume.`);
      } catch (err) {
        messages.push(`The clone failed. ${(err as Error).message}`);
        if (created) {
          try {
            await this.d.volumes.remove(volume, project.id);
            messages.push(`ACC removed the volume ${volume} again, because it made it for this clone.`);
          } catch (e) {
            messages.push(`ACC could not remove the volume ${volume}. ${(e as Error).message}`);
          }
        }
        this.d.store.discardNew(project.id);
        return { project: null, ok: false, messages };
      }

      try {
        const facts = await this.d.volumes.read(volume, project.id);
        if (facts) this.d.store.refreshFacts(project.id, volumeProjectFacts(project, facts));
        if (facts?.hasDevcontainer) messages.push('The repo has its own dev container. ACC records it as present but not used, because a volume project runs in an ACC container.');
      } catch (err) {
        messages.push(`ACC could not read the cloned files yet. ${(err as Error).message}`);
      }
      messages.push(`ACC added the project "${project.name}". It is stored in ACC volume ${volume}.`);
      this.d.bus.publish('project.updated', { projectId: project.id });
      this.describeSoon(project.id);
      return { project: this.d.store.get(project.id), ok: true, messages };
    });
  }

  // ---- Removing a project ------------------------------------------------------------

  private planRemove(projectId: number, input: RemoveProjectInput): { preview: RemoveProjectPreview; project: Project } {
    const project = this.d.store.get(projectId);
    if (!project || !this.d.store.list({ includeMissing: true }).some((p) => p.id === projectId)) throw new NotFoundError('Project not found.');
    const problems: string[] = [];
    const warnings: string[] = [];
    const actions: string[] = [];
    const isVolume = project.storage === 'volume' && project.volumeName !== null;
    const deleteVolume = isVolume && input.deleteVolume === true;
    if (this.d.runtime.activeCount(projectId) > 0) problems.push('A conversation is still active in this project. Stop it before you remove the project.');
    actions.push(`ACC removes "${project.name}" from its project list.`);
    actions.push('Its tasks and conversation history stay in ACC\'s database. Adding the project again brings them back.');
    if (!isVolume) {
      actions.push(`ACC deletes no file, so the folder ${project.relPath} stays in the workspace.`);
    } else if (!deleteVolume) {
      actions.push(`ACC keeps the volume ${project.volumeName}, so the files stay in Docker.`);
    } else {
      actions.push(`ACC removes the project's ACC container ${this.d.runtime.accContainerName(projectId)} when it exists.`);
      actions.push(`ACC deletes the Docker volume ${project.volumeName}. Every file in it is lost unless it was pushed to a remote.`);
      warnings.push(
        `ACC can't see from outside whether every commit in ${project.volumeName} was pushed. Push the branches you want to keep before you confirm.`,
      );
    }
    const material = { projectId, isVolume, deleteVolume, volume: project.volumeName, problems };
    return {
      preview: { projectId, storage: project.storage, volume: project.volumeName, deleteVolume, actions, warnings, problems, planKey: planKeyOf(material) },
      project,
    };
  }

  previewRemove(projectId: number, input: RemoveProjectInput): RemoveProjectPreview {
    return this.planRemove(projectId, input).preview;
  }

  remove(projectId: number, input: RemoveProjectInput & { planKey: string; confirmVolume?: string | null }): Promise<{ preview: RemoveProjectPreview; messages: string[] }> {
    return this.serial(async () => {
      const { preview, project } = this.planRemove(projectId, input);
      if (preview.problems.length > 0) throw new ConflictError(preview.problems.join(' '), { preview });
      if (input.planKey !== preview.planKey) throw new ConflictError('The project changed since the preview. Check the new preview and confirm again.', { preview });
      if (preview.deleteVolume && input.confirmVolume !== preview.volume) {
        throw new InvalidInputError(`Deleting the volume needs its own confirmation. Send "confirmVolume": "${preview.volume}".`);
      }
      const messages: string[] = [];
      if (preview.deleteVolume && project.volumeName) {
        const c = await this.d.runtime.removeAccContainer(projectId);
        if (c.removed) messages.push(`ACC removed the container ${c.name}.`);
        await this.d.volumes.remove(project.volumeName, projectId);
        messages.push(`ACC deleted the volume ${project.volumeName}.`);
      }
      this.d.store.markRemoved(projectId);
      messages.push(`ACC removed "${project.name}" from its project list.`);
      this.d.bus.publish('project.updated', { projectId });
      return { preview, messages };
    });
  }
}
