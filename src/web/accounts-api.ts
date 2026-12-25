// Browser helpers for the model settings (milestone M18, spec section 6.20
// item 10), the default model provider (spec section 6.14), and the accounts
// (Phase 8 spec section 5). A token travels only in a save request and never
// comes back.
import type {
  AccountFillPreview,
  AccountInput,
  AccountPatch,
  AccountRemovalPreview,
  AccountResult,
  AccountView,
  OwnerMap,
  RemoteAccountMatch,
} from '../shared/account-model';
import type { ModelSettings, ModelSettingsChange, ModelSettingsView, ProviderSettingsView } from '../shared/accounts';
import type { FieldChange, HostKeyCheckResult, NasKeyStatus } from '../shared/creation';
import type { Project } from '../shared/types';
import { call } from './phase3-api';

export const modelsApi = {
  get: () => call<ModelSettingsView>('GET', '/api/settings/models'),
  save: (changes: Partial<ModelSettings>) => call<ModelSettingsView & { changes: ModelSettingsChange[] }>('PUT', '/api/settings/models', changes),
};

export const providerApi = {
  get: () => call<ProviderSettingsView>('GET', '/api/settings/provider'),
  save: (projectId: string, region: string) =>
    call<ProviderSettingsView & { changes: FieldChange[] }>('PUT', '/api/settings/provider', { kind: 'vertex', projectId, region }),
};

const one = (id: string) => `/api/accounts/${encodeURIComponent(id)}`;

export const accountsApi = {
  list: () => call<{ accounts: AccountView[] }>('GET', '/api/accounts').then((r) => r.accounts),
  create: (input: AccountInput) => call<AccountResult>('POST', '/api/accounts', input),
  update: (id: string, patch: AccountPatch) => call<AccountResult>('PATCH', one(id), patch),
  check: (id: string) => call<AccountResult>('POST', `${one(id)}/check`),
  removal: (id: string) => call<AccountRemovalPreview>('GET', `${one(id)}/removal`),
  remove: (id: string, planKey: string) => call<unknown>('DELETE', one(id), { planKey }),
  fillPreview: (id: string) => call<AccountFillPreview>('GET', `${one(id)}/fill`),
  fill: (id: string, planKey: string) => call<AccountResult>('POST', `${one(id)}/fill`, { planKey }),
  nasKey: (id: string) => call<NasKeyStatus>('GET', `${one(id)}/nas-key`),
  generateNasKey: (id: string, replace: boolean) => call<NasKeyStatus>('POST', `${one(id)}/nas-key`, { replace }),
  /** Reads the NAS's current host key and compares it with the trusted one. It never trusts a key. */
  hostKey: (id: string) => call<HostKeyCheckResult>('GET', `${one(id)}/host-key`),
  /** Trusts the key with this fingerprint, which must be the one that Dave saw. */
  trustHostKey: (id: string, fingerprint: string) => call<HostKeyCheckResult>('POST', `${one(id)}/host-key`, { fingerprint }),
  /** Forgets the trusted key. ACC then refuses to sign in to the NAS until Dave trusts a key again. */
  forgetHostKey: (id: string) => call<AccountResult>('DELETE', `${one(id)}/host-key`),
  /** Which account a git URL points to. */
  match: (remote: string) => call<RemoteAccountMatch>('POST', '/api/remote-account', { remote }),
  ownerMap: () => call<{ ownerMap: OwnerMap }>('GET', '/api/accounts/owner-map').then((r) => r.ownerMap),
  saveOwnerMap: (ownerMap: OwnerMap) => call<{ ownerMap: OwnerMap }>('PUT', '/api/accounts/owner-map', { ownerMap }).then((r) => r.ownerMap),
  setForProject: (projectId: number, patch: { vcAccountId?: string | null; asanaAccountId?: string | null }) =>
    call<{ project: Project }>('PUT', `/api/projects/${projectId}/accounts`, patch).then((r) => r.project),
};
