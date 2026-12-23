// Browser helpers for the Phase 6 routes (milestone M16, spec section 6.20,
// items 1 and 12 to 32). The server side is milestone M14.
//
// 1. `usageApi` reads the helper and task usage records.
// 2. `trialsApi` calls the advisor, the suggestions, the trials, Apply, the
//    adopted agents, and the trial settings.
//
// docs/build/DEVELOPING.md lists every route. A failed call raises HttpError,
// which keeps the status and the body. A 409 from confirm carries the new
// estimate, and a 409 from Apply carries the new preview.
import type {
  AdoptedAgent,
  AdoptionDestination,
  AdoptionPreview,
  AdvisorStatus,
  AgentDefinitionInput,
  AgentSuggestion,
  CaseCandidate,
  HelperGroup,
  HelperRecord,
  TaskRecord,
  Trial,
  TrialEstimate,
  TrialSettingsValue,
} from '../shared/trials';
import { call } from './phase3-api';

function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

export const usageApi = {
  groups: (projectId?: number | null) => call<{ groups: HelperGroup[] }>('GET', `/api/usage/groups${query({ projectId })}`).then((r) => r.groups),
  tasks: (projectId?: number | null, limit = 50) => call<{ records: TaskRecord[] }>('GET', `/api/usage/tasks${query({ projectId, limit })}`).then((r) => r.records),
  helpers: (filter: { projectId?: number | null; agentType?: string | null; model?: string | null; limit?: number } = {}) =>
    call<{ records: HelperRecord[] }>('GET', `/api/usage/helpers${query({ ...filter, limit: filter.limit ?? 100 })}`).then((r) => r.records),
};

export interface TrialCaseInput {
  usageRecordId: number;
  prompt?: string | null;
}

export interface TrialDraftInput {
  suggestionId?: number | null;
  definition?: AgentDefinitionInput | null;
  models?: string[] | null;
  compareToday?: boolean | null;
  cases: TrialCaseInput[];
}

export interface AdoptionInput {
  destination: AdoptionDestination;
  projectId?: number | null;
  pluginRef?: string | null;
  model?: string | null;
}

export const trialsApi = {
  advisor: () => call<AdvisorStatus>('GET', '/api/advisor'),
  /** Answers 202 at once. The advisor's result arrives with the advisor.finished event. */
  runAdvisor: () => call<{ runId: number }>('POST', '/api/advisor/run'),

  suggestions: (statuses: string[] = ['open', 'dismissed', 'applied']) =>
    call<{ suggestions: AgentSuggestion[] }>('GET', `/api/suggestions?status=${statuses.join(',')}`).then((r) => r.suggestions),
  suggestion: (id: number) => call<{ suggestion: AgentSuggestion; trials: Trial[] }>('GET', `/api/suggestions/${id}`),
  dismiss: (id: number, reason: string | null) =>
    call<{ suggestion: AgentSuggestion }>('POST', `/api/suggestions/${id}/dismiss`, reason ? { reason } : {}).then((r) => r.suggestion),
  reopen: (id: number) => call<{ suggestion: AgentSuggestion }>('POST', `/api/suggestions/${id}/reopen`).then((r) => r.suggestion),
  suggestionCases: (id: number) => call<{ candidates: CaseCandidate[] }>('GET', `/api/suggestions/${id}/cases`).then((r) => r.candidates),
  previewApply: (id: number, input: AdoptionInput) => call<AdoptionPreview>('POST', `/api/suggestions/${id}/apply/preview`, input),
  /** The plan key names the preview that Dave saw. A changed plan answers 409 with the new preview. */
  apply: (id: number, input: AdoptionInput, planKey: string) =>
    call<{ adoption: AdoptedAgent; preview: AdoptionPreview }>('POST', `/api/suggestions/${id}/apply`, { ...input, planKey }),

  trials: (filter: { suggestionId?: number | null; limit?: number } = {}) =>
    call<{ trials: Trial[] }>('GET', `/api/trials${query({ suggestionId: filter.suggestionId, limit: filter.limit })}`).then((r) => r.trials),
  candidates: (filter: { agentType?: string | null; model?: string | null; projectId?: number | null; limit?: number } = {}) =>
    call<{ candidates: CaseCandidate[] }>('GET', `/api/trials/candidates${query({ ...filter, limit: filter.limit ?? 100 })}`).then((r) => r.candidates),
  create: (input: TrialDraftInput) => call<{ trial: Trial }>('POST', '/api/trials', input).then((r) => r.trial),
  trial: (id: number) => call<{ trial: Trial }>('GET', `/api/trials/${id}`).then((r) => r.trial),
  update: (id: number, input: Omit<TrialDraftInput, 'suggestionId' | 'cases'> & { cases?: TrialCaseInput[] }) =>
    call<{ trial: Trial }>('PATCH', `/api/trials/${id}`, input).then((r) => r.trial),
  remove: (id: number) => call<null>('DELETE', `/api/trials/${id}`),
  estimate: (id: number) => call<{ estimate: TrialEstimate }>('POST', `/api/trials/${id}/estimate`).then((r) => r.estimate),
  /** Sends the estimate's plan key. A stale key answers 409 with `{ error, estimate }`, and nothing runs. */
  confirm: (id: number, planKey: string) => call<{ trial: Trial }>('POST', `/api/trials/${id}/confirm`, { planKey }).then((r) => r.trial),
  stop: (id: number) => call<{ trial: Trial }>('POST', `/api/trials/${id}/stop`).then((r) => r.trial),

  adoptions: () => call<{ adoptions: AdoptedAgent[] }>('GET', '/api/adoptions').then((r) => r.adoptions),

  settings: () => call<{ settings: TrialSettingsValue }>('GET', '/api/settings/trials').then((r) => r.settings),
  saveSettings: (patch: Partial<TrialSettingsValue>) => call<{ settings: TrialSettingsValue }>('PUT', '/api/settings/trials', patch).then((r) => r.settings),
};
