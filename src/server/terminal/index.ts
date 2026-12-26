// The browser terminal for sign-in (milestone M21). context.ts builds it once
// with createTerminals(), and app.ts registers terminalRoutes.
import type { Alert } from '../../shared/alerts.js';
import type { Clock } from '../alerts/clock.js';
import type { AuthModule } from '../auth/index.js';
import type { MonitoredRuntime, RuntimeSource } from '../auth/runtime-exec.js';
import type { GhVolumeService } from '../accounts/gh-volumes.js';
import type { AccountsService } from '../accounts/service.js';
import type { VolumeTools } from '../accounts/volume-tools.js';
import type { Instance } from '../config.js';
import type { Docker } from '../runtime/docker.js';
import type { RuntimeRecord } from '../runtime/store.js';
import { DockerEngineTty, type TtyBackend } from './engine.js';
import { TerminalService } from './service.js';
import { TerminalResolver, type TerminalFollowUp, type TerminalRuntime, type TerminalRuntimeSource } from './targets.js';

export { terminalRoutes } from './routes.js';
export { TerminalService } from './service.js';
export type { TtyBackend, TtyExec, TtyExecSpec } from './engine.js';
export type { TerminalRuntime, TerminalRuntimeSource } from './targets.js';

/** Joins the auth monitor's running runtimes with the runtime store's container IDs and users. */
export function terminalRuntimesFrom(monitor: RuntimeSource, records: () => RuntimeRecord[]): TerminalRuntimeSource {
  return {
    list: async () => {
      const running = await monitor.list();
      const recs = records();
      const out: TerminalRuntime[] = [];
      for (const rt of running) {
        const rec = recs.find((r) => r.containerName === rt.id && r.containerId);
        if (!rec?.containerId) continue;
        const volumes: TerminalRuntime['volumes'] = {};
        if (rt.volumes?.gcloud) volumes.gcloud = rt.volumes.gcloud;
        if (rt.volumes?.gh) volumes.gh = rt.volumes.gh;
        if (rt.volumes?.sf) volumes.sf = rt.volumes.sf;
        out.push({ name: rt.id, containerId: rec.containerId, user: rec.remoteUser, cwd: rt.projects[0]?.cwd ?? null, volumes });
      }
      return out;
    },
  };
}

/** The org alias behind a Salesforce sign-in alert. */
export function sfAliasFor(auth: AuthModule, alert: Alert): string | null {
  const outcome = auth.monitor.status().outcomes.find((o) => o.check === 'sf' && o.key === alert.dedupeKey && o.target);
  if (outcome?.target) return outcome.target;
  const m = /^sf org login web --alias (\S+)$/.exec(alert.fixCommand ?? '');
  return m?.[1] ?? null;
}

export interface CreateTerminalsOptions {
  instance: Instance;
  docker: Docker;
  alerts: { get(id: number): Alert | null };
  auth: AuthModule;
  /** The auth monitor's view of the running runtimes. */
  monitorRuntimes: RuntimeSource;
  /** Replaces the runtime list, for tests. */
  runtimes?: TerminalRuntimeSource;
  records: () => RuntimeRecord[];
  accounts: Pick<AccountsService, 'github' | 'check'>;
  ghVolumes: Pick<GhVolumeService, 'checkVolume'>;
  tools: Pick<VolumeTools, 'ensureImage'>;
  gcloudVolume: () => string;
  image: () => string;
  extraLabels?: () => Record<string, string>;
  network?: string | null;
  /** Replaces the Docker Engine API, for tests. */
  backend?: TtyBackend;
  clock: Clock;
  maxOpen?: number;
  idleMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export function createTerminals(o: CreateTerminalsOptions): TerminalService {
  const runtimes = o.runtimes ?? terminalRuntimesFrom(o.monitorRuntimes, o.records);
  const resolver = new TerminalResolver({
    alerts: o.alerts,
    runtimes,
    sfAlias: (alert) => sfAliasFor(o.auth, alert),
    gcloudVolume: o.gcloudVolume,
    github: (id) => o.accounts.github(id),
    ensureImage: () => o.tools.ensureImage(),
    ghVolumeStatus: (account) => o.ghVolumes.checkVolume(account),
    image: o.image,
    imageExists: async () => {
      try {
        return await o.docker.imageExists(o.image());
      } catch {
        return false;
      }
    },
  });

  /** Runs the auth checks in one runtime in the background, so its alerts close when they pass. */
  const recheck = (runtimeId: string) => {
    void o.monitorRuntimes
      .list()
      .then((list: MonitoredRuntime[]) => {
        const rt = list.find((r) => r.id === runtimeId);
        return rt ? o.auth.monitor.checkRuntime(rt) : o.auth.monitor.runAll();
      })
      .catch((err: unknown) => o.log?.('the auth check after a terminal failed', { runtimeId, error: String(err) }));
  };

  const followUp = async (f: TerminalFollowUp): Promise<string | null> => {
    switch (f.kind) {
      case 'google':
        // The same record as "I just signed in", with the terminal as its source (spec section 6.8, item 5).
        o.auth.reminders.recordSignIn(o.clock.now(), 'terminal');
        if (f.runtimeId) recheck(f.runtimeId);
        else void o.auth.monitor.runAll().catch(() => {});
        return 'ACC recorded the Google sign-in time as now. It checks the runtimes again in the background.';
      case 'runtime-check':
        recheck(f.runtimeId);
        return `ACC checks the sign-ins in ${f.runtimeId} again now. The alert closes when the check passes.`;
      case 'gh-volume': {
        const { account } = await o.accounts.check(f.accountId);
        return account.lastCheck?.message ?? `${account.displayName} is not signed in yet. Sign in again to finish.`;
      }
      case 'none':
        return null;
    }
  };

  return new TerminalService({
    resolver,
    backend: o.backend ?? new DockerEngineTty(),
    docker: o.docker,
    instance: o.instance,
    extraLabels: o.extraLabels,
    network: o.network ?? null,
    followUp,
    maxOpen: o.maxOpen,
    idleMs: o.idleMs,
    log: o.log,
  });
}
