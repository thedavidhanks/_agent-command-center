// Types of the first-run setup screen and its readiness checks (Phase 8 spec,
// sections 3 and 4). No type here ever holds a secret.
import type { AccountPrefill } from './account-model.js';

/** The required checks, in the order that the setup screen shows them. */
export const READINESS_CHECKS = ['docker', 'runner-image', 'host-path', 'workspace', 'claude-binaries', 'provider', 'version-control'] as const;
export type ReadinessCheckId = (typeof READINESS_CHECKS)[number];

/** The checks of step 0, which run without any input. */
export const SYSTEM_CHECKS: readonly ReadinessCheckId[] = ['docker', 'runner-image', 'host-path', 'workspace', 'claude-binaries'];

export interface ReadinessCheck {
  id: ReadinessCheckId;
  title: string;
  state: 'pass' | 'fail' | 'unchecked';
  /** A full sentence: what passed, or why it failed. */
  message: string;
  /** How Dave fixes a failure. Null unless the state is fail. */
  fix: string | null;
  checkedAt: string | null;
  /** True while the check, or the image build that it started, is in progress. */
  running?: boolean;
}

export type SetupStepId = 'system' | 'provider' | 'version-control' | 'optional' | 'first-project';

/** GET /api/setup/status. It returns stored results and never starts a check. */
export interface SetupStatus {
  /** The stored setup-complete flag. */
  complete: boolean;
  /** True when every required check passes. */
  ready: boolean;
  checks: ReadinessCheck[];
  /** The optional items that Dave skipped, so the progress list can show them. */
  skipped: OptionalItem[];
  prefill: SetupPrefill;
}

export const OPTIONAL_ITEMS = ['more-accounts', 'asana', 'phone-alerts', 'owner-map'] as const;
export type OptionalItem = (typeof OPTIONAL_ITEMS)[number];

/** Values that ACC shows in the forms but has not saved. */
export interface SetupPrefill {
  /** Null once Dave has saved a provider, or when no source names a real project ID. */
  provider: { projectId: string; region: string; source: 'private-defaults' | 'acc-environment' } | null;
  /** Entries whose account does not exist yet. */
  accounts: AccountPrefill[];
}

/** The 409 body of a route that readiness blocks (Phase 8 spec section 4.1, item 3). */
export interface NotReadyBody {
  error: string;
  code: 'setup-not-ready';
  failing: ReadinessCheck[];
}
