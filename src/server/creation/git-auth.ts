// Credentials for ACC's own git commands: the first push of a created project
// (milestone M9) and the clone of a project that Dave adds by its origin
// (milestone M19).
//
// Each command gets exactly one account's credentials, so a project never
// uses another project's account (anti-goal 1). ACC first removes every
// token and helper that its own environment might hold. A token travels only
// in the child's environment. It never appears on a command line, in a
// preview, or in a log.
import { shellQuote, sshOptions } from './executors.js';

export type GitAuth =
  | { kind: 'github'; token: string }
  | { kind: 'bitbucket'; username: string; token: string }
  | { kind: 'nas'; keyPath: string }
  | { kind: 'none' };

/** Variables that could carry another account's credentials into git. */
export const SCRUBBED_ENV = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'ACC_BITBUCKET_TOKEN',
  'ACC_BITBUCKET_USER',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
];

/**
 * A git credential helper that answers from the environment. Git runs it
 * through the shell, and the shell reads the token from ACC_BITBUCKET_TOKEN,
 * so the token is never part of any command line.
 */
export const ENV_CREDENTIAL_HELPER = '!f() { test "$1" = get || exit 0; echo "username=$ACC_BITBUCKET_USER"; echo "password=$ACC_BITBUCKET_TOKEN"; }; f';

/** The `-c` options and the environment for one git command with one account's credentials. */
export function gitAuthConfig(auth: GitAuth, base: NodeJS.ProcessEnv = process.env): { config: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  for (const k of SCRUBBED_ENV) delete env[k];
  // An empty helper first clears every helper from git's other config files.
  const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper='];
  switch (auth.kind) {
    case 'github':
      env.GH_TOKEN = auth.token;
      env.GH_PROMPT_DISABLED = '1';
      config.push('-c', 'credential.helper=!gh auth git-credential');
      break;
    case 'bitbucket':
      env.ACC_BITBUCKET_USER = auth.username;
      env.ACC_BITBUCKET_TOKEN = auth.token;
      config.push('-c', `credential.helper=${ENV_CREDENTIAL_HELPER}`);
      break;
    case 'nas':
      env.GIT_SSH_COMMAND = ['ssh', ...sshOptions(auth.keyPath)].map(shellQuote).join(' ');
      break;
    case 'none':
      // No helper and no prompt, so git can only reach a public repo.
      env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
      break;
  }
  return { config, env };
}
