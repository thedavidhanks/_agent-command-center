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
