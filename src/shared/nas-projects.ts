// Types for putting an existing project on the NAS and for pushing its later
// commits there (spec section 6.11, items 8 to 10).

/** What ACC can do for one project: put it on the NAS, push to the NAS, or neither. */
export interface NasProjectStatus {
  mode: 'link' | 'push' | 'none';
  /** Why ACC can't help, as full sentences. Null with mode "none" means that the NAS has nothing to do with the project. */
  reason: string | null;
  /** The NAS accounts that Dave can pick, for mode "link". */
  accounts: { id: string; name: string }[];
  suggestedAccountId: string | null;
  suggestedRepoName: string;
  /** The repo on the NAS, for mode "push". */
  remoteUrl: string | null;
  /** The project's local branches with the checked-out one first, for mode "push". */
  branches: string[];
}

export interface NasLinkInput {
  accountId: string;
  /** The repo's folder name on the NAS, with or without ".git". */
  repoName: string;
  /** Also commits the files that look like secrets. ACC leaves them out by default. */
  includeSecrets?: boolean;
}

export interface NasLinkPreview {
  projectId: number;
  accountId: string;
  repoName: string;
  url: string;
  branch: string;
  /** The files of the first commit. Empty when the project already has commits. */
  files: string[];
  totalBytes: number;
  /** Files that look like secrets, relative to the project folder. */
  secrets: string[];
  includeSecrets: boolean;
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

export interface NasPushInput {
  branch: string;
}

export interface NasPushPreview {
  projectId: number;
  branch: string;
  url: string;
  /** True when the NAS already has every commit of the branch. */
  upToDate: boolean;
  /** True when the repo is missing on the NAS, so ACC creates its folder first. */
  createsRepo: boolean;
  commitCount: number;
  /** The newest commits that the NAS lacks, at most 20. */
  commits: { sha: string; subject: string }[];
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

export interface NasStep {
  step: 'account' | 'git' | 'remote' | 'push';
  ok: boolean;
  /** A full sentence. */
  message: string;
}

export interface NasActionResult {
  ok: boolean;
  steps: NasStep[];
}
