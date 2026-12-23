// Browser calls for the milestone M17 parts: the ACC container preview, the
// definition picker, the effective setup, the project description edit, and
// the model choices for a task pin. A failed call raises phase3-api's
// HttpError, so a 409 keeps its fresh preview.
import type { EffectiveSetupResult } from '../shared/effective-setup';
import type { AccAddon, AccSwitchPreview, AccTemplate, DefinitionPlan, RuntimeStatus } from '../shared/runtime';
import type { Project } from '../shared/types';
import type { ModelChoice } from './lib/runtime-logic';
import { call } from './phase3-api';

export const runtimeApi = {
  accPreview: (projectId: number) => call<{ preview: AccSwitchPreview }>('GET', `/api/projects/${projectId}/runtime/acc-preview`).then((r) => r.preview),
  previewDefinition: (projectId: number, template: AccTemplate | null, addons: AccAddon[]) =>
    call<{ written: boolean; preview: DefinitionPlan; status: RuntimeStatus }>('PUT', `/api/projects/${projectId}/runtime/definition`, { template, addons }),
  confirmDefinition: (projectId: number, template: AccTemplate | null, addons: AccAddon[], planKey: string) =>
    call<{ written: boolean; preview: DefinitionPlan; status: RuntimeStatus }>('PUT', `/api/projects/${projectId}/runtime/definition`, {
      template,
      addons,
      confirm: true,
      planKey,
    }),
  effectiveSetup: (projectId: number) => call<{ result: EffectiveSetupResult }>('GET', `/api/projects/${projectId}/settings/effective`).then((r) => r.result),
  patchProject: (projectId: number, patch: { description?: string; keywords?: string[]; descriptionLocked?: boolean }) =>
    call<{ project: Project }>('PATCH', `/api/projects/${projectId}`, patch).then((r) => r.project),
  modelChoices: () => call<{ choices: ModelChoice[] }>('GET', '/api/model-choices').then((r) => r.choices),
};
