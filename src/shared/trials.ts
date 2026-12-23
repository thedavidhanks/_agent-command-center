// Types for usage records, agent suggestions, and agent trials (spec section
// 6.20, items 12 to 32). The server and the browser share them. This file
// also adds the Phase 6 events to the event bus.

/** What happened after a helper call (spec section 6.20, item 12.4). */
export type HelperOutcome = 'used' | 'rerun' | 'corrected';

/** One helper call's usage record (spec section 6.20, item 12). */
export interface HelperRecord {
  id: number;
  projectId: number | null;
  projectName: string | null;
  conversationId: number | null;
  taskId: number | null;
  toolUseId: string | null;
  agentType: string | null;
  model: string | null;
  description: string | null;
  /** The helper's prompt, cut to 2,000 characters in lists. */
  prompt: string | null;
  status: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number | null;
  /** The SDK reports no cost for a helper, so ACC estimates it from list prices. */
  costUsd: number | null;
  durationMs: number | null;
  outcome: HelperOutcome | null;
  outcomeReason: string | null;
  /** The commit at HEAD when the call started, or null when ACC did not record one. */
  commitSha: string | null;
  /** True when the folder had uncommitted changes, so the call can't be a trial case. */
  repoDirty: boolean | null;
  createdAt: string;
}

/** One finished task's usage record (spec section 6.20, item 13). */
export interface TaskRecord {
  id: number;
  taskId: number;
  projectId: number | null;
  projectName: string | null;
  title: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number;
  /** From the task's start to the time Dave marked it done. */
  durationMs: number | null;
  interactions: number;
  helperCalls: number;
  createdAt: string;
}

/** Helper calls grouped by agent type and model. */
export interface HelperGroup {
  agentType: string;
  model: string | null;
  count: number;
  medianCostUsd: number | null;
  medianDurationMs: number | null;
  medianTokens: number | null;
  outcomes: { used: number; rerun: number; corrected: number; unknown: number };
  /** Calls that can be trial cases: a recorded commit and no uncommitted changes. */
  reproducible: number;
}

/** Evidence that ACC computed from the usage records an advisor cited (spec section 6.20, item 16). */
export interface SuggestionEvidence {
  agentType: string | null;
  model: string | null;
  count: number;
  medianCostUsd: number | null;
  medianDurationMs: number | null;
  medianTokens: number | null;
  projects: number;
  /** Full sentences, such as "UI evaluation ran 14 times through a general-purpose agent on claude-opus-5-5." */
  sentences: string[];
}

export type SuggestionKind = 'new_agent' | 'model_change';
export type SuggestionStatus = 'open' | 'applied' | 'dismissed';

export interface AgentSuggestion {
  id: number;
  advisorRunId: number | null;
  kind: SuggestionKind;
  status: SuggestionStatus;
  name: string;
  description: string;
  tools: string[] | null;
  model: string | null;
  prompt: string;
  targetAgentType: string | null;
  currentModel: string | null;
  sourceAgentType: string | null;
  sourceModel: string | null;
  rationale: string | null;
  evidence: SuggestionEvidence;
  exampleUsageIds: number[];
  dismissReason: string | null;
  /** The latest trial of this suggestion, if any. */
  latestTrial: { id: number; status: TrialStatus; passed: boolean | null } | null;
  /** True when a finished trial passed, so Dave can apply the suggestion (spec section 6.20, item 18). */
  trialPassed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdvisorStatus {
  enabled: boolean;
  intervalDays: number;
  lastRun: { id: number; trigger: string; status: string; startedAt: string; finishedAt: string | null; error: string | null; suggestions: number; costUsd: number | null } | null;
  nextDueAt: string | null;
}

/** An agent definition for a trial (spec section 6.20, item 21). */
export interface AgentDefinitionInput {
  name: string;
  description: string;
  prompt: string;
  tools?: string[] | null;
}

export type TrialStatus = 'draft' | 'running' | 'done' | 'failed' | 'stopped';

export interface TrialCase {
  id: number;
  position: number;
  usageRecordId: number | null;
  projectId: number;
  projectName: string | null;
  commitSha: string;
  prompt: string;
  originalAgentType: string | null;
  originalModel: string | null;
  originalOutput: string | null;
  leadNext: string | null;
  originalOutcome: string | null;
  originalCostUsd: number | null;
  originalTokens: number | null;
  originalDurationMs: number | null;
}

/** A past helper call that could become a case (spec section 6.20, items 22 and 23b). */
export interface CaseCandidate {
  usageRecordId: number;
  projectId: number;
  projectName: string | null;
  agentType: string | null;
  model: string | null;
  description: string | null;
  prompt: string;
  commitSha: string | null;
  repoDirty: boolean | null;
  outcome: HelperOutcome | null;
  createdAt: string;
  /** Null when the call can be a case. Otherwise a full sentence that says why not. */
  excluded: string | null;
}

export type TrialVariant = 'agent' | 'today';

export interface TrialRun {
  id: number;
  caseId: number;
  variant: TrialVariant;
  model: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number | null;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
  resultSubtype: string | null;
  outputText: string | null;
  changedFiles: string[];
  denied: { tool: string; command: string | null; reason: string }[];
  grade: 'pass' | 'partial' | 'fail' | null;
  gradeReason: string | null;
  gradeCostUsd: number | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One row of the results table (spec section 6.20, item 27). */
export interface TrialResultRow {
  variant: TrialVariant;
  model: string;
  /** "Haiku", "Sonnet", "Opus", or the model ID, plus "(today's way)" for the comparison row. */
  label: string;
  runs: number;
  graded: number;
  passes: number;
  partials: number;
  fails: number;
  /** Passes divided by graded runs, or null when no run was graded. */
  passRate: number | null;
  medianCostUsd: number | null;
  medianDurationMs: number | null;
  medianTokens: number | null;
}

/** The recommendation of spec section 6.20, item 28. */
export interface TrialRecommendation {
  model: string | null;
  label: string | null;
  /** Full sentences that explain the choice. */
  reason: string[];
}

/** The cost estimate before a trial runs (spec section 6.20, item 29). */
export interface TrialEstimate {
  runs: number;
  perModel: { model: string; variant: TrialVariant; runs: number; costUsd: number }[];
  graderCostUsd: number;
  totalUsd: number;
  spentTodayUsd: number;
  dailyLimitUsd: number;
  /** Full sentences about how ACC estimated the cost. */
  basis: string[];
  /** What the trial creates, in full sentences. */
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

export interface Trial {
  id: number;
  suggestionId: number | null;
  name: string;
  description: string;
  prompt: string;
  tools: string[] | null;
  agentType: string | null;
  models: string[];
  compareToday: boolean;
  todayModel: string | null;
  status: TrialStatus;
  estimate: TrialEstimate | null;
  confirmedAt: string | null;
  results: TrialResultRow[];
  recommendation: TrialRecommendation | null;
  passed: boolean | null;
  error: string | null;
  cases: TrialCase[];
  runs: TrialRun[];
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cleanedAt: string | null;
}

export interface TrialSettingsValue {
  /** Trials stop for the day when their runs and grading reach this many dollars (spec section 6.20, item 29). */
  dailySpendLimitUsd: number;
  /** The most cases per trial (spec section 6.20, item 22). */
  maxCases: number;
  /** A suggestion passes its trial when the recommended model's pass rate reaches this (0 to 1). */
  minPassRate: number;
  /** The most agent turns in one trial run. */
  maxTurns: number;
  /** A trial run that takes longer stops. */
  runTimeoutMinutes: number;
  /** False stops the weekly advisor. Dave can still run it by hand. */
  advisorEnabled: boolean;
  advisorIntervalDays: number;
  /** An adopted agent needs this many live calls with a known outcome before ACC compares it with its trial. */
  adoptionMinCalls: number;
}

export type AdoptionDestination = 'project_agent' | 'catalog' | 'plugin_task';

/** What Apply will do for a suggestion (spec section 6.20, item 19). */
export interface AdoptionPreview {
  suggestionId: number;
  destination: AdoptionDestination;
  projectId: number | null;
  name: string;
  model: string | null;
  description: string[];
  before: string | null;
  after: string | null;
  taskOffer: { projectId: number; projectName: string; pluginKey: string; task: { name: string; description: string }; taskPreview: unknown } | null;
  warnings: string[];
  problems: string[];
  planKey: string;
}

/** An adopted agent with its trial numbers and its live numbers (spec section 6.20, item 31). */
export interface AdoptedAgent {
  id: number;
  suggestionId: number | null;
  trialId: number | null;
  destination: AdoptionDestination;
  projectId: number | null;
  projectName: string | null;
  agentName: string;
  model: string | null;
  targetRef: string | null;
  adoptedAt: string;
  trial: { passRate: number | null; medianCostUsd: number | null; medianDurationMs: number | null; medianTokens: number | null };
  live: {
    calls: number;
    withOutcome: number;
    /** Results that the lead used without a rerun or a correction, divided by calls with an outcome (item 32). */
    passRate: number | null;
    medianCostUsd: number | null;
    medianDurationMs: number | null;
    medianTokens: number | null;
  };
  /** A full sentence that compares the live numbers with the trial numbers. */
  comparison: string;
  findingId: number | null;
}

declare module './events.js' {
  interface ServerEventMap {
    /** A task record was written when Dave marked the task done (spec section 6.20, item 13). */
    'usage.task': { record: TaskRecord };
    /** ACC decided what happened after one or more helper calls (spec section 6.20, item 12.4). */
    'usage.outcomes': { conversationId: number; records: { id: number; outcome: HelperOutcome; reason: string }[] };
    /** The advisor finished a run (spec section 6.20, item 14). */
    'advisor.finished': { runId: number; status: 'done' | 'failed'; suggestions: number };
    'suggestion.updated': { suggestion: AgentSuggestion };
    /** A trial changed state, or its results changed. */
    'trial.updated': { trialId: number; status: TrialStatus };
    /** One trial run changed state. */
    'trial.run': { trialId: number; runId: number; status: TrialRun['status']; grade: TrialRun['grade'] };
    /** An agent was adopted, or its live numbers raised a finding. */
    'adoption.updated': { adoptionId: number; findingId: number | null };
  }
}
