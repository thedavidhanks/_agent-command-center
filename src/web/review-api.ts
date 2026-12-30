// Browser helpers for the M15 pages (milestone M15).
//
// 1. `reviewApi` calls the Review routes of milestone M12 (spec sections 6.19
//    and 6.20, items 1 and 3).
// 2. `hookApi` calls the install and status routes of the outside-session
//    hook from milestone M10 (spec section 6.7, items 6 to 15).
// 3. `historyApi` calls the host conversation and VS Code handoff routes of
//    milestone M11 (spec section 6.15).
//
// docs/build/DEVELOPING.md lists every route. A failed call raises HttpError,
// which keeps the status and the body, so a page can read a fresh preview or
// a live warning from a 409 answer.
import type { HistoryEntry, HistoryList, HistorySource, OutsideList, OutsideTranscript, VscodeHandoff } from '../shared/history';
import type {
  AppliedChange,
  ApplyPreview,
  ApplyResult,
  CheckResult,
  Finding,
  FindingGroup,
  FlaggedConversation,
  InteractionsReport,
  JudgeStatus,
  ProposedChange,
  ReviewSettingsValue,
} from '../shared/review';
import type { Conversation } from '../shared/sessions';
import { call } from './phase3-api';

/** The body of GET /api/review. */
export interface ReviewOverview {
  openFindings: number;
  groups: FindingGroup[];
  conversations: FlaggedConversation[];
  applied: AppliedChange[];
  judge: JudgeStatus;
  interactions: InteractionsReport;
}

/** Mirrors ProjectAgent in src/server/review/project-agents.ts. */
export interface ProjectAgentFull {
  id: number;
  projectId: number;
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  prompt: string;
  tools: string[] | null;
  model: string | null;
  source: 'dave' | 'finding' | 'suggestion';
  findingId: number | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAgentDraft {
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
}

export const reviewApi = {
  overview: () => call<ReviewOverview>('GET', '/api/review'),
  count: () => call<{ openFindings: number }>('GET', '/api/review/count').then((r) => r.openFindings),
  finding: (id: number) => call<{ finding: Finding }>('GET', `/api/review/findings/${id}`).then((r) => r.finding),
  preview: (id: number, override?: Partial<ProposedChange>) =>
    call<{ preview: ApplyPreview }>('POST', `/api/review/findings/${id}/preview`, override ? { override } : {}).then((r) => r.preview),
  /** The plan key names the preview that Dave saw. A changed plan answers 409 with the new preview. */
  apply: (id: number, planKey: string, taskPlanKey?: string) =>
    call<ApplyResult>('POST', `/api/review/findings/${id}/apply`, taskPlanKey ? { planKey, taskPlanKey } : { planKey }),
  check: (id: number) => call<CheckResult>('POST', `/api/review/findings/${id}/check`),
  dismiss: (id: number, reason: string | null) =>
    call<{ finding: Finding }>('POST', `/api/review/findings/${id}/dismiss`, reason ? { reason } : {}).then((r) => r.finding),
  later: (id: number) => call<{ finding: Finding }>('POST', `/api/review/findings/${id}/later`).then((r) => r.finding),
  judge: () => call<{ judge: JudgeStatus }>('GET', '/api/review/judge').then((r) => r.judge),
  settings: () => call<{ settings: ReviewSettingsValue }>('GET', '/api/settings/review').then((r) => r.settings),
  saveSettings: (patch: Partial<ReviewSettingsValue>) =>
    call<{ settings: ReviewSettingsValue }>('PUT', '/api/settings/review', patch).then((r) => r.settings),
  wentWrong: (messageId: number, reason: string) =>
    call<{ finding: Finding }>('POST', `/api/messages/${messageId}/went-wrong`, { reason }).then((r) => r.finding),
  agents: (projectId: number) => call<{ agents: ProjectAgentFull[] }>('GET', `/api/projects/${projectId}/settings/agents`).then((r) => r.agents),
  saveAgent: (projectId: number, draft: ProjectAgentDraft) =>
    call<{ agent: ProjectAgentFull }>('POST', `/api/projects/${projectId}/settings/agents`, draft).then((r) => r.agent),
  deleteAgent: (projectId: number, agentId: number) => call<{ deleted: boolean }>('DELETE', `/api/projects/${projectId}/settings/agents/${agentId}`),
};

// ---- The outside-session hook ------------------------------------------------------

/** When ACC last heard from a hook. Mirrors HookSeen in src/server/hook/service.ts. */
export interface HookSeen {
  at: string;
  hookVersion: number | null;
  platform?: string | null;
  node?: string | null;
  hostname?: string | null;
}

/** The dev container install as GET /api/hook/status reports it. */
export interface ContainerInstallStatus {
  available: boolean;
  target?: string;
  settingsEntry?: 'current' | 'different' | 'missing';
  hookFile?: 'current' | 'outdated' | 'missing';
  configFile?: 'missing' | { url: string | null; instance: string | null; thisInstance: boolean };
  configFileName?: string;
  lastPing: HookSeen | null;
  lastRequest: HookSeen | null;
}

export interface HookStatus {
  instance: string;
  port: number;
  containerUrl: string;
  hostUrl: string;
  container: ContainerInstallStatus;
  host: { lastPing: HookSeen | null; lastRequest: HookSeen | null };
}

export interface HookFileChange {
  path: string;
  action: 'create' | 'update' | 'delete' | 'unchanged';
  /** A unified diff with the secret hidden. */
  diff: string;
}

export interface HookInstallPreview {
  action: 'install' | 'uninstall';
  target: string;
  url: string | null;
  token: string;
  changes: HookFileChange[];
  notes: string[];
}

export interface HostPlatformSteps {
  claudeDir: string;
  settingsPath: string;
  hookPath: string;
  configPath: string;
  command: string;
  checkCommand: string;
}

/** The body of GET /api/hook/install/host. It holds the secret in `configText`, so the page never shows that field. */
export interface HostInstructions {
  url: string;
  windows: HostPlatformSteps;
  mac: HostPlatformSteps;
  settingsFragment: { windows: string; mac: string };
  steps: string[];
  readable: { path: string; platform: 'windows' | 'mac'; diff: string; installed: boolean; error?: string } | null;
}

export interface HostCheck {
  settings: HostInstructions['readable'];
  lastPing: HookSeen | null;
  lastRequest: HookSeen | null;
}

export const HOOK_FILE_URL = '/api/hook/install/host/files/permission-hook.cjs';
export const HOOK_CONFIG_URL = '/api/hook/install/host/files/permission-hook.json';

export const hookApi = {
  status: () => call<HookStatus>('GET', '/api/hook/status'),
  previewContainer: (action: 'install' | 'uninstall') => call<HookInstallPreview>('POST', '/api/hook/install/container/preview', { action }),
  /** The token names the preview that Dave saw. A changed file answers 409, and ACC writes nothing. */
  applyContainer: (action: 'install' | 'uninstall', token: string) =>
    call<{ changes: HookFileChange[] }>('POST', '/api/hook/install/container/apply', { action, token }),
  host: () => call<HostInstructions>('GET', '/api/hook/install/host'),
  checkHost: () => call<HostCheck>('POST', '/api/hook/install/host/check'),
};

// ---- Host conversations and the VS Code handoff -------------------------------------

export interface ContinueResult {
  conversation: Conversation;
  alreadyContinued: boolean;
  imported: number;
  copied: boolean;
  runtimeRecordPath: string | null;
}

export const historyApi = {
  list: (projectId: number) => call<HistoryList>('GET', `/api/projects/${projectId}/history`),
  /** Recent outside conversations in every project, for Home (spec section 6.16, item 1.7). */
  recent: () => call<OutsideList>('GET', '/api/outside-conversations'),
  transcript: (projectId: number, source: HistorySource, sessionId: string) =>
    call<OutsideTranscript>('GET', `/api/projects/${projectId}/history/${source}/${encodeURIComponent(sessionId)}/messages`),
  continue: (projectId: number, entry: Pick<HistoryEntry, 'source' | 'sessionId'>, opts: { confirmLive?: boolean; message?: string } = {}) =>
    call<ContinueResult>('POST', `/api/projects/${projectId}/history/continue`, {
      source: entry.source as HistorySource,
      sessionId: entry.sessionId,
      ...(opts.confirmLive ? { confirmLive: true } : {}),
      ...(opts.message?.trim() ? { message: opts.message.trim() } : {}),
    }),
  handOff: (conversationId: number, whenBusy: 'wait' | 'stop') =>
    call<VscodeHandoff>('POST', `/api/conversations/${conversationId}/vscode`, { whenBusy }),
  handoffInfo: (conversationId: number) => call<VscodeHandoff>('GET', `/api/conversations/${conversationId}/vscode`),
  bringBack: (conversationId: number, confirmLive = false) =>
    call<{ conversation: Conversation; imported: number }>('POST', `/api/conversations/${conversationId}/bring-back`, confirmLive ? { confirmLive: true } : {}),
  inVscode: () => call<{ conversations: Conversation[] }>('GET', '/api/conversations?state=in_vscode').then((r) => r.conversations),
};
