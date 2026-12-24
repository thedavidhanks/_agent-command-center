// Browser helpers for the model settings, the GitHub login volumes (milestone
// M18, spec sections 6.10 item 1a, 6.16 item 7, and 6.20 item 10), and
// accounts/identities and the placeholder warning (milestone M23, spec
// section 12, items 70 and 2).
import type {
  GhAccount,
  GhFillPreview,
  GhFillResult,
  GhImageStatus,
  GhVolumesReport,
  IdentitySettingsView,
  ModelSettings,
  ModelSettingsChange,
  ModelSettingsView,
  PlaceholderWarnings,
  ProviderSettingsView,
} from '../shared/accounts';
import type { FieldChange } from '../shared/creation';
import { call } from './phase3-api';

export const modelsApi = {
  get: () => call<ModelSettingsView>('GET', '/api/settings/models'),
  save: (changes: Partial<ModelSettings>) => call<ModelSettingsView & { changes: ModelSettingsChange[] }>('PUT', '/api/settings/models', changes),
};

export const accountsApi = {
  get: () => call<IdentitySettingsView>('GET', '/api/settings/accounts'),
  saveIdentity: (account: 'personal' | 'work', patch: { login?: string; name?: string; email?: string }) =>
    call<IdentitySettingsView & { changes: FieldChange[] }>('PUT', `/api/settings/accounts/${account}`, patch),
  saveOwnerMap: (map: Record<string, 'personal' | 'work'>) => call<IdentitySettingsView>('PUT', '/api/settings/accounts/owner-map', map),
  placeholders: () => call<PlaceholderWarnings>('GET', '/api/settings/placeholders'),
};

export const providerApi = {
  get: () => call<ProviderSettingsView>('GET', '/api/settings/provider'),
  save: (projectId: string, region: string) =>
    call<ProviderSettingsView & { changes: FieldChange[] }>('PUT', '/api/settings/provider', { kind: 'vertex', projectId, region }),
};

export const ghVolumesApi = {
  report: () => call<{ report: GhVolumesReport }>('GET', '/api/settings/github/volumes').then((r) => r.report),
  check: () => call<{ report: GhVolumesReport }>('POST', '/api/settings/github/volumes/check').then((r) => r.report),
  buildImage: () => call<{ image: GhImageStatus }>('POST', '/api/settings/github/volumes/image').then((r) => r.image),
  preview: (account: GhAccount) => call<{ preview: GhFillPreview }>('POST', `/api/settings/github/volumes/${account}/preview`).then((r) => r.preview),
  fill: (account: GhAccount, planKey: string) =>
    call<{ result: GhFillResult; preview: GhFillPreview }>('POST', `/api/settings/github/volumes/${account}/fill`, { planKey }),
};
