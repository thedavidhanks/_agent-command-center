// The sign-in module: settings, the auth monitor, and the scheduled reminders
// (spec section 6.8). context.ts builds it once.
import type { EventBus } from '../../shared/events.js';
import type { AlertService } from '../alerts/alert-service.js';
import { systemClock, type Clock } from '../alerts/clock.js';
import { AccountsStore } from '../accounts/store.js';
import type { Db } from '../db/index.js';
import type { ProjectsStore } from '../projects-store.js';
import { AuthMonitor } from './monitor.js';
import { ReminderScheduler } from './reminders.js';
import type { RuntimeExec, RuntimeSource } from './runtime-exec.js';
import { SigninSettings } from './signin-settings.js';

export interface AuthModule {
  settings: SigninSettings;
  monitor: AuthMonitor;
  reminders: ReminderScheduler;
  /** Checks one runtime now when the monitor knows it. Errors are logged, not thrown. */
  checkRuntimeSoon(runtimeId: string | null | undefined): void;
  /** Starts the 15-minute auth checks and the reminder ticks. */
  start(): void;
  stop(): void;
}

export interface AuthModuleDeps {
  db: Db;
  bus: EventBus;
  alerts: AlertService;
  store?: ProjectsStore;
  clock?: Clock;
  exec?: RuntimeExec;
  runtimes?: RuntimeSource;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export function createAuthModule(deps: AuthModuleDeps): AuthModule {
  const clock = deps.clock ?? systemClock;
  const log = deps.log ?? (() => {});
  const settings = new SigninSettings(deps.db);
  const reminders = new ReminderScheduler({ settings, alerts: deps.alerts, bus: deps.bus, clock, log });
  const accounts = new AccountsStore(deps.db);
  const monitor = new AuthMonitor({
    alerts: deps.alerts,
    exec: deps.exec,
    runtimes: deps.runtimes,
    clock,
    log,
    project: (id) => {
      const p = deps.store?.get(id);
      return p ? { containerPath: p.containerPath, gitRemote: p.gitRemote, usesGitHub: !p.accountProblem && accounts.vc(p.vcAccountId)?.kind === 'github' } : null;
    },
    onGoogleSignIn: (at) => reminders.recordSignIn(at, 'auth_check'),
    lastGoogleSignIn: () => {
      const last = settings.lastSignInAt();
      return last ? new Date(last) : null;
    },
  });

  return {
    settings,
    monitor,
    reminders,
    checkRuntimeSoon(runtimeId) {
      if (!runtimeId) return;
      const rt = monitor.knownRuntime(runtimeId);
      if (!rt) return;
      monitor.checkRuntime(rt).catch((err: unknown) => log('auth check failed', { runtimeId, error: String(err) }));
    },
    start() {
      monitor.start(() => settings.get().checkIntervalMinutes);
      reminders.start();
    },
    stop() {
      monitor.stop();
      reminders.stop();
    },
  };
}

export type { CheckOutcome, MonitorStatus } from './monitor.js';
export type { ExecOptions, ExecResult, MonitoredRuntime, RuntimeExec, RuntimeProject, RuntimeSource } from './runtime-exec.js';
export type { SigninSettingsValues } from './signin-settings.js';
