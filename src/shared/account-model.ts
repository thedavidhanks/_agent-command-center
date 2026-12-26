// The account model of Phase 8 (Phase 8 spec, sections 3 and 5). The server
// and the browser share these types. No type here ever holds a secret.

export const ACCOUNT_KINDS = ['github', 'bitbucket', 'nas', 'asana'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** The version-control kinds. A project names at most one account of these kinds. */
export const VC_KINDS = ['github', 'bitbucket', 'nas'] as const;
export type VcKind = (typeof VC_KINDS)[number];

export const LABEL_MAX = 40;

export const KIND_NAMES: Record<AccountKind, string> = { github: 'GitHub', bitbucket: 'Bitbucket', nas: 'NAS', asana: 'Asana' };

/** Settings of one kind that are not secret (Phase 8 spec section 5.1, item 1.6). */
export interface BitbucketAccountSettings {
  /** The Atlassian account email. Bitbucket's REST API signs in with it. */
  email: string;
  workspace: string;
  projectKey: string | null;
}
export interface NasAccountSettings {
  host: string;
  user: string;
  port: number;
  basePath: string;
}
export interface AsanaAccountSettings {
  workspaceGid: string | null;
  workspaceName: string | null;
}

export interface AccountCheckResult {
  ok: boolean;
  at: string;
  /** Full sentences for Dave: what happened and, on a failure, how to fix it. */
  message: string;
}

export interface AccountView {
  /** A stable short ID that ACC generates. Volume names use it. */
  id: string;
  kind: AccountKind;
  label: string | null;
  /** The GitHub login, Bitbucket username, NAS user@host:port, or Asana workspace GID. */
  identifier: string;
  /** The label, or else the identifier. For Asana, the workspace name stands in for the GID. */
  displayName: string;
  commitName: string | null;
  commitEmail: string | null;
  /** The settings of the account's own kind. Null for GitHub, which has none. */
  settings: BitbucketAccountSettings | NasAccountSettings | AsanaAccountSettings | null;
  /** Whether ACC holds this account's token, key, or filled login volume. */
  secretConfigured: boolean;
  /**
   * Whether a check can pass at all. It can't before a GitHub sign-in, without
   * a token, or before Dave trusts the NAS's host key.
   */
  readyToCheck: boolean;
  /** Whether ACC's own shared GitHub login holds this account, so its login can be copied. */
  canCopyLogin: boolean;
  /** Null until the first check. */
  lastCheck: AccountCheckResult | null;
  /** The projects that use this account. */
  projects: { id: number; name: string }[];
  createdAt: string;
}

/** The body of POST /api/accounts. The secret goes in `token` and never comes back. */
export type AccountInput =
  | { kind: 'github'; label?: string | null; login: string; commitName: string; commitEmail: string }
  | {
      kind: 'bitbucket';
      label?: string | null;
      email: string;
      token: string;
      workspace: string;
      projectKey?: string | null;
      commitName: string;
      commitEmail: string;
    }
  | { kind: 'nas'; label?: string | null; host: string; user: string; port: number; basePath: string; commitName: string; commitEmail: string }
  | { kind: 'asana'; label?: string | null; token: string; workspaceGid?: string | null };

/** The body of PATCH /api/accounts/:id. Only fields of the account's own kind are accepted. */
export interface AccountPatch {
  /** Null or "" clears the label. */
  label?: string | null;
  login?: string;
  commitName?: string;
  commitEmail?: string;
  email?: string;
  token?: string;
  workspace?: string;
  projectKey?: string | null;
  host?: string;
  user?: string;
  port?: number;
  basePath?: string;
  workspaceGid?: string;
}

/** What POST, PATCH, and check return. `workspaces` is set for Asana only. */
export interface AccountResult {
  account: AccountView;
  workspaces?: { gid: string; name: string }[];
}

/** A preview of removing an account (Phase 8 spec section 5.2, item 3). Confirm with DELETE and its planKey. */
export interface AccountRemovalPreview {
  account: AccountView;
  /** Numbered full sentences that name the volume or file entry that goes away. */
  actions: string[];
  /** Reasons that block the removal, such as the projects that use the account. */
  problems: string[];
  planKey: string;
}

/** A preview of filling a GitHub or Bitbucket login volume. Confirm with POST and its planKey. */
export interface AccountFillPreview {
  accountId: string;
  volume: string;
  actions: string[];
  warnings: string[];
  problems: string[];
  planKey: string;
}

/** Maps a GitHub or Bitbucket owner to an account ID (Phase 8 spec section 5.5). */
export type OwnerMap = Record<string, string>;

/** An account form that the private defaults file pre-fills. It is not saved until Dave confirms it. */
export interface AccountPrefill {
  /** Stable within one start of the server. */
  key: string;
  kind: AccountKind;
  label: string | null;
  /** The non-secret fields, named as in AccountInput. */
  fields: Record<string, string | number | null>;
}

/** What a git URL says about the account (Phase 8 spec section 5.4, item 4). The body of POST /api/remote-account's answer. */
export interface RemoteAccountMatch {
  /** The account that fits the URL's owner, or null. */
  suggestedVcAccountId: string | null;
  remoteKind: RemoteKind;
  /** The owner in a GitHub or Bitbucket URL, as typed. */
  owner: string | null;
}

/** The VC kind that a remote needs, or null when any VC account fits (no remote) (section 5.4, item 2). */
export interface RemoteKind {
  kind: VcKind | null;
  /** False when the remote's host matches no kind and no NAS account. Any version-control account or "None" fits then, as for a folder with no remote. */
  supported: boolean;
}
