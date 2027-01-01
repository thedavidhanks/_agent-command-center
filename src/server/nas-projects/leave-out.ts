// What ACC leaves out of the first commit of an existing folder (spec section
// 6.11, item 9). Dave never prepared such a folder for git, so it can hold
// passwords, keys, and large dependency folders.

/** Patterns that never belong in a commit. They use git's own ignore syntax. */
export const ALWAYS_LEFT_OUT: readonly string[] = [
  'node_modules/',
  '.venv/',
  '__pycache__/',
  '.DS_Store',
  'Thumbs.db',
  '.claude/settings.local.json',
  '.claude/worktrees/',
];

const SECRET_NAMES: readonly RegExp[] = [
  /^(.+)?\.env$/i,
  /^\.envrc$/i,
  /\.(tfvars|tfstate)$/i,
  /^\.env\.(?!(example|sample|template|dist)$).+$/i,
  /\.(pem|key|p12|pfx|ppk|jks|keystore|kdbx?)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.(netrc|npmrc|pypirc|pgpass|git-credentials|htpasswd)$/i,
  /^(credentials|secrets?|token|client_secret[^/]*|service[-_]?account[^/]*)\.(json|ya?ml|toml|ini|txt)$/i,
  /^(application_default_credentials\.json|credentials)$/i,
];

/** Whether a file's name suggests that it holds a password, a key, or a token. */
export function looksSecret(file: string): boolean {
  const name = file.split('/').pop()!;
  return SECRET_NAMES.some((re) => re.test(name));
}

/** An ignore line that matches exactly one path from the repo's top folder. */
export function ignoreLine(file: string): string {
  return '/' + file.replace(/[\\*?[\]]/g, '\\$&').replace(/ +$/, (s) => '\\ '.repeat(s.length));
}
