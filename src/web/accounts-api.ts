// Browser helpers for the model settings and the GitHub login volumes
// (milestone M18, spec sections 6.10 item 1a, 6.16 item 7, and 6.20 item 10).
import type { GhAccount, GhFillPreview, GhFillResult, GhImageStatus, GhVolumesReport, ModelSettings, ModelSettingsChange, ModelSettingsView } from '../shared/accounts';
import { call } from './phase3-api';

export const modelsApi = {
  get: () => call<ModelSettingsView>('GET', '/api/settings/models'),
  save: (changes: Partial<ModelSettings>) => call<ModelSettingsView & { changes: ModelSettingsChange[] }>('PUT', '/api/settings/models', changes),
};

export const ghVolumesApi = {
  report: () => call<{ report: GhVolumesReport }>('GET', '/api/settings/github/volumes').then((r) => r.report),
  check: () => call<{ report: GhVolumesReport }>('POST', '/api/settings/github/volumes/check').then((r) => r.report),
  buildImage: () => call<{ image: GhImageStatus }>('POST', '/api/settings/github/volumes/image').then((r) => r.image),
  preview: (account: GhAccount) => call<{ preview: GhFillPreview }>('POST', `/api/settings/github/volumes/${account}/preview`).then((r) => r.preview),
  fill: (account: GhAccount, planKey: string) =>
    call<{ result: GhFillResult; preview: GhFillPreview }>('POST', `/api/settings/github/volumes/${account}/fill`, { planKey }),
};
