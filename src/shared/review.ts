// Types for catching problems and improving agents (spec sections 6.19 and
// 6.20, items 1 and 3). The server and the browser share them. This file also
// adds the review events to the event bus.

/** The eight warning signs of spec section 6.19, item 4. */
export const SIGN_KINDS = [
  'interrupted',
  'corrected',
  'denied',
  'needless_question',
  'repeated_failure',
  'outlier',
  'restarted',
  'compacted',
] as const;
export type SignKind = (typeof SIGN_KINDS)[number];

/** The likely causes of spec section 6.19, item 10.3. */
export const FINDING_CAUSES = [
  'missing_instruction',
  'wrong_instruction',
  'missing_tool_or_permission',
  'ignored_rule',
  'unclear_request',
] as const;
export type FindingCause = (typeof FINDING_CAUSES)[number];

/** The targets of a proposed change (spec section 6.19, item 13). */
export const PROPOSAL_KINDS = [
  'project_rule',
  'project_permission_rule',
  'project_agent',
  'project_skill',
  'permission_bundle',
  'global_claude_md',
  'global_style_examples',
  'plugin_skill',
  'plugin_agent',
] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/**
 * A proposed change. Which fields matter depends on the kind.
 *
 * 1. `project_rule` uses `text`.
 * 2. `project_permission_rule` uses `behavior` and `rule`.
 * 3. `project_agent` and `project_skill` use `name`, `description`, `text` (the prompt), and optionally `tools` and `model`.
 * 4. `permission_bundle` uses `name` (the bundle), `behavior`, and `rule`.
 * 5. `global_claude_md` and `global_style_examples` use `text`. With `replaceText`, the change replaces that text. Without it, the change appends `text`.
 * 6. `plugin_skill` and `plugin_agent` use `name` (a catalog key or a plugin name) and `text` (what should change).
 */
export interface ProposedChange {
  kind: ProposalKind;
  /** One plain-English sentence that says what the change does. */
  summary: string;
  text?: string | null;
  behavior?: 'allow' | 'deny' | null;
  rule?: string | null;
  name?: string | null;
  description?: string | null;
  tools?: string[] | null;
  model?: string | null;
  replaceText?: string | null;
}

export interface WarningSign {
  id: number;
  conversationId: number;
  projectId: number;
  taskId: number | null;
  kind: SignKind;
  messageId: number | null;
  detail: string;
  details: Record<string, unknown>;
  createdAt: string;
  link: MessageLink | null;
}

/**
 * Where the browser can show one message. `href` is a suggestion: the task
 * page when the conversation has a task, else the project page, with the
 * conversation and the message in the query.
 */
export interface MessageLink {
  conversationId: number;
  messageId: number;
  seq: number | null;
  taskId: number | null;
  projectId: number;
  href: string;
}

/** 'adoption' comes from milestone M14: an adopted agent's live pass signals fell below its trial (spec section 6.20, item 32). */
export type FindingSource = 'dave' | 'judge' | 'always_allow' | 'adoption';
export type FindingStatus = 'open' | 'awaiting_check' | 'answered' | 'applied' | 'dismissed';

export interface Finding {
  id: number;
  projectId: number;
  projectName: string | null;
  conversationId: number | null;
  conversationTitle: string | null;
  taskId: number | null;
  source: FindingSource;
  messageId: number | null;
  reason: string | null;
  summary: string;
  evidence: MessageLink[];
  cause: FindingCause | null;
  signKind: SignKind | null;
  /** Null means "no change". */
  proposal: ProposedChange | null;
  status: FindingStatus;
  dismissReason: string | null;
  answeredBy: number | null;
  laterAt: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** For a flag: when the judge will look at the conversation, if it is scheduled. */
  judgeDueAt: string | null;
}

export interface FindingGroup {
  projectId: number;
  projectName: string | null;
  findings: Finding[];
}

/** The manual change for Dave's global files (spec section 6.19, item 16). */
export interface ManualChange {
  file: 'CLAUDE.md' | 'style-examples.md';
  /** Where ACC reads the file, read-only. */
  readPath: string;
  /** The file on the host, when ACC knows the host's home folder. */
  hostPath: string | null;
  action: 'append' | 'replace';
  /** For a replace: the exact text to find. */
  find: string | null;
  /** The exact text to add, or to put in place of `find`. */
  text: string;
  /** Numbered steps in full sentences. */
  instructions: string[];
}

/** The offer to start a task in a plugin's source repo (spec section 6.19, item 17). */
export interface PluginTaskOffer {
  pluginKey: string;
  projectId: number;
  projectName: string;
  task: { name: string; description: string };
  /** The task preview from the task service, or null with a reason. */
  taskPreview: unknown;
  taskPreviewError: string | null;
}

/** What Apply will do (spec section 6.19, item 14, and anti-goal 2). */
export interface ApplyPreview {
  findingId: number;
  kind: ProposalKind;
  /** Full sentences, one per change. */
  description: string[];
  before: string | null;
  after: string | null;
  /** True when ACC can make the change itself after Dave confirms. */
  acc: boolean;
  manualChange: ManualChange | null;
  taskOffer: PluginTaskOffer | null;
  warnings: string[];
  problems: string[];
  planKey: string;
}

export interface ApplyResult {
  finding: Finding;
  status: 'applied' | 'awaiting_check';
  appliedChangeId: number | null;
  manualChange: ManualChange | null;
  taskId: number | null;
}

export interface CheckResult {
  done: boolean;
  message: string;
  finding: Finding;
  appliedChangeId: number | null;
}

/** The before and after comparison of spec section 6.19, items 19 to 21. */
export interface ChangeEffect {
  signKind: SignKind | null;
  before: { conversations: number; signs: number; rate: number | null };
  after: { conversations: number; signs: number; rate: number | null };
  tooFew: boolean;
  /** "too few conversations to tell", or a full sentence with both rates. */
  message: string;
}

export interface AppliedChange {
  id: number;
  findingId: number | null;
  projectId: number | null;
  projectName: string | null;
  targetKind: string;
  targetRef: string | null;
  signKind: SignKind | null;
  description: string;
  before: string | null;
  after: string | null;
  appliedAt: string;
  effect: ChangeEffect;
}

export interface JudgeStatus {
  dailyLimit: number;
  runsToday: number;
  costTodayUsd: number;
  limitReached: boolean;
  due: { conversationId: number; projectId: number; dueAt: string }[];
  lastRun: { id: number; conversationId: number | null; status: string; startedAt: string; error: string | null } | null;
}

export interface ReviewSettingsValue {
  /** The most judge runs in one day (spec section 6.19, item 12). */
  judgeDailyLimit: number;
  /** Minutes after a conversation goes idle before the judge runs (spec section 6.19, item 8). */
  judgeDelayMinutes: number;
  /** False turns off sign detection and the judge. */
  enabled: boolean;
}

export interface FlaggedConversation {
  conversationId: number;
  projectId: number;
  projectName: string | null;
  taskId: number | null;
  title: string | null;
  state: string;
  signs: WarningSign[];
  flags: Finding[];
  judgeStatus: string;
  judgeDueAt: string | null;
  judgedAt: string | null;
}

export interface InteractionsPoint {
  weekStart: string;
  tasks: number;
  interactions: number;
  perTask: number | null;
}

export interface InteractionsReport {
  overall: { tasks: number; interactions: number; perTask: number | null };
  projects: { projectId: number; projectName: string; tasks: number; interactions: number; perTask: number | null; weekly: InteractionsPoint[] }[];
  weekly: InteractionsPoint[];
}

declare module './events.js' {
  interface ServerEventMap {
    /** The open-findings count for the page header (spec section 6.19, item 25). */
    'findings.count': { openFindings: number };
    'finding.created': { finding: Finding };
    'finding.updated': { finding: Finding };
    /** The sign check finished for a conversation. */
    'review.signs': { conversationId: number; projectId: number; signs: WarningSign[] };
    'judge.finished': { conversationId: number; runId: number; status: 'done' | 'failed'; findings: number };
  }
}
