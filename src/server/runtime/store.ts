// Reads and writes runtime state (migration 002) and the runtime columns of
// the projects table (migration 001).
import type { AccAddon, AccTemplate, CapabilityResult, RuntimeArch, RuntimeKind, RuntimeLibc, RuntimeState } from '../../shared/runtime.js';
import { ACC_ADDONS, ACC_TEMPLATES } from '../../shared/runtime.js';
import type { Db } from '../db/index.js';

export interface RuntimeRecord {
  projectId: number;
  kind: RuntimeKind | null;
  state: RuntimeState;
  containerId: string | null;
  containerName: string | null;
  remoteUser: string | null;
  remoteHome: string | null;
  workspaceFolder: string | null;
  projectFolder: string | null;
  arch: RuntimeArch | null;
  libc: RuntimeLibc | null;
  gitVersion: string | null;
  accStartedAt: string | null;
  configHash: string | null;
  capability: CapabilityResult | null;
  capabilityContainerId: string | null;
  recommended: RuntimeKind | null;
  lastError: string | null;
  hint: string | null;
  startedAt: string | null;
  lastActivityAt: string | null;
  updatedAt: string;
}

interface Row {
  project_id: number;
  kind: RuntimeKind | null;
  state: RuntimeState;
  container_id: string | null;
  container_name: string | null;
  remote_user: string | null;
  remote_home: string | null;
  workspace_folder: string | null;
  project_folder: string | null;
  arch: RuntimeArch | null;
  libc: RuntimeLibc | null;
  git_version: string | null;
  acc_started_at: string | null;
  config_hash: string | null;
  capability_json: string | null;
  capability_container_id: string | null;
  recommended: RuntimeKind | null;
  last_error: string | null;
  hint: string | null;
  started_at: string | null;
  last_activity_at: string | null;
  updated_at: string;
}

const COLUMNS: Record<Exclude<keyof RuntimeRecord, 'projectId' | 'updatedAt'>, string> = {
  kind: 'kind',
  state: 'state',
  containerId: 'container_id',
  containerName: 'container_name',
  remoteUser: 'remote_user',
  remoteHome: 'remote_home',
  workspaceFolder: 'workspace_folder',
  projectFolder: 'project_folder',
  arch: 'arch',
  libc: 'libc',
  gitVersion: 'git_version',
  accStartedAt: 'acc_started_at',
  configHash: 'config_hash',
  capability: 'capability_json',
  capabilityContainerId: 'capability_container_id',
  recommended: 'recommended',
  lastError: 'last_error',
  hint: 'hint',
  startedAt: 'started_at',
  lastActivityAt: 'last_activity_at',
};

function toRecord(r: Row): RuntimeRecord {
  let capability: CapabilityResult | null = null;
  if (r.capability_json) {
    try {
      capability = JSON.parse(r.capability_json) as CapabilityResult;
    } catch {
      capability = null;
    }
  }
  return {
    projectId: r.project_id,
    kind: r.kind,
    state: r.state,
    containerId: r.container_id,
    containerName: r.container_name,
    remoteUser: r.remote_user,
    remoteHome: r.remote_home,
    workspaceFolder: r.workspace_folder,
    projectFolder: r.project_folder,
    arch: r.arch,
    libc: r.libc,
    gitVersion: r.git_version,
    accStartedAt: r.acc_started_at,
    configHash: r.config_hash,
    capability,
    capabilityContainerId: r.capability_container_id,
    recommended: r.recommended,
    lastError: r.last_error,
    hint: r.hint,
    startedAt: r.started_at,
    lastActivityAt: r.last_activity_at,
    updatedAt: r.updated_at,
  };
}

export interface ProjectRuntimeSettings {
  runtime: RuntimeKind | null;
  template: AccTemplate | null;
  addons: AccAddon[];
  choicePending: boolean;
  providerJson: string | null;
}

export class RuntimeStore {
  constructor(private readonly db: Db) {}

  get(projectId: number): RuntimeRecord | null {
    const row = this.db.prepare('SELECT * FROM project_runtimes WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  list(): RuntimeRecord[] {
    return (this.db.prepare('SELECT * FROM project_runtimes').all() as Row[]).map(toRecord);
  }

  /** Inserts or updates the given fields. Fields left out keep their values. */
  update(projectId: number, patch: Partial<Omit<RuntimeRecord, 'projectId' | 'updatedAt'>>): RuntimeRecord {
    const now = new Date().toISOString();
    this.db.prepare('INSERT OR IGNORE INTO project_runtimes (project_id, updated_at) VALUES (?, ?)').run(projectId, now);
    const sets: string[] = ['updated_at = @updated_at'];
    const params: Record<string, unknown> = { project_id: projectId, updated_at: now };
    for (const [key, value] of Object.entries(patch) as [keyof typeof COLUMNS, unknown][]) {
      const col = COLUMNS[key];
      if (!col) continue;
      sets.push(`${col} = @${col}`);
      params[col] = key === 'capability' ? (value === null ? null : JSON.stringify(value)) : (value ?? null);
    }
    this.db.prepare(`UPDATE project_runtimes SET ${sets.join(', ')} WHERE project_id = @project_id`).run(params);
    return this.get(projectId)!;
  }

  projectSettings(projectId: number): ProjectRuntimeSettings | null {
    const row = this.db
      .prepare('SELECT runtime, runtime_template, runtime_addons_json, container_choice_pending, provider_json FROM projects WHERE id = ?')
      .get(projectId) as
      | { runtime: RuntimeKind | null; runtime_template: string | null; runtime_addons_json: string; container_choice_pending: number; provider_json: string | null }
      | undefined;
    if (!row) return null;
    let addons: AccAddon[] = [];
    try {
      const parsed: unknown = JSON.parse(row.runtime_addons_json);
      if (Array.isArray(parsed)) addons = parsed.filter((a): a is AccAddon => ACC_ADDONS.includes(a as AccAddon));
    } catch {
      addons = [];
    }
    const template = ACC_TEMPLATES.includes(row.runtime_template as AccTemplate) ? (row.runtime_template as AccTemplate) : null;
    return { runtime: row.runtime, template, addons, choicePending: row.container_choice_pending === 1, providerJson: row.provider_json };
  }

  /** Stores Dave's container choice and clears the pending flag (spec 6.4, "both kinds", item 5). */
  setChoice(projectId: number, kind: RuntimeKind): void {
    this.db
      .prepare('UPDATE projects SET runtime = ?, container_choice_pending = 0, updated_at = ? WHERE id = ?')
      .run(kind, new Date().toISOString(), projectId);
  }

  setTemplate(projectId: number, template: AccTemplate | null, addons: AccAddon[]): void {
    this.db
      .prepare('UPDATE projects SET runtime_template = ?, runtime_addons_json = ?, updated_at = ? WHERE id = ?')
      .run(template, JSON.stringify(addons), new Date().toISOString(), projectId);
  }
}
