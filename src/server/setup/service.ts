// Readiness: whether adding a project would succeed right now (Phase 8 spec
// sections 3 and 4).
//
// Results live in the settings table, so a restart does not repeat a passing
// model call.
//   1. The provider result carries a hash of the project ID, region, and
//      model. A change to any of them makes the check unchecked again.
//   2. The version-control result comes from the accounts on every read, so
//      it always matches them.
//   3. The step 0 checks run again at every start, because they depend on
//      Docker and on how ACC's container was made.
import { createHash } from 'node:crypto';
import type { AccountView } from '../../shared/account-model.js';
import type { EventBus } from '../../shared/events.js';
import {
  OPTIONAL_ITEMS,
  READINESS_CHECKS,
  SYSTEM_CHECKS,
  type NotReadyBody,
  type OptionalItem,
  type ReadinessCheck,
  type ReadinessCheckId,
  type SetupPrefill,
  type SetupStatus,
} from '../../shared/setup.js';
import type { PathTranslator } from '../paths.js';
import type { CommandRunner } from '../runtime/command.js';
import { isPlaceholderVertexProject, type Settings } from '../settings.js';
import { checkGoogleSignIn, checkProvider, type ModelProbe } from './checks.js';
import type { HostPathResult } from './host-path.js';
import type { CheckResult, RunnerImage, SetupAccounts, StoredCheck } from './types.js';

export const CHECK_TITLES: Record<ReadinessCheckId, string> = {
  docker: 'Docker',
  'runner-image': 'Container image',
  'host-path': 'Host workspace path',
  workspace: 'Workspace folder',
  'claude-binaries': 'Claude binaries',
  provider: 'Model provider',
  'version-control': 'Version control account',
};

/** An add request checks an old Docker pass, and some old failures, again after this long. */
const RETRY_AFTER_MS = 60_000;

export type CheckFn = () => CheckResult | Promise<CheckResult>;

export interface SetupServiceDeps {
  settings: Settings;
  bus: EventBus;
  translator: PathTranslator;
  /** The raw HOST_WORKSPACE_DIR, or null when unset. */
  hostWorkspaceEnv: string | null;
  accounts: SetupAccounts;
  docker: CheckFn;
  workspace: CheckFn;
  binaries: CheckFn;
  runnerImage: RunnerImage;
  findHostPath: (fromEnv: string | null, stored: string | null) => Promise<HostPathResult>;
  /** Runs gcloud in ACC's own container. */
  runner: CommandRunner;
  probe: ModelProbe;
  /** Replaces single checks, for tests. */
  overrides?: Partial<Record<ReadinessCheckId, CheckFn>>;
  /** Reports every check as passing and setup as complete. The test suite's default. */
  alwaysReady?: boolean;
  /** Called after a new host path took effect. */
  onHostPath?: () => void;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Thrown when Dave finishes setup while a check does not pass. */
export class NotReadyError extends Error {
  constructor(readonly body: NotReadyBody) {
    super(body.error);
    this.name = 'NotReadyError';
  }
}

export class SetupService {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly unsubscribe: () => void;
  private building = false;
  private lastPublished = '';
  private stopped = false;

  constructor(private readonly d: SetupServiceDeps) {
    this.unsubscribe = d.alwaysReady ? () => {} : d.bus.subscribe((e) => {
      if (e.type === 'alert.raised' && e.data.alert.kind === 'signin' && e.data.alert.meta.check === 'gcloud') this.soon(() => this.recheckSignIn());
      else if (e.type === 'signin.recorded' || (e.type === 'alert.resolved' && e.data.alert.kind === 'signin' && e.data.alert.meta.check === 'gcloud')) {
        this.soon(() => this.afterSignIn());
      }
    });
  }

  // ---- Reading ---------------------------------------------------------------

  /** The stored results. It never starts a check. */
  status(): SetupStatus {
    const checks = READINESS_CHECKS.map((id) => this.view(id));
    return {
      complete: this.complete(),
      ready: checks.every((c) => c.state === 'pass'),
      checks,
      skipped: this.d.settings.get('setup.skipped').filter((i) => OPTIONAL_ITEMS.includes(i)),
      prefill: this.prefill(),
    };
  }

  private complete(): boolean {
    return this.d.alwaysReady === true || this.d.settings.get('setup.complete') === true;
  }

  private view(id: ReadinessCheckId): ReadinessCheck {
    const running = (id === 'runner-image' && this.building) || this.inFlight.has(this.slotOf(id));
    const base = { id, title: CHECK_TITLES[id], ...(running ? { running } : {}) };
    if (this.d.alwaysReady) return { ...base, state: 'pass', message: 'This check is off in tests.', fix: null, checkedAt: null };
    if (id === 'version-control' && !this.d.overrides?.[id]) return { ...base, ...this.versionControl() };
    if (id === 'runner-image' && this.building) {
      return { ...base, state: 'unchecked', message: 'ACC is building the image that its containers run from. This takes a few minutes.', fix: null, checkedAt: null };
    }
    const stored = this.stored(id);
    if (!stored) return { ...base, state: 'unchecked', message: 'ACC has not run this check yet.', fix: null, checkedAt: null };
    return {
      ...base,
      state: stored.ok ? 'pass' : 'fail',
      message: stored.message,
      fix: stored.ok ? null : (stored.fix ?? 'Run this check again.'),
      checkedAt: stored.checkedAt,
    };
  }

  /** A stored result whose inputs have not changed since. */
  private stored(id: ReadinessCheckId): StoredCheck | null {
    const r = this.d.settings.get('setup.checks')[id];
    return r && r.key === this.keyOf(id) ? r : null;
  }

  private keyOf(id: ReadinessCheckId): string | undefined {
    if (id !== 'provider') return undefined;
    const p = this.provider();
    return createHash('sha256').update(JSON.stringify([p.projectId, p.region, p.model, p.usable])).digest('hex').slice(0, 16);
  }

  private slotOf(id: ReadinessCheckId): string {
    return `${id}\n${this.keyOf(id) ?? ''}`;
  }

  /**
   * The default provider's values. On an instance whose setup is not complete,
   * they count only after Dave saved them (Phase 8 plan, builder decision 3).
   */
  private provider(): { projectId: string; region: string; model: string; usable: boolean } {
    const { settings } = this.d;
    const { env, model } = settings.get('sessions.defaultProvider');
    const projectId = env.ANTHROPIC_VERTEX_PROJECT_ID?.trim() ?? '';
    const region = env.CLOUD_ML_REGION?.trim() || 'global';
    const confirmed = this.complete() || settings.hasSaved('sessions.defaultProvider');
    return { projectId, region, model: model ?? settings.get('models.opus'), usable: confirmed && projectId !== '' && !isPlaceholderVertexProject(projectId) };
  }

  /** Step 2 passes once one version-control account passed its own check (Phase 8 spec section 4.3). */
  private versionControl(): Pick<ReadinessCheck, 'state' | 'message' | 'fix' | 'checkedAt'> {
    const accounts = this.d.accounts.vcAccounts();
    const passed = accounts.find((a) => a.lastCheck?.ok);
    if (passed) return { state: 'pass', message: `The account ${passed.displayName} passed its check.`, fix: null, checkedAt: passed.lastCheck!.at };
    const failed = accounts.filter((a): a is AccountView & { lastCheck: NonNullable<AccountView['lastCheck']> } => a.lastCheck !== null);
    if (failed.length > 0) {
      const latest = failed.reduce((a, b) => (b.lastCheck.at > a.lastCheck.at ? b : a));
      return {
        state: 'fail',
        message: `No version-control account passes its check. ${latest.displayName}: ${latest.lastCheck.message}`,
        fix: 'Fix one account and check it again, or add another account.',
        checkedAt: latest.lastCheck.at,
      };
    }
    if (accounts.length > 0 && accounts.every((a) => !a.readyToCheck)) {
      const message = `${accounts.map((a) => a.displayName).join(', ')} ${accounts.length === 1 ? 'is' : 'are'} not set up yet.`;
      if (!this.complete()) return { state: 'unchecked', message, fix: null, checkedAt: null };
      return { state: 'fail', message, fix: 'Finish one account under Settings, Accounts, or add another account.', checkedAt: null };
    }
    if (accounts.length > 0) return { state: 'unchecked', message: 'ACC has not checked your version-control accounts yet.', fix: null, checkedAt: null };
    // On a fresh instance Dave has not reached this step yet, so it is not a failure until the check ran.
    const ran = this.d.settings.get('setup.checks')['version-control'];
    if (!ran && !this.complete()) return { state: 'unchecked', message: 'No version-control account is added yet.', fix: null, checkedAt: null };
    return { state: 'fail', message: 'ACC has no version-control account.', fix: 'Add a GitHub, Bitbucket, or NAS account.', checkedAt: ran?.checkedAt ?? null };
  }

  private prefill(): SetupPrefill {
    const { settings } = this.d;
    const source = settings.defaultProviderSource;
    const { projectId, region } = this.provider();
    const show = !settings.hasSaved('sessions.defaultProvider') && source !== 'placeholder' && projectId !== '' && !isPlaceholderVertexProject(projectId);
    return { provider: show ? { projectId, region, source } : null, accounts: this.d.accounts.prefills() };
  }

  // ---- Running ---------------------------------------------------------------

  /** Runs the named checks, or all of them, and stores the results. Overlapping runs of one check share its work. */
  async run(ids: readonly ReadinessCheckId[] = READINESS_CHECKS): Promise<SetupStatus> {
    if (this.d.alwaysReady) return this.status();
    const want = new Set(ids);
    // These two checks need Docker, so a Docker fault would give them a misleading reason.
    if ((want.has('host-path') || want.has('runner-image')) && this.view('docker').state !== 'pass') want.add('docker');
    if (want.delete('docker')) await this.runOne('docker');
    await Promise.all([...want].map((id) => this.runOne(id)));
    this.publish();
    return this.status();
  }

  private runOne(id: ReadinessCheckId): Promise<void> {
    const key = this.keyOf(id);
    const slot = this.slotOf(id);
    let p = this.inFlight.get(slot);
    if (!p) {
      p = this.perform(id)
        .catch((err: unknown): CheckResult | null => ({ ok: false, message: `The check stopped with an error. ${(err as Error).message}`, fix: "Run this check again. If it fails again, look at ACC's log." }))
        .then((r) => (r ? this.store(id, r, key) : undefined))
        .finally(() => this.inFlight.delete(slot));
      this.inFlight.set(slot, p);
    }
    return p;
  }

  private store(id: ReadinessCheckId, r: CheckResult, key: string | undefined): void {
    if (this.stopped) return;
    const entry: StoredCheck = { ok: r.ok, message: r.message, checkedAt: (this.d.now?.() ?? new Date()).toISOString() };
    if (!r.ok) entry.fix = r.fix ?? null;
    if (!r.ok && r.reason) entry.reason = r.reason;
    if (key !== undefined) entry.key = key;
    this.d.settings.set('setup.checks', { ...this.d.settings.get('setup.checks'), [id]: entry });
  }

  /** Null means that the check goes on in the background and stores its own result. */
  private async perform(id: ReadinessCheckId): Promise<CheckResult | null> {
    const override = this.d.overrides?.[id];
    if (override) return override();
    switch (id) {
      case 'docker':
        return this.d.docker();
      case 'runner-image':
        return this.checkRunnerImage();
      case 'workspace':
        return this.d.workspace();
      case 'claude-binaries':
        return this.d.binaries();
      case 'host-path':
        return this.checkHostPath();
      case 'provider':
        return checkProvider({ ...this.provider(), runner: this.d.runner, probe: this.d.probe });
      case 'version-control':
        return this.checkAccounts();
    }
  }

  /**
   * Passes when the acc-runner image exists. Otherwise it starts one build in
   * the background and returns at once, so no request waits for the build.
   */
  private async checkRunnerImage(): Promise<CheckResult | null> {
    if (this.building) return null;
    if (this.view('docker').state !== 'pass') {
      return { ok: false, message: 'ACC needs Docker to find the image that its containers run from, and Docker does not answer.', fix: 'Fix the Docker check first.' };
    }
    if (await this.d.runnerImage.exists()) return { ok: true, message: 'The image that ACC containers run from is ready.' };
    if (this.stopped) return null;
    this.building = true;
    this.soon(async () => {
      let result: CheckResult;
      try {
        await this.d.runnerImage.build();
        result = { ok: true, message: 'ACC built the image that its containers run from.' };
      } catch (err) {
        result = {
          ok: false,
          reason: 'build',
          message: `ACC could not build the image that its containers run from. ${(err as Error).message}`,
          fix: "Check this computer's network connection and free disk space. Then run this check again, which starts a new build.",
        };
      }
      this.building = false;
      this.store('runner-image', result, undefined);
      this.publish();
    });
    return null;
  }

  private async checkHostPath(): Promise<CheckResult> {
    if (this.view('docker').state !== 'pass') {
      return { ok: false, message: 'ACC needs Docker to find the host path of the workspace, and Docker does not answer.', fix: 'Fix the Docker check first.' };
    }
    const { settings, translator, hostWorkspaceEnv } = this.d;
    const stored = settings.get('setup.hostWorkspaceDir');
    const r = await this.d.findHostPath(hostWorkspaceEnv, stored);
    if (this.stopped) return r;
    // The environment variable always wins, and the translator already uses it.
    if (!hostWorkspaceEnv) {
      const next = r.ok ? r.hostPath : r.disproven ? null : stored;
      if (next !== stored) settings.set('setup.hostWorkspaceDir', next);
      const before = translator.host?.root ?? null;
      translator.setHost(next);
      if ((translator.host?.root ?? null) !== before) this.d.onHostPath?.();
    }
    return { ok: r.ok, message: r.message, fix: r.fix };
  }

  /** Checks accounts until one passes. The migration makes accounts that were never checked. */
  private async checkAccounts(): Promise<CheckResult> {
    const { accounts } = this.d;
    if (accounts.checkAccount) {
      for (const a of accounts.vcAccounts()) {
        if (accounts.vcAccounts().some((x) => x.lastCheck?.ok)) break;
        if (!a.readyToCheck) continue;
        await accounts.checkAccount(a.id).catch((err: unknown) => this.d.log?.('an account check failed to run', { account: a.id, error: String(err) }));
      }
    }
    // The page reads the accounts themselves. This entry only records that the check ran.
    return { ok: accounts.vcAccounts().some((a) => a.lastCheck?.ok), message: 'ACC checked the version-control accounts.' };
  }

  // ---- The guard and the flag --------------------------------------------------

  /**
   * Decides whether a project may be added. It runs the checks that never ran
   * and the failing step 0 checks, which cost nothing, so Docker that is back
   * does not keep blocking Dave. An old Docker pass is checked again, so a
   * stopped Docker is noticed. After an offline start, an old failure of the
   * accounts, the sign-in, or the network is tried again. It never repeats a passing model call or a
   * failed image build.
   * Returns null when ACC is ready.
   */
  async blocked(): Promise<NotReadyBody | null> {
    if (this.d.alwaysReady) return null;
    const now = (this.d.now?.() ?? new Date()).getTime();
    const open = this.status().checks.filter((c) => {
      if (c.id === 'runner-image' && (this.building || this.stored(c.id)?.reason === 'build')) return false;
      // Accounts carry their own check time. The stored entry says when this check last ran, even if an account check could not run.
      const ran = Math.max(Date.parse(this.d.settings.get('setup.checks')[c.id]?.checkedAt ?? '') || 0, Date.parse(c.checkedAt ?? '') || 0);
      const old = now - ran > RETRY_AFTER_MS;
      if (c.id === 'docker' && c.checkedAt && old) return true;
      if (c.state === 'fail' && old) {
        if (c.id === 'version-control') return true;
        const reason = this.stored(c.id)?.reason;
        if (c.id === 'provider' && (reason === 'signin' || reason === 'network')) return true;
      }
      return c.state === 'unchecked' || (c.state === 'fail' && SYSTEM_CHECKS.includes(c.id));
    });
    const failing = (open.length > 0 ? await this.run(open.map((c) => c.id)) : this.status()).checks.filter((c) => c.state !== 'pass');
    if (failing.length === 0) return null;
    const names = failing.map((c) => c.title).join(', ');
    return {
      error: `ACC can't add a project yet. ${failing.length === 1 ? 'This check does' : 'These checks do'} not pass: ${names}. Open the setup screen to fix ${failing.length === 1 ? 'it' : 'them'}.`,
      code: 'setup-not-ready',
      failing,
    };
  }

  /** Sets the setup-complete flag (Phase 8 spec section 3, item 2). Throws NotReadyError while a check does not pass. */
  async finish(): Promise<SetupStatus> {
    const body = await this.blocked();
    if (body) throw new NotReadyError(body);
    if (!this.complete()) this.d.settings.set('setup.complete', true);
    this.publish();
    return this.status();
  }

  skip(item: OptionalItem, skipped: boolean): SetupStatus {
    const rest = this.d.settings.get('setup.skipped').filter((i) => i !== item);
    this.d.settings.set('setup.skipped', skipped ? [...rest, item] : rest);
    return this.status();
  }

  // ---- Keeping up with changes ---------------------------------------------------

  /** The accounts module calls this after a change, so open pages read the status again. */
  accountsChanged(): void {
    this.publish();
  }

  /**
   * On an instance whose setup is complete, runs the step 0 checks and every
   * check that does not pass. A passing provider result stays, and ACC only
   * tests the Google sign-in behind it, which costs nothing.
   */
  start(): void {
    if (this.d.alwaysReady || !this.complete()) return;
    this.soon(async () => {
      const open = this.status().checks.filter((c) => c.state !== 'pass').map((c) => c.id);
      const signIn = open.includes('provider') ? null : this.recheckSignIn();
      await Promise.all([this.run([...new Set([...SYSTEM_CHECKS, ...open])]), signIn]);
    });
  }

  /** A failed Google sign-in fails the provider check. A runtime with its own login can fail while ACC's sign-in still works. */
  private async recheckSignIn(): Promise<void> {
    if (this.view('provider').state !== 'pass' || this.d.overrides?.provider) return;
    const key = this.keyOf('provider');
    const r = await checkGoogleSignIn(this.d.runner);
    if (r.ok || r.reason !== 'signin') return;
    this.store('provider', r, key);
    this.publish();
  }

  /** After a new sign-in, a provider check that failed because of the old one runs again. */
  private async afterSignIn(): Promise<void> {
    if (this.stored('provider')?.reason === 'signin') await this.run(['provider']);
  }

  private soon(task: () => Promise<unknown>): void {
    if (this.stopped) return;
    const p = task()
      .catch((err: unknown) => this.d.log?.('a setup check failed to run', { error: String(err) }))
      .finally(() => this.background.delete(p));
    this.background.add(p);
  }

  /** Waits for the checks that run in the background, for tests. */
  async settled(): Promise<void> {
    while (this.background.size > 0) await Promise.all([...this.background]);
  }

  private publish(): void {
    if (this.stopped) return;
    const s = this.status();
    const now = JSON.stringify([s.complete, s.checks.map((c) => [c.state, c.message, c.running])]);
    if (now === this.lastPublished) return;
    this.lastPublished = now;
    this.d.bus.publish('setup.changed', { complete: s.complete, ready: s.ready });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
  }
}
