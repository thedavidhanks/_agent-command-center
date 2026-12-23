// Browser helpers for adding and removing projects (milestone M19) and for
// the Bitbucket settings. A Bitbucket token travels only in the save request
// and never comes back.
import type {
  AddCloneInput,
  AddClonePreview,
  AddCloneResult,
  AddFolderInput,
  AddFolderPreview,
  AddFolderResult,
  AddProjectStatus,
  RemoveProjectPreview,
} from '../shared/add-project';
import type {
  BitbucketFillPreview,
  BitbucketFillResult,
  BitbucketImageStatus,
  BitbucketSettingsInput,
  BitbucketStatus,
  BitbucketTestResult,
  BitbucketVolumeReport,
} from '../shared/bitbucket';
import type { PushSettingsInput, PushStatus, PushTestResult } from '../shared/push';
import { call } from './phase3-api';

export const addApi = {
  status: () => call<{ status: AddProjectStatus }>('GET', '/api/projects/add/status').then((r) => r.status),
  previewFolder: (input: AddFolderInput) => call<{ preview: AddFolderPreview }>('POST', '/api/projects/add/folder/preview', input).then((r) => r.preview),
  addFolder: (input: AddFolderInput, planKey: string) =>
    call<{ result: AddFolderResult }>('POST', '/api/projects/add/folder', { ...input, planKey }).then((r) => r.result),
  previewClone: (input: AddCloneInput) => call<{ preview: AddClonePreview }>('POST', '/api/projects/add/clone/preview', input).then((r) => r.preview),
  clone: (input: AddCloneInput, planKey: string) => call<{ result: AddCloneResult }>('POST', '/api/projects/add/clone', { ...input, planKey }).then((r) => r.result),
  previewRemove: (projectId: number, deleteVolume: boolean) =>
    call<{ preview: RemoveProjectPreview }>('POST', `/api/projects/${projectId}/remove/preview`, { deleteVolume }).then((r) => r.preview),
  remove: (projectId: number, deleteVolume: boolean, planKey: string, confirmVolume: string | null) =>
    call<{ preview: RemoveProjectPreview; messages: string[] }>('POST', `/api/projects/${projectId}/remove`, { deleteVolume, planKey, confirmVolume }),
};

export const bitbucketApi = {
  get: () => call<{ settings: BitbucketStatus }>('GET', '/api/settings/bitbucket').then((r) => r.settings),
  save: (input: BitbucketSettingsInput) => call<{ settings: BitbucketStatus }>('PUT', '/api/settings/bitbucket', input).then((r) => r.settings),
  remove: () => call<{ removed: boolean }>('DELETE', '/api/settings/bitbucket'),
  test: () => call<{ result: BitbucketTestResult }>('POST', '/api/settings/bitbucket/test').then((r) => r.result),
};

/** The shared bitbucket-config volume that the "Bitbucket login" add-on mounts (milestone M24). */
export const bitbucketVolumeApi = {
  report: () => call<{ report: BitbucketVolumeReport }>('GET', '/api/settings/bitbucket/volume').then((r) => r.report),
  check: () => call<{ report: BitbucketVolumeReport }>('POST', '/api/settings/bitbucket/volume/check').then((r) => r.report),
  buildImage: () => call<{ image: BitbucketImageStatus }>('POST', '/api/settings/bitbucket/volume/image').then((r) => r.image),
  preview: () => call<{ preview: BitbucketFillPreview }>('POST', '/api/settings/bitbucket/volume/preview').then((r) => r.preview),
  fill: (planKey: string) => call<{ result: BitbucketFillResult; preview: BitbucketFillPreview }>('POST', '/api/settings/bitbucket/volume/fill', { planKey }),
};

export const pushApi = {
  get: () => call<{ settings: PushStatus }>('GET', '/api/settings/push').then((r) => r.settings),
  save: (input: PushSettingsInput) => call<{ settings: PushStatus }>('PUT', '/api/settings/push', input).then((r) => r.settings),
  remove: () => call<{ removed: boolean }>('DELETE', '/api/settings/push'),
  test: () => call<{ result: PushTestResult }>('POST', '/api/settings/push/test').then((r) => r.result),
};
