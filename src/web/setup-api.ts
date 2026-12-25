// Browser helpers for the first-run setup routes (Phase 8 spec section 4).
import type { OptionalItem, ReadinessCheckId, SetupStatus } from '../shared/setup';
import { call } from './phase3-api';

export const setupApi = {
  status: () => call<SetupStatus>('GET', '/api/setup/status'),
  /** Runs the named checks, or all of them, and returns the new status. */
  check: (checks?: readonly ReadinessCheckId[]) => call<SetupStatus>('POST', '/api/setup/check', checks ? { checks } : {}),
  skip: (item: OptionalItem, skipped: boolean) => call<SetupStatus>('POST', '/api/setup/skip', { item, skipped }),
  complete: () => call<SetupStatus>('POST', '/api/setup/complete', {}),
};
