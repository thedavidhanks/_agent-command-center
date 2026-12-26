// A fake Docker CLI for the GitHub login volume tests (milestone M18). It
// keeps volumes in memory and acts like gh: a fill adds the token's login to
// the volume's hosts.yml beside any login already there. That way a test can
// prove that ACC's own guard, not the fake, keeps two logins apart.
//
// Every login and token here is invented.
import { STATUS_SCRIPT } from '../../src/server/accounts/gh-volumes.js';
import type { CommandOptions, CommandResult, CommandRunner } from '../../src/server/runtime/command.js';

export interface FakeRun {
  args: string[];
  input: string | null;
  holdStdin: boolean;
}

/** Builds a hosts.yml in gh's multi-account layout. */
export function hostsYml(logins: string[], active = logins[logins.length - 1] ?? null, token = 'gho_FAKEstoredTOKEN000000'): string {
  if (logins.length === 0) return '';
  const lines = ['github.com:', '    users:'];
  for (const l of logins) lines.push(`        ${l}:`, `            oauth_token: ${token}`);
  lines.push(`    oauth_token: ${token}`, '    git_protocol: https');
  if (active) lines.push(`    user: ${active}`);
  return `${lines.join('\n')}\n`;
}

export class FakeGhDocker implements CommandRunner {
  /** Volume name to its logins. A missing key means Docker has no such volume. */
  volumes = new Map<string, string[]>();
  imageReady = true;
  /** The login that gh finds for each token, as GitHub's API would answer. */
  tokenLogins = new Map<string, string>();
  /** Makes the next fill fail the way gh does with a refused token. */
  failNextFill: string | null = null;
  /** Whether GitHub accepts the stored logins, for the sign-in check. */
  githubAccepts = true;
  calls: string[][] = [];
  runs: FakeRun[] = [];
  removed: string[] = [];

  async run(_command: string, args: string[], opts: CommandOptions = {}): Promise<CommandResult> {
    this.calls.push(args);
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1]!;
      return this.volumes.has(name) ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'volume' && args[1] === 'rm') {
      const name = args[args.length - 1]!;
      return this.volumes.delete(name) ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'image' && args[1] === 'inspect') return this.imageReady ? ok('sha256:abc\n') : { code: 1, stdout: '', stderr: 'Error: No such image' };
    if (args[0] === 'rm') {
      this.removed.push(args[args.length - 1]!);
      return ok();
    }
    if (args[0] === 'run') {
      const input = opts.input === undefined ? null : String(opts.input);
      this.runs.push({ args, input, holdStdin: opts.holdStdin === true });
      const mount = args[args.indexOf('--mount') + 1] ?? '';
      const volume = /source=([^,]+)/.exec(mount)?.[1] ?? '';
      if (args.includes('acc.kind=gh-volume-check')) {
        if (!this.volumes.has(volume)) return { code: 1, stdout: '', stderr: 'a check must never mount a missing volume' };
        const logins = this.volumes.get(volume)!;
        if (args.includes(STATUS_SCRIPT)) {
          const login = logins[logins.length - 1];
          return this.githubAccepts
            ? ok(`github.com\n  ✓ Logged in to github.com account ${login} (/tmp/x/hosts.yml)\n`)
            : { code: 1, stdout: `github.com\n  X Failed to log in to github.com account ${login} with gho_FAKEstoredTOKEN000000\n`, stderr: '' };
        }
        if (logins.length === 0) return ok('@@ACC-NO-HOSTS@@\n');
        // The real container's sed replaces every token value.
        return ok(hostsYml(logins).replace(/(token:).*$/gm, '$1 "[present]"'));
      }
      if (args.includes('acc.kind=gh-volume-fill')) {
        if (this.failNextFill) {
          const msg = this.failNextFill;
          this.failNextFill = null;
          return { code: 1, stdout: '', stderr: msg };
        }
        const token = (input ?? '').trim();
        const login = this.tokenLogins.get(token);
        if (!login) return { code: 1, stdout: '', stderr: 'error validating token: HTTP 401: Bad credentials (https://api.github.com/)' };
        const logins = this.volumes.get(volume) ?? [];
        if (!logins.includes(login)) logins.push(login);
        this.volumes.set(volume, logins);
        return ok('@@ACC-FILLED@@\n');
      }
    }
    return { code: 1, stdout: '', stderr: `unexpected docker call: ${args.join(' ')}` };
  }

  /** The volumes that a run mounted. */
  static mounts(run: FakeRun): string[] {
    return run.args.flatMap((a, i) => (run.args[i - 1] === '--mount' ? [/source=([^,]+)/.exec(a)?.[1] ?? ''] : []));
  }
}
