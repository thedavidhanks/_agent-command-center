// The accounts of the Settings page and the setup screen (Phase 8 spec
// section 5). Each account is one GitHub login, Bitbucket user, NAS, or Asana
// token, and each project picks at most one version-control account and one
// Asana account.
//
// The accounts table never holds a secret, and no method here returns one.
// `secretConfigured` only says whether ACC holds a token, a key, or a filled
// login volume.
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  KIND_NAMES,
  LABEL_MAX,
  type AccountCheckResult,
  type AccountFillPreview,
  type AccountInput,
  type AccountKind,
  type AccountPatch,
  type AccountPrefill,
  type AccountRemovalPreview,
  type AccountResult,
  type AccountView,
  type OwnerMap,
  type RemoteAccountMatch,
  type RemoteKind,
} from '../../shared/account-model.js';
import type { AsanaWorkspace } from '../../shared/asana.js';
import type { HostKeyCheckResult, NasKeyStatus } from '../../shared/creation.js';
import type { Project } from '../../shared/types.js';
import { cleanGid, validateAsanaToken, type AsanaService } from '../asana/service.js';
import { validateBitbucketToken, validateEmail, validateProjectKey, validateWorkspace, type BitbucketService } from '../bitbucket/service.js';
import type { BitbucketVolumeService } from '../bitbucket/volume.js';
import { validateNasSettings, type NasConnection, type NasService } from '../creation/nas.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectAccounts, ProjectsStore } from '../projects-store.js';
import { loginMount } from '../runtime/constants.js';
import { isPlaceholderLogin, type PrivateDefaultsFile, type Settings } from '../settings.js';
import { GITHUB_LOGIN, type GhVolumeService } from './gh-volumes.js';
import { accountMismatch, remoteHost, remoteKind, remoteOwnerText, suggestAccount } from './remote.js';
import {
  displayNameOf,
  isVcAccount,
  newAccountId,
  type AccountsStore,
  type AccountUpdate,
  type AsanaAccount,
  type BitbucketAccount,
  type GitHubAccount,
  type NasAccount,
  type NewAccount,
  type StoredAccount,
  type VcAccount,
} from './store.js';
import { errorText, type LoginImageStatus, type VolumeTools } from './volume-tools.js';

const NAME = /^[^\x00-\x1f\x7f]{1,100}$/;
const OWNER = /^[A-Za-z0-9._-]{1,100}$/;

export interface AccountsServiceDeps {
  store: AccountsStore;
  projects: ProjectsStore;
  settings: Settings;
  privateDefaults: PrivateDefaultsFile | null;
  tools: VolumeTools;
  github: GhVolumeService;
  bitbucket: BitbucketService;
  bitbucketVolume: BitbucketVolumeService;
  asana: AsanaService;
  nas: NasService;
  /** Whether an agent works in the project or its container starts right now. A change of accounts waits for it. */
  projectBusy: (projectId: number) => 'agent' | 'starting' | null;
  /** Ends what still holds the old account's login: idle Claude processes, and the project's ACC container when it mounts that login volume. */
  releaseProject: (projectId: number, loginVolume: string | null) => Promise<void>;
  /** Tells the browser that a project changed. */
  projectChanged: (projectId: number) => void;
  /** Names a new login volume. Tests replace it, so they never touch a real volume. */
  volumeName?: (kind: 'github' | 'bitbucket', id: string) => string;
  /** The logins in ACC's own shared GitHub login. Without it, ACC offers the copy for every account. */
  sharedLogins?: () => string[];
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** The volume of a new account (Phase 8 spec section 5.1, item 2). */
export function loginVolumeName(kind: 'github' | 'bitbucket', id: string): string {
  return kind === 'github' ? `acc-gh-${id}` : `acc-bitbucket-${id}`;
}

const FIELDS: Record<AccountKind, readonly (keyof AccountPatch)[]> = {
  github: ['label', 'login', 'commitName', 'commitEmail'],
  bitbucket: ['label', 'email', 'token', 'workspace', 'projectKey', 'commitName', 'commitEmail'],
  nas: ['label', 'host', 'user', 'port', 'basePath', 'commitName', 'commitEmail'],
  asana: ['label', 'token', 'workspaceGid'],
};

function cleanLabel(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const label = typeof v === 'string' ? v.trim() : '';
  if ([...label].length > LABEL_MAX) throw new InvalidInputError(`The label may have at most ${LABEL_MAX} characters.`);
  if (/\p{C}/u.test(label)) throw new InvalidInputError('The label has a control character in it.');
  return label || null;
}

function cleanLogin(v: unknown): string {
  const login = typeof v === 'string' ? v.trim() : '';
  if (!GITHUB_LOGIN.test(login)) throw new InvalidInputError('The GitHub login may hold only letters, digits, and "-", and at most 39 characters.');
  if (isPlaceholderLogin(login)) throw new InvalidInputError(`"${login}" is a placeholder, not a GitHub login. Type the real login.`);
  return login;
}

function cleanCommitName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!NAME.test(name)) throw new InvalidInputError('The commit name must have 1 to 100 characters and no control character.');
  return name;
}

function cleanCommitEmail(v: unknown): string {
  const email = typeof v === 'string' ? v.trim() : '';
  if (email.length > 200 || !/^[^\s@\p{C}<>]+@[^\s@\p{C}<>]+\.[^\s@\p{C}<>]+$/u.test(email)) {
    throw new InvalidInputError('The commit email must look like an email address.');
  }
  return email;
}

const nasIdentifier = (s: { user: string; host: string; port: number }) => `${s.user}@${s.host}:${s.port}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const planKeyOf = (material: unknown) => createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);

/** What a Bitbucket or Asana check found, before ACC saves anything. */
interface Checked {
  update: AccountUpdate;
  workspaces?: AsanaWorkspace[];
}

export class AccountsService {
  constructor(private readonly d: AccountsServiceDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  private stamp(ok: boolean, message: string): AccountCheckResult {
    return { ok, at: this.now().toISOString(), message };
  }

  // ---- Reading ------------------------------------------------------------------

  private secretConfigured(a: StoredAccount): boolean {
    switch (a.kind) {
      case 'github':
        return a.loginFilled;
      case 'bitbucket':
        return this.d.bitbucket.tokens.has(a.id);
      case 'asana':
        return this.d.asana.tokens.has(a.id);
      case 'nas':
        return this.d.nas.for(a).keyStatus().exists;
    }
  }

  private readyToCheck(a: StoredAccount): boolean {
    return this.secretConfigured(a) && (a.kind !== 'nas' || this.d.nas.for(a).pinnedHostKey() !== null);
  }

  private view(a: StoredAccount): AccountView {
    return {
      id: a.id,
      kind: a.kind,
      label: a.label,
      identifier: a.identifier,
      displayName: displayNameOf(a),
      commitName: a.commitName,
      commitEmail: a.commitEmail,
      settings: a.settings,
      secretConfigured: this.secretConfigured(a),
      readyToCheck: this.readyToCheck(a),
      canCopyLogin: a.kind === 'github' && (this.d.sharedLogins?.().some((l) => same(l, a.identifier)) ?? true),
      lastCheck: a.lastCheck,
      projects: this.d.store.projectsUsing(a.id).map(({ id, name }) => ({ id, name })),
      createdAt: a.createdAt,
    };
  }

  private must(id: string): StoredAccount {
    const a = this.d.store.get(id);
    if (!a) throw new NotFoundError('ACC has no account with that ID.');
    return a;
  }

  private mustBe<K extends AccountKind>(id: string, kinds: readonly K[], what: string): Extract<StoredAccount, { kind: K }> {
    const a = this.must(id);
    if (!(kinds as readonly string[]).includes(a.kind)) throw new InvalidInputError(`The account "${displayNameOf(a)}" is a ${KIND_NAMES[a.kind]} account, which has no ${what}.`);
    return a as Extract<StoredAccount, { kind: K }>;
  }

  private result(id: string, workspaces?: AsanaWorkspace[]): AccountResult {
    return { account: this.view(this.must(id)), ...(workspaces ? { workspaces } : {}) };
  }

  list(): AccountView[] {
    return this.d.store.list().map((a) => this.view(a));
  }

  /** The version-control accounts, for the setup screen and the readiness check. */
  vcAccounts(): AccountView[] {
    return this.d.store.vcAccounts().map((a) => this.view(a));
  }

  /**
   * The account forms that the private defaults file fills in (Phase 8 spec
   * section 5.7). An entry whose account exists already is left out.
   */
  prefills(): AccountPrefill[] {
    const file = this.d.privateDefaults;
    const entries: Omit<AccountPrefill, 'key'>[] = [];
    if (Array.isArray(file?.accounts)) entries.push(...file.accounts);
    else if (file?.accounts) {
      for (const [name, label] of [['personal', 'Personal'], ['work', 'Work']] as const) {
        const v = file.accounts[name];
        if (v?.login) entries.push({ kind: 'github', label, fields: { login: v.login, commitName: v.name ?? null, commitEmail: v.email ?? null } });
      }
    }
    if (file?.nas?.host && !entries.some((e) => e.kind === 'nas')) {
      const { host, user, port, basePath } = file.nas;
      entries.push({ kind: 'nas', label: null, fields: { host, user: user ?? null, port: port ?? 22, basePath: basePath ?? null } });
    }
    const accounts = this.d.store.list();
    const exists = ({ kind, fields }: Omit<AccountPrefill, 'key'>) =>
      accounts.some((a) => {
        if (a.kind !== kind) return false;
        if (a.kind === 'github') return same(a.identifier, String(fields.login ?? ''));
        if (a.kind === 'bitbucket') return same(a.settings.email, String(fields.email ?? ''));
        if (a.kind === 'nas') return same(a.settings.host, String(fields.host ?? '')) && (!fields.user || same(a.settings.user, String(fields.user)));
        return Boolean(fields.workspaceGid) && a.settings.workspaceGid === fields.workspaceGid;
      });
    return entries
      .map((e, i) => ({ key: `defaults-${i + 1}`, ...e }))
      .filter((e) => !(e.kind === 'github' && isPlaceholderLogin(String(e.fields.login ?? ''))) && !exists(e));
  }

  // ---- Adding and editing ---------------------------------------------------------

  /** Refuses a label or an identifier that another account of the kind has (Phase 8 spec section 5.2, item 4). */
  private assertUnique(kind: AccountKind, next: { label?: string | null; identifier?: string; email?: string }, ownId?: string): void {
    for (const a of this.d.store.list()) {
      if (a.kind !== kind || a.id === ownId) continue;
      if (next.label && a.label && same(a.label, next.label)) throw new ConflictError(`Another ${KIND_NAMES[kind]} account already has the label "${a.label}". Pick another label.`);
      if (kind === 'asana') continue;
      const taken = (next.identifier && same(a.identifier, next.identifier)) || (next.email && a.kind === 'bitbucket' && same(a.settings.email, next.email));
      if (taken) throw new ConflictError(`ACC already has the ${KIND_NAMES[kind]} account ${next.identifier ?? next.email}. Edit that account instead.`);
    }
  }

  /** Runs a write whose unique index is the last guard, when two requests race. */
  private write<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') throw new ConflictError('Another account of the same kind already has that label or identifier.');
      throw err;
    }
  }

  /** Checks a Bitbucket token and works out the account's identifier. It saves nothing. */
  private async checkBitbucket(a: Pick<BitbucketAccount, 'id' | 'identifier' | 'settings'>, token: string, isNew: boolean): Promise<Checked> {
    const { email, workspace } = a.settings;
    const r = await this.d.bitbucket.check(email, token, workspace);
    const update: AccountUpdate = { lastCheck: this.stamp(r.ok, r.message) };
    if (!r.username) return { update };
    // The email stands in for the username until ACC has read it once.
    const known = !isNew && !a.identifier.includes('@') && a.identifier !== 'unknown';
    if (known && !same(a.identifier, r.username)) {
      throw new ConflictError(`That token belongs to the Bitbucket user ${r.username}, and this account is ${a.identifier}. Add another account for ${r.username}.`);
    }
    this.assertUnique('bitbucket', { identifier: r.username }, a.id);
    update.identifier = r.username;
    return { update };
  }

  /** Checks an Asana token and the workspace. It saves nothing. */
  private async checkAsana(token: string, wanted: AsanaAccount['settings'], mustExist: boolean): Promise<Checked> {
    const r = await this.d.asana.check(token);
    if (!r.ok) {
      return { update: { settings: wanted, identifier: wanted.workspaceGid ?? '', lastCheck: this.stamp(false, r.message) }, workspaces: [] };
    }
    const found = r.workspaces.find((w) => w.gid === wanted.workspaceGid);
    if (wanted.workspaceGid && !found && mustExist) throw new InvalidInputError(`The token's Asana user has no workspace with the ID ${wanted.workspaceGid}. Pick one of the user's workspaces.`);
    const pick = found ?? (!wanted.workspaceGid && r.workspaces.length === 1 ? r.workspaces[0]! : null);
    if (pick) {
      const settings = { workspaceGid: pick.gid, workspaceName: pick.name || null };
      return { update: { settings, identifier: pick.gid, lastCheck: this.stamp(true, `${r.message} The workspace is ${pick.name || pick.gid}.`) }, workspaces: r.workspaces };
    }
    const why = wanted.workspaceGid ? `The user no longer has the workspace ${wanted.workspaceName ?? wanted.workspaceGid}. Pick another one.` : 'Pick a workspace to finish this account.';
    return { update: { settings: wanted, identifier: wanted.workspaceGid ?? '', lastCheck: this.stamp(false, `${r.message} ${why}`) }, workspaces: r.workspaces };
  }

  /**
   * Adds an account. Bitbucket and Asana are checked at once, because ACC needs
   * the username and the workspaces. A refused token still saves the account
   * with a failed check, so Dave can fix it. GitHub and the NAS first need a
   * login or a key.
   */
  async create(input: AccountInput): Promise<AccountResult> {
    const id = newAccountId();
    const label = cleanLabel(input.label);
    const base = { id, label, commitName: null, commitEmail: null };
    const volume = this.d.volumeName ?? loginVolumeName;
    if (input.kind === 'asana') {
      this.assertUnique('asana', { label });
      const token = validateAsanaToken(input.token);
      const wanted = { workspaceGid: input.workspaceGid ? cleanGid(input.workspaceGid, 'workspace ID') : null, workspaceName: null };
      const { update, workspaces } = await this.checkAsana(token, wanted, true);
      this.insertWithToken({ ...base, kind: 'asana', identifier: '', settings: wanted, loginStore: null, ...update } as NewAccount, token);
      return this.result(id, workspaces);
    }
    const identity = { commitName: cleanCommitName(input.commitName), commitEmail: cleanCommitEmail(input.commitEmail) };
    if (input.kind === 'github') {
      const identifier = cleanLogin(input.login);
      this.assertUnique('github', { label, identifier });
      this.write(() => this.d.store.insert({ ...base, ...identity, kind: 'github', identifier, settings: null, loginStore: volume('github', id) }, this.now().toISOString()));
      return this.result(id);
    }
    if (input.kind === 'nas') {
      const settings = validateNasSettings(input);
      const identifier = nasIdentifier(settings);
      this.assertUnique('nas', { label, identifier });
      this.write(() => this.d.store.insert({ ...base, ...identity, kind: 'nas', identifier, settings, loginStore: `acc-nas-${id}` }, this.now().toISOString()));
      return this.result(id);
    }
    const token = validateBitbucketToken(input.token);
    const settings = { email: validateEmail(input.email), workspace: validateWorkspace(input.workspace), projectKey: validateProjectKey(input.projectKey) };
    this.assertUnique('bitbucket', { label, email: settings.email });
    const { update } = await this.checkBitbucket({ id, identifier: settings.email, settings }, token, true);
    this.insertWithToken({ ...base, ...identity, kind: 'bitbucket', identifier: settings.email, settings, loginStore: volume('bitbucket', id), ...update } as NewAccount, token);
    return this.result(id);
  }

  private tokensOf(kind: AccountKind): BitbucketService['tokens'] | null {
    return kind === 'bitbucket' ? this.d.bitbucket.tokens : kind === 'asana' ? this.d.asana.tokens : null;
  }

  private insertWithToken(a: NewAccount, token: string): void {
    this.assertUnique(a.kind, { label: a.label, identifier: a.identifier });
    this.write(() => this.d.store.insert(a, this.now().toISOString()));
    try {
      this.tokensOf(a.kind)!.set(a.id, token);
    } catch (err) {
      this.d.store.delete(a.id);
      throw err;
    }
  }

  /** Changes an account. A label change touches no volume, no check, and no project (Phase 8 spec section 5.2, item 2). */
  async patch(id: string, patch: AccountPatch): Promise<AccountResult> {
    const a = this.must(id);
    const extra = (Object.keys(patch) as (keyof AccountPatch)[]).filter((k) => patch[k] !== undefined && !FIELDS[a.kind].includes(k));
    if (extra.length > 0) throw new InvalidInputError(`A ${KIND_NAMES[a.kind]} account has no ${extra.map((k) => `"${k}"`).join(' and no ')}.`);
    const update: AccountUpdate = {};
    if (patch.label !== undefined) update.label = cleanLabel(patch.label);
    if (patch.commitName !== undefined) update.commitName = cleanCommitName(patch.commitName);
    if (patch.commitEmail !== undefined) update.commitEmail = cleanCommitEmail(patch.commitEmail);
    this.assertUnique(a.kind, { label: update.label }, id);

    let token: string | null = null;
    let workspaces: AsanaWorkspace[] | undefined;
    let forgetHostKey = false;
    if (a.kind === 'github' && patch.login !== undefined) {
      const login = cleanLogin(patch.login);
      if (!same(login, a.identifier)) {
        if (a.loginFilled) throw new ConflictError(`The login volume ${a.loginStore} already holds ${a.identifier}, and a volume never holds two logins. Add another account for ${login} instead.`);
        this.assertUnique('github', { identifier: login }, id);
        update.lastCheck = null;
      }
      update.identifier = login;
    }
    if (a.kind === 'nas' && [patch.host, patch.user, patch.port, patch.basePath].some((v) => v !== undefined)) {
      const settings = validateNasSettings({
        host: patch.host ?? a.settings.host,
        user: patch.user ?? a.settings.user,
        port: patch.port ?? a.settings.port,
        basePath: patch.basePath ?? a.settings.basePath,
      });
      if (!same(settings.host, a.settings.host)) {
        const old = a.settings.host.toLowerCase();
        const using = this.d.store.projectsUsing(id).filter((p) => p.gitRemote && remoteHost(p.gitRemote) === old);
        if (using.length > 0) throw new ConflictError(`These projects have a remote on ${a.settings.host}, so the host can't change: ${using.map((p) => p.name).join(', ')}. Add another NAS account for ${settings.host} instead.`);
      }
      update.identifier = nasIdentifier(settings);
      this.assertUnique('nas', { identifier: update.identifier }, id);
      forgetHostKey = settings.host !== a.settings.host || settings.port !== a.settings.port;
      update.settings = settings;
      update.lastCheck = null;
    }
    if (a.kind === 'bitbucket' && [patch.email, patch.token, patch.workspace, patch.projectKey].some((v) => v !== undefined)) {
      const settings = {
        email: patch.email !== undefined ? validateEmail(patch.email) : a.settings.email,
        workspace: patch.workspace !== undefined ? validateWorkspace(patch.workspace) : a.settings.workspace,
        projectKey: patch.projectKey !== undefined ? validateProjectKey(patch.projectKey) : a.settings.projectKey,
      };
      this.assertUnique('bitbucket', { email: settings.email }, id);
      if (patch.token !== undefined) token = validateBitbucketToken(patch.token);
      const current = this.d.bitbucket.tokens.get(id);
      const using = token ?? current;
      if (using) Object.assign(update, (await this.checkBitbucket({ ...a, settings }, using, false)).update);
      if (!same(settings.email, a.settings.email) && same(a.identifier, a.settings.email) && !update.identifier) update.identifier = settings.email;
      update.settings = settings;
      // The volume still holds the old token until Dave fills it again.
      if (token && token !== current) update.loginFilled = false;
    }
    if (a.kind === 'asana' && (patch.token !== undefined || patch.workspaceGid !== undefined)) {
      const wanted = patch.workspaceGid !== undefined ? { workspaceGid: cleanGid(patch.workspaceGid, 'workspace ID'), workspaceName: null } : a.settings;
      if (patch.token !== undefined) token = validateAsanaToken(patch.token);
      const using = token ?? this.d.asana.tokens.get(id);
      if (!using) throw new ConflictError('This Asana account has no token yet. Paste one first.');
      const checked = await this.checkAsana(using, wanted, patch.workspaceGid !== undefined);
      if (patch.workspaceGid !== undefined && !token && checked.update.lastCheck?.ok === false) {
        throw new UnavailableError(`ACC could not check the workspace. ${checked.update.lastCheck.message}`);
      }
      Object.assign(update, checked.update);
      workspaces = checked.workspaces;
    }

    // The check above took a moment, so the account may be gone by now.
    this.must(id);
    this.write(() => this.d.store.update(id, update));
    if (token) this.tokensOf(a.kind)!.set(id, token);
    if (forgetHostKey) this.d.nas.for(a as NasAccount).removeHostKey();
    return this.result(id, workspaces);
  }

  // ---- Checks (Phase 8 spec section 5.3) ----------------------------------------------

  /** Runs the kind's check and stores the result. A failed check is a result, not an error. */
  async check(id: string): Promise<AccountResult> {
    const a = this.must(id);
    let checked: Checked;
    try {
      checked = await this.runCheck(a);
    } catch (err) {
      checked = { update: { lastCheck: this.stamp(false, errorText(err)) } };
    }
    if (!this.d.store.get(id)) throw new NotFoundError('Someone removed the account during the check.');
    this.write(() => this.d.store.update(id, checked.update));
    return this.result(id, checked.workspaces);
  }

  private async runCheck(a: StoredAccount): Promise<Checked> {
    switch (a.kind) {
      case 'github': {
        const r = await this.d.github.checkLogin(a);
        // A missing sign-in is a step that Dave has not done yet, not a failed check.
        if (r.signedIn === false) return { update: { lastCheck: null, loginFilled: false } };
        return { update: { lastCheck: this.stamp(r.ok, r.message), ...(r.filled === null ? {} : { loginFilled: r.filled }) } };
      }
      case 'nas': {
        const nas = this.d.nas.for(a);
        const r = await nas.test();
        // Without a key or a trusted host key, the message already names the one next step.
        const steps = nas.keyStatus().exists && nas.pinnedHostKey() ? r.setupSteps : [];
        return { update: { lastCheck: this.stamp(r.ok, [r.message, ...steps.map((s, i) => `${i + 1}. ${s}`)].join(' ')) } };
      }
      case 'bitbucket': {
        const token = this.d.bitbucket.tokens.get(a.id);
        if (!token) return { update: { lastCheck: this.stamp(false, 'ACC has no token for this account. Paste one first.') } };
        const { update } = await this.checkBitbucket(a, token, false);
        const held = await this.d.bitbucketVolume.checkVolume(a);
        const filled = a.loginFilled && !['missing', 'empty', 'wrong'].includes(held.state);
        update.loginFilled = filled;
        if (update.lastCheck?.ok && !filled) update.lastCheck.message += " The account's login volume is not filled yet, so agents can't use git with Bitbucket until you fill it.";
        return { update };
      }
      case 'asana': {
        const token = this.d.asana.tokens.get(a.id);
        if (!token) return { update: { lastCheck: this.stamp(false, 'ACC has no token for this account. Paste one first.') } };
        return this.checkAsana(token, a.settings, false);
      }
    }
  }

  // ---- Login volumes (spec section 6.10, item 1a) -----------------------------------------

  private fillable(id: string): GitHubAccount | BitbucketAccount {
    return this.mustBe(id, ['github', 'bitbucket'], 'login volume');
  }

  fillPreview(id: string): Promise<AccountFillPreview> {
    const a = this.fillable(id);
    return a.kind === 'github' ? this.d.github.preview(a) : this.d.bitbucketVolume.preview(a);
  }

  /** Fills the account's login volume after Dave confirmed the preview. It then runs the GitHub check, which needs the volume. */
  async fill(id: string, planKey: string): Promise<AccountResult> {
    const a = this.fillable(id);
    const r = a.kind === 'github' ? await this.d.github.fill(a, planKey) : await this.d.bitbucketVolume.fill(a, planKey);
    if (!r.ok) throw new UnavailableError(r.message);
    this.d.store.update(id, { loginFilled: true });
    return a.kind === 'github' ? this.check(id) : this.result(id);
  }

  imageStatus(): Promise<LoginImageStatus> {
    return this.d.tools.imageStatus();
  }

  buildImage(): Promise<LoginImageStatus> {
    return this.d.tools.startBuild();
  }

  /** A GitHub account for the browser terminal, or null when the ID names none. */
  github(id: string): GitHubAccount | null {
    const a = this.d.store.get(id);
    return a?.kind === 'github' ? a : null;
  }

  // ---- NAS keys (spec section 6.11, item 5) -------------------------------------------------

  private nasFor(id: string): NasConnection {
    return this.d.nas.for(this.mustBe(id, ['nas'], 'NAS key'));
  }

  nasKey(id: string): NasKeyStatus {
    return this.nasFor(id).keyStatus();
  }

  makeNasKey(id: string, replace: boolean): NasKeyStatus {
    const key = this.nasFor(id).generateKey({ replace });
    this.d.store.update(id, { lastCheck: null });
    return key;
  }

  hostKey(id: string): Promise<HostKeyCheckResult> {
    return this.nasFor(id).checkHostKey();
  }

  trustHostKey(id: string, fingerprint: string): Promise<HostKeyCheckResult> {
    return this.nasFor(id).trustHostKey(fingerprint);
  }

  /** Forgets the trusted host key. ACC then refuses to sign in, so the last check no longer counts. */
  forgetHostKey(id: string): AccountResult {
    this.nasFor(id).removeHostKey();
    this.d.store.update(id, { lastCheck: null });
    return this.result(id);
  }

  // ---- Removing (Phase 8 spec section 5.2, item 3) --------------------------------------------

  /**
   * Whether ACC named the account's volume or key folder for this account. An
   * older version's store, such as gh-config-work, also serves the other ACC
   * instance on this computer, so ACC never deletes it.
   */
  private ownsStore(a: VcAccount): boolean {
    return a.loginStore === (a.kind === 'nas' ? `acc-nas-${a.id}` : (this.d.volumeName ?? loginVolumeName)(a.kind, a.id));
  }

  removalPreview(id: string): AccountRemovalPreview {
    const a = this.must(id);
    const view = this.view(a);
    const problems: string[] = [];
    if (view.projects.length > 0) {
      const names = view.projects.map((p) => p.name).join(', ');
      problems.push(`${view.projects.length === 1 ? 'A project uses' : `${view.projects.length} projects use`} this account: ${names}. Move ${view.projects.length === 1 ? 'it' : 'them'} to another account or to "None" first.`);
    }
    const actions: string[] = [];
    const old = this.d.store.removedProjectsOf(id);
    if (old.length > 0) actions.push(`ACC removes the ACC containers of projects that you removed earlier, because they may still mount this login: ${old.map((p) => p.name).join(', ')}. The project files stay.`);
    if (a.kind === 'github' || a.kind === 'bitbucket') {
      actions.push(
        this.ownsStore(a)
          ? `ACC deletes the Docker volume ${a.loginStore}, which holds only this account's login.`
          : `The Docker volume ${a.loginStore} stays with its login, because an older version of ACC made it and the other ACC instance on this computer may still use it. Delete it yourself once nothing needs it.`,
      );
    }
    if (a.kind === 'github') actions.push(`ACC's own shared GitHub login keeps ${a.identifier}. ACC changes nothing on GitHub.`);
    const tokens = this.tokensOf(a.kind);
    if (tokens) actions.push(`ACC deletes this account's token from ${path.basename(tokens.file)}. The token itself stays valid until you revoke it at ${KIND_NAMES[a.kind]}.`);
    if (a.kind === 'nas') {
      const files = this.d.nas.for(a).files();
      if (files.length > 0) {
        actions.push(
          this.ownsStore(a)
            ? `ACC deletes its key files for this account: ${files.join(', ')}. The public key stays on the NAS until you remove it there.`
            : `The key files stay: ${files.join(', ')}. An older version of ACC made them, and the other ACC instance on this computer may still use them. Delete them yourself once nothing needs them.`,
        );
      }
    }
    const owners = Object.entries(this.ownerMap()).filter(([, v]) => v === id).map(([o]) => o);
    if (owners.length > 0) actions.push(`ACC drops the owner map entries that point to this account: ${owners.join(', ')}.`);
    actions.push(`ACC deletes the ${KIND_NAMES[a.kind]} account "${view.displayName}" from its database.`);
    return { account: view, actions, problems, planKey: planKeyOf([id, a.identifier, actions, problems]) };
  }

  async remove(id: string, planKey: string): Promise<{ removed: true }> {
    const a = this.must(id);
    const preview = this.removalPreview(id);
    if (preview.problems.length > 0) throw new ConflictError(preview.problems.join(' '), { preview });
    if (planKey !== preview.planKey) throw new ConflictError('The account changed since the preview. Check the new preview and confirm again.', { preview });
    for (const p of this.d.store.removedProjectsOf(id)) await this.d.releaseProject(p.id, isVcAccount(a) ? (loginMount(a)?.volume ?? null) : null);
    // The secret goes first, so a failure never leaves a secret without its account.
    const deletesVolume = (a.kind === 'github' || a.kind === 'bitbucket') && this.ownsStore(a);
    if (deletesVolume) {
      try {
        await this.d.tools.remove(a.loginStore);
      } catch (err) {
        throw new UnavailableError(`${errorText(err)} ACC kept the account.`);
      }
    }
    // A project may have picked the account while Docker worked.
    if (this.d.store.projectsUsing(id).length > 0) {
      if (deletesVolume) this.d.store.update(id, { loginFilled: false });
      throw new ConflictError(`A project picked this account a moment ago, so ACC kept it.${deletesVolume ? ' Its login volume is empty now, so fill it again.' : ''}`, { preview: this.removalPreview(id) });
    }
    this.tokensOf(a.kind)?.remove(id);
    if (a.kind === 'nas' && this.ownsStore(a)) this.d.nas.for(a).removeFiles();
    const map = this.ownerMap();
    if (this.d.settings.hasSaved('accounts.ownerMap')) this.d.settings.set('accounts.ownerMap', Object.fromEntries(Object.entries(map).filter(([, v]) => v !== id)));
    this.d.store.delete(id);
    this.d.log?.('an account was removed', { id, kind: a.kind });
    return { removed: true };
  }

  // ---- The owner map (Phase 8 spec section 5.5) ---------------------------------------------------

  /** Dave's saved map, or the private defaults file's map with its labels resolved to IDs. */
  ownerMap(): OwnerMap {
    const accounts = this.d.store.vcAccounts().filter((a) => a.kind !== 'nas');
    if (this.d.settings.hasSaved('accounts.ownerMap')) {
      const ids = new Set(accounts.map((a) => a.id));
      return Object.fromEntries(Object.entries(this.d.settings.get('accounts.ownerMap')).filter(([, v]) => ids.has(v)));
    }
    const ranked = [...accounts].sort((a, b) => Number(b.kind === 'github') - Number(a.kind === 'github'));
    const out: OwnerMap = {};
    for (const [owner, label] of Object.entries(this.d.privateDefaults?.ownerMap ?? {})) {
      const match = ranked.find((a) => a.label && same(a.label, label));
      if (match) out[owner.toLowerCase()] = match.id;
    }
    return out;
  }

  /** Replaces the whole owner map. */
  setOwnerMap(map: OwnerMap): OwnerMap {
    const out: OwnerMap = {};
    for (const [raw, id] of Object.entries(map)) {
      const owner = raw.trim();
      if (!OWNER.test(owner)) throw new InvalidInputError(`The owner "${owner}" may hold only letters, digits, ".", "_", and "-".`);
      const a = this.d.store.vc(id);
      if (!a || a.kind === 'nas') throw new InvalidInputError(`The owner "${owner}" needs a GitHub or Bitbucket account.`);
      out[owner.toLowerCase()] = a.id;
    }
    this.d.settings.set('accounts.ownerMap', out);
    return out;
  }

  // ---- Projects (Phase 8 spec section 5.4) ------------------------------------------------------------

  remoteKind(remote: string | null): RemoteKind {
    return remoteKind(remote, this.d.store.nasHosts());
  }

  /** The version-control account that ACC suggests for a remote, or null. */
  suggest(remote: string | null): VcAccount | null {
    return suggestAccount(remote, this.d.store.vcAccounts(), this.ownerMap());
  }

  /** Which account a git URL points to. Add project asks as soon as Dave types a clone URL. */
  match(remote: string): RemoteAccountMatch {
    return { suggestedVcAccountId: this.suggest(remote)?.id ?? null, remoteKind: this.remoteKind(remote), owner: remoteOwnerText(remote) };
  }

  nasHosts(): string[] {
    return this.d.store.nasHosts();
  }

  /** Reads a version-control account ID from a request. Null means none. */
  vcFrom(id: unknown): VcAccount | null {
    if (id === null || id === undefined) return null;
    const a = typeof id === 'string' ? this.d.store.vc(id) : null;
    if (!a) throw new InvalidInputError('The version control account is not a GitHub, Bitbucket, or NAS account that ACC knows.');
    return a;
  }

  /** Reads an Asana account ID from a request. Null means none. */
  asanaFrom(id: unknown): AsanaAccount | null {
    if (id === null || id === undefined) return null;
    const a = typeof id === 'string' ? this.d.store.get(id) : null;
    if (a?.kind !== 'asana') throw new InvalidInputError('The Asana account is not one that ACC knows.');
    return a;
  }

  /** Why a project with this remote can't use the account, or null when it can. */
  mismatch(account: VcAccount | null, remote: string | null): string | null {
    return accountMismatch(account, remote, this.d.store.nasHosts());
  }

  /**
   * Moves a project to other accounts. It waits for no agent: while one works
   * in the project, ACC refuses, because that agent still holds the old login.
   * Afterward, nothing that holds the old login keeps running.
   */
  async setProjectAccounts(projectId: number, patch: Partial<ProjectAccounts>): Promise<Project> {
    const project = this.d.projects.get(projectId);
    if (!project) throw new NotFoundError('Project not found.');
    const next: ProjectAccounts = { vcAccountId: project.vcAccountId, asanaAccountId: project.asanaAccountId };
    if (patch.vcAccountId !== undefined) {
      const account = this.vcFrom(patch.vcAccountId);
      const problem = this.mismatch(account, project.gitRemote);
      if (problem) throw new InvalidInputError(problem);
      next.vcAccountId = account?.id ?? null;
    }
    if (patch.asanaAccountId !== undefined) next.asanaAccountId = this.asanaFrom(patch.asanaAccountId)?.id ?? null;
    const vcChanged = next.vcAccountId !== project.vcAccountId;
    const busy = vcChanged ? this.d.projectBusy(projectId) : null;
    if (busy === 'starting') {
      throw new ConflictError("The project's container is starting right now with the old account. Wait until it runs, then change the account.");
    }
    if (busy) {
      throw new ConflictError('An agent works in this project right now and still uses the old account. Stop its conversations, then change the account.');
    }
    if (!vcChanged && next.asanaAccountId === project.asanaAccountId) return project;
    this.d.projects.setAccounts(projectId, next);
    if (vcChanged) await this.d.releaseProject(projectId, loginMount(this.d.store.vc(project.vcAccountId))?.volume ?? null);
    this.d.projectChanged(projectId);
    return this.d.projects.get(projectId)!;
  }
}
