// Browser helpers for the Phase 3 API: the catalog and permission bundles
// (spec section 6.12, items 1 to 3), project creation (section 6.11), project
// settings (section 6.12, items 4 and 5), and the read-only Asana task list
// (section 6.13, item 1.2). accounts-api.ts holds the account routes.
import type { AsanaTaskList } from '../shared/asana';
import type { CatalogItem, CatalogScanResult, PermissionBundle, ReviewState, RuleProblem } from '../shared/catalog';
import type {
  CreationForm,
  CreationPreview,
  CreationResult,
  FieldChange,
  ProductionTarget,
  ProjectPermissionRule,
  ProjectRule,
  ProjectSettingsView,
  SettingsChangePreview,
  SettingsFileChange,
} from '../shared/creation';

/** A failed call. It keeps the HTTP status and the body, such as the fresh preview that a 409 carries. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = 'HttpError';
  }

  /** The `preview` field of the body, when the server sent one. */
  preview<T>(): T | null {
    const p = this.body?.preview ?? (this.body?.details as { preview?: unknown } | undefined)?.preview;
    return (p as T | undefined) ?? null;
  }
}

/** Calls the API with an optional JSON body. A failed call raises HttpError. The M15 clients share it. */
export async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as (T & Record<string, unknown>) | null;
  if (!res.ok) {
    const text = typeof data?.error === 'string' ? data.error : `${method} ${url} failed with ${res.status}.`;
    throw new HttpError(text, res.status, data);
  }
  return data as T;
}

export interface BundleDraft {
  name: string;
  description: string | null;
  allow: string[];
  deny: string[];
}

export interface RuleCheck {
  problems: RuleProblem[];
  warnings: RuleProblem[];
  normalized: { allow: string[]; deny: string[] };
}

export interface ProviderInput {
  kind: 'own' | 'default' | 'vertex';
  projectId?: string | null;
  region?: string | null;
  model?: string | null;
}

/** Mirrors ProjectAgent in src/server/review/project-agents.ts (spec section 6.19, item 13.3). */
export interface AccProjectAgent {
  id: number;
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  model: string | null;
  source: 'dave' | 'finding' | 'suggestion';
  enabled: boolean;
  updatedAt: string;
}

const base = (id: number) => `/api/projects/${id}/settings`;

export const catalogApi = {
  list: (includeMissing = false) =>
    call<{ items: CatalogItem[]; lastScan: CatalogScanResult | null }>('GET', `/api/catalog${includeMissing ? '?includeMissing=1' : ''}`),
  scan: () => call<{ result: CatalogScanResult }>('POST', '/api/catalog/scan').then((r) => r.result),
  review: (id: number, state: ReviewState) => call<{ item: CatalogItem }>('PUT', `/api/catalog/${id}/review`, { state }).then((r) => r.item),
  bundles: () => call<{ bundles: PermissionBundle[] }>('GET', '/api/bundles').then((r) => r.bundles),
  createBundle: (b: BundleDraft) => call<{ bundle: PermissionBundle }>('POST', '/api/bundles', b).then((r) => r.bundle),
  updateBundle: (id: number, b: Partial<BundleDraft>) => call<{ bundle: PermissionBundle }>('PATCH', `/api/bundles/${id}`, b).then((r) => r.bundle),
  deleteBundle: (id: number) => call<{ deleted: boolean }>('DELETE', `/api/bundles/${id}`),
  validate: (allow: string[], deny: string[]) => call<RuleCheck>('POST', '/api/bundles/validate', { allow, deny }),
};

export const creationApi = {
  preview: (form: CreationForm) => call<{ preview: CreationPreview }>('POST', '/api/creation/preview', form).then((r) => r.preview),
  create: (form: CreationForm, planKey: string, confirmGitHubRepo: string | null, confirmBitbucketRepo: string | null = null) =>
    call<{ result: CreationResult; preview: CreationPreview }>('POST', '/api/creation', { ...form, planKey, confirmGitHubRepo, confirmBitbucketRepo }),
};

export const asanaApi = {
  projectTasks: (projectId: number) => call<AsanaTaskList>('GET', `/api/projects/${projectId}/asana/tasks`),
};

export const settingsApi = {
  view: (id: number) => call<{ settings: ProjectSettingsView }>('GET', base(id)).then((r) => r.settings),
  preview: (id: number, change: SettingsFileChange) =>
    call<{ preview: SettingsChangePreview }>('POST', `${base(id)}/preview`, change).then((r) => r.preview),
  apply: (id: number, change: SettingsFileChange, planKey: string) =>
    call<{ preview: SettingsChangePreview; written: string[] }>('POST', `${base(id)}/apply`, { ...change, planKey }),
  agents: (id: number) => call<{ agents: AccProjectAgent[] }>('GET', `${base(id)}/agents`).then((r) => r.agents),
  setPhoneAlerts: (id: number, enabled: boolean) =>
    call<{ phoneAlertsEnabled: boolean; changes: FieldChange[] }>('PUT', `${base(id)}/phone-alerts`, { enabled }),
  setProvider: (id: number, provider: ProviderInput) => call<{ changes: FieldChange[] }>('PUT', `${base(id)}/provider`, { provider }),
  setLeadModel: (id: number, leadModel: string | null) =>
    call<{ leadModel: string | null; changes: FieldChange[] }>('PUT', `${base(id)}/lead-model`, { leadModel }),
  setTargets: (id: number, targets: ProductionTarget[]) =>
    call<{ productionTargets: ProductionTarget[]; changes: FieldChange[] }>('PUT', `${base(id)}/production-targets`, { targets }),
  addRule: (id: number, text: string) => call<{ rule: ProjectRule; changes: FieldChange[] }>('POST', `${base(id)}/rules`, { text }),
  updateRule: (id: number, ruleId: number, patch: { text?: string; enabled?: boolean }) =>
    call<{ rule: ProjectRule; changes: FieldChange[] }>('PATCH', `${base(id)}/rules/${ruleId}`, patch),
  deleteRule: (id: number, ruleId: number) => call<{ changes: FieldChange[] }>('DELETE', `${base(id)}/rules/${ruleId}`),
  addPermissionRule: (id: number, behavior: 'allow' | 'deny', rule: string) =>
    call<{ rule: ProjectPermissionRule; changes: FieldChange[] }>('POST', `${base(id)}/permission-rules`, { behavior, rule }),
  deletePermissionRule: (id: number, ruleId: number) => call<{ changes: FieldChange[] }>('DELETE', `${base(id)}/permission-rules/${ruleId}`),
};
