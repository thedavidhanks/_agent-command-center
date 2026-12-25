// Types that the setup module's parts share (Phase 8 spec, sections 3 and 4).
import type { AccountPrefill, AccountView } from '../../shared/account-model.js';

/** What one readiness check found. */
export interface CheckResult {
  ok: boolean;
  /** Full sentences for Dave. They never hold a secret. */
  message: string;
  /** How Dave fixes a failure. */
  fix?: string | null;
  /** Set when the Google sign-in caused the failure, so a new sign-in runs the check again. */
  reason?: 'signin';
}

/** A result in the settings table. */
export interface StoredCheck extends CheckResult {
  checkedAt: string;
  /** A hash of the values that the result depends on. A result with another key no longer counts. */
  key?: string;
}

/**
 * What the setup module needs from the accounts module. The accounts service
 * implements it, and context.ts connects the two.
 */
export interface SetupAccounts {
  /** Every version-control account, with its last check. */
  vcAccounts(): AccountView[];
  /** The account forms that the private defaults file pre-fills, without the accounts that exist. */
  prefills(): AccountPrefill[];
  /**
   * Runs one account's own check and stores its result. The version-control
   * check calls it for accounts that have not passed, such as accounts that
   * the migration just made. Without it, only stored results count.
   */
  checkAccount?(id: string): Promise<unknown>;
}

export const noAccounts: SetupAccounts = { vcAccounts: () => [], prefills: () => [] };
