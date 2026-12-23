// Types for the Bitbucket settings that the server and the browser share
// (milestone M19, spec section 6.10, items 5 and 6). Bitbucket is a work
// host only. The token never appears in any of these types.

/** The result of the most recent connection test. */
export interface BitbucketLastTest {
  ok: boolean;
  at: string;
  message: string;
}

/** The Bitbucket settings without the token. */
export interface BitbucketStatus {
  configured: boolean;
  /** The Atlassian account email. Bitbucket's REST API signs in with the email and the API token. */
  email: string | null;
  /** The Bitbucket workspace that new repos go in. */
  workspace: string | null;
  /** The optional Bitbucket project key for new repos. */
  projectKey: string | null;
  savedAt: string | null;
  lastTest: BitbucketLastTest | null;
}

/** The body of PUT /api/settings/bitbucket. A missing token keeps the saved one. */
export interface BitbucketSettingsInput {
  token?: string;
  email?: string;
  workspace?: string;
  projectKey?: string | null;
}

export interface BitbucketTestResult {
  ok: boolean;
  message: string;
  /** The Bitbucket display name of the token's owner, when the test passed. */
  userName: string | null;
}

// ---- The bitbucket-config volume (milestone M24, spec sections 6.10 item 6 and 12 item 51) ----

/**
 * What the shared bitbucket-config volume holds.
 *   1. ready: it holds a git credential store line for https://bitbucket.org.
 *   2. empty: it exists and holds no credential file.
 *   3. missing: Docker has no volume with that name.
 *   4. wrong: it holds a file ACC does not recognize, such as more than one line, a line for another host, or an unexpected git user name.
 *   5. unknown: ACC could not read it yet, for example because the image is missing.
 *   6. error: the check failed.
 */
export type BitbucketVolumeState = 'ready' | 'empty' | 'missing' | 'wrong' | 'unknown' | 'error';

export interface BitbucketVolumeStatus {
  volume: string;
  /** Null when ACC could not ask Docker. */
  exists: boolean | null;
  /** True once the credentials file exists and ACC could read its shape. */
  hasCredentials: boolean;
  /** The git user name in the stored line, never the token. Null when there is no readable line. */
  username: string | null;
  /** The host in the stored line, never the token. Null when there is no readable line. */
  host: string | null;
  state: BitbucketVolumeState;
  /** A full sentence for the page. */
  message: string;
}

export interface BitbucketImageStatus {
  /** The image that runs the throwaway containers, normally acc-runner:latest. */
  tag: string;
  ready: boolean;
  building: boolean;
  /** The last build failure, if any. */
  error: string | null;
}

export interface BitbucketVolumeReport {
  checkedAt: string;
  image: BitbucketImageStatus;
  status: BitbucketVolumeStatus;
}

export interface BitbucketFillPreview {
  volume: string;
  /** The git user name that the filled line will use, always BITBUCKET_GIT_USER. */
  username: string;
  /** Numbered full sentences that say what confirming does. */
  actions: string[];
  warnings: string[];
  /** Reasons that block the fill. Confirming refuses while any exists. */
  problems: string[];
  current: BitbucketVolumeStatus;
  planKey: string;
}

export interface BitbucketFillResult {
  ok: boolean;
  /** A full sentence. */
  message: string;
  status: BitbucketVolumeStatus;
}
