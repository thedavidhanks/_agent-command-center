// Browser helpers for adding and removing projects (milestone M19) and for
// the phone push settings (milestone M25).
import type {
  AccountRepoList,
  AddCloneInput,
  AddClonePreview,
  AddCloneResult,
  AddFolderInput,
  AddFolderPreview,
  AddFolderResult,
  AddProjectStatus,
  RemoveProjectPreview,
} from '../shared/add-project';
import type { PushSettingsInput, PushStatus, PushTestResult } from '../shared/push';
import { call } from './phase3-api';

export const addApi = {
  status: () => call<{ status: AddProjectStatus }>('GET', '/api/projects/add/status').then((r) => r.status),
  repos: (accountId: string) => call<{ list: AccountRepoList }>('GET', `/api/projects/add/repos?accountId=${encodeURIComponent(accountId)}`).then((r) => r.list),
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

export const pushApi = {
  get: () => call<{ settings: PushStatus }>('GET', '/api/settings/push').then((r) => r.settings),
  save: (input: PushSettingsInput) => call<{ settings: PushStatus }>('PUT', '/api/settings/push', input).then((r) => r.settings),
  remove: () => call<{ removed: boolean }>('DELETE', '/api/settings/push'),
  test: () => call<{ result: PushTestResult }>('POST', '/api/settings/push/test').then((r) => r.result),
};
