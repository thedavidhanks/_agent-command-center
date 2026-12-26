// The GitHub login volumes (spec section 6.10, items 1 and 1a, and Phase 8 spec
// sections 5.1, item 2.1, and 5.3, item 1).
//
// Each GitHub account has its own volume. This module reports what a volume
// holds, checks its login with GitHub, and fills it from ACC's own shared
// gh-config login after Dave confirms a preview.
//
// Safety rules in code:
//   1. The status check reads only hosts.yml, in a throwaway container that
//      mounts that one volume read-only, with no network. The container's
//      sed replaces every token value before the text leaves the container.
//      A missing volume is never mounted, because a mount would create it.
//   2. A fill copies exactly one account's login into that account's own
//      volume. The account decides both the login and the volume, so no
//      caller can pair a login with another account's volume.
//   3. A fill refuses when the volume already holds another login, so a
//      volume never ends up with two logins.
//   4. ACC reads the token with `gh auth token --user <login>` in its own
//      container. The token travels to `gh auth login --with-token` over
//      stdin. It never appears on a command line or in a log, and ACC never
//      stores it in SQLite or a file.
//   5. `gh auth login --with-token` validates the token with GitHub's API
//      (seen with gh 2.108.0 on 2026-12-23), so the preview says that
//      confirming contacts GitHub.
//   6. The confirm call must carry the preview's plan key. ACC checks the
//      volume again and answers 409 with the new preview when anything
//      changed.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { AccountFillPreview } from '../../shared/account-model.js';
import { ConflictError } from '../git/errors.js';
import { TARGETS } from '../runtime/constants.js';
import { firstLine } from '../runtime/docker.js';
import type { GitHubAccount } from './store.js';
import { errorText, scrubSecrets, type VolumeTools } from './volume-tools.js';

/** Reads one login's token from ACC's own shared gh login. The token stays in memory. */
export type TokenReader = (login: string) => Promise<string>;

export type LoginVolumeState = 'missing' | 'empty' | 'ready' | 'wrong' | 'mixed' | 'unknown' | 'error';

/** What a login volume holds. It never includes a token. */
export interface LoginVolumeStatus {
  volume: string;
  state: LoginVolumeState;
  logins: string[];
  /** A full sentence. */
  message: string;
}

/** The result of a fill. A failed fill still reports what the volume holds now. */
export interface FillResult {
  ok: boolean;
  message: string;
  status: LoginVolumeStatus;
}

/** The kind labels of the throwaway containers. */
export const GH_CHECK_KIND = 'gh-volume-check';
export const GH_FILL_KIND = 'gh-volume-fill';

/** Where the check container mounts the volume. */
const CHECK_MOUNT = '/gh';
const NO_HOSTS = '@@ACC-NO-HOSTS@@';
const FILLED = '@@ACC-FILLED@@';

/** GitHub logins: letters, digits, and single hyphens, at most 39 characters. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * The check script. It prints hosts.yml with every token value replaced, or
 * a marker when the file is missing. It runs in a container without network.
 */
export const CHECK_SCRIPT = [
  `f=${CHECK_MOUNT}/hosts.yml`,
  `if [ ! -e "$f" ]; then echo '${NO_HOSTS}'; exit 0; fi`,
  `sed -E -e 's/^([[:space:]]*[A-Za-z0-9_-]*token[A-Za-z0-9_-]*[[:space:]]*:).*$/\\1 "[present]"/' -e 's/(gh[opusr]_|github_pat_)[A-Za-z0-9_]+/[hidden]/g' "$f"`,
].join('\n');

/**
 * The sign-in check. It copies the login to the container's own temp folder,
 * because gh may write to its config folder, and the volume stays read-only.
 */
export const STATUS_SCRIPT = [
  'umask 077',
  'd=$(mktemp -d) || exit 5',
  `cp ${CHECK_MOUNT}/hosts.yml "$d/" || exit 5`,
  `[ ! -e ${CHECK_MOUNT}/config.yml ] || cp ${CHECK_MOUNT}/config.yml "$d/"`,
  'GH_CONFIG_DIR="$d" gh auth status --hostname github.com 2>&1',
].join('\n');

/**
 * The fill script. It reads one line, the token, from stdin and pipes it to
 * gh. printf is a shell builtin, so the token never appears in a process's
 * arguments. ACC keeps stdin open until the script exits, because the docker
 * client drops output soon after its stdin closes.
 */
export const FILL_SCRIPT = [
  'IFS= read -r token',
  `[ -n "$token" ] || { echo 'ACC sent no token.' >&2; exit 3; }`,
  `printf '%s\\n' "$token" | gh auth login --hostname github.com --git-protocol https --insecure-storage --with-token || exit $?`,
  'token=',
  `echo '${FILLED}'`,
].join('\n');

export interface ParsedHost {
  logins: string[];
  active: string | null;
  tokenInFile: boolean;
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/**
 * Reads gh's hosts.yml without a YAML library. It knows the two layouts that
 * gh writes: the older one with `user` and `oauth_token` under the host, and
 * the newer one that adds a `users` map with one key per login.
 */
export function parseHostsYml(text: string): Record<string, ParsedHost> {
  const hosts: Record<string, ParsedHost> = {};
  let host: ParsedHost | null = null;
  let hostIndent = -1;
  let inUsers = false;
  let userIndent = -1;
  let currentUser: string | null = null;
  const userTokens = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const m = /^([^:]+):(.*)$/.exec(raw.trim());
    if (!m) continue;
    const key = unquote(m[1]!);
    const value = unquote(m[2]!.replace(/\s+#.*$/, ''));
    if (indent === 0) {
      host = { logins: [], active: null, tokenInFile: false };
      hosts[key] = host;
      hostIndent = -1;
      inUsers = false;
      userIndent = -1;
      currentUser = null;
      continue;
    }
    if (!host) continue;
    if (hostIndent < 0) hostIndent = indent;
    if (indent <= hostIndent) {
      inUsers = false;
      currentUser = null;
      if (key === 'users') {
        inUsers = true;
        userIndent = -1;
      } else if (key === 'user' && value) host.active = value;
      else if (/token/i.test(key) && value) host.tokenInFile = true;
      continue;
    }
    if (!inUsers) continue;
    if (userIndent < 0) userIndent = indent;
    if (indent <= userIndent) {
      currentUser = key;
      if (!host.logins.includes(key)) host.logins.push(key);
      continue;
    }
    if (currentUser && /token/i.test(key) && value) {
      host.tokenInFile = true;
      userTokens.add(currentUser);
    }
  }
  for (const h of Object.values(hosts)) {
    if (h.active && !h.logins.some((l) => l.toLowerCase() === h.active!.toLowerCase())) h.logins.push(h.active);
  }
  return hosts;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const listText = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Decides a volume's state from what its hosts.yml holds. Null means the volume does not exist. */
export function volumeState(volume: string, login: string, parsed: Record<string, ParsedHost> | null): LoginVolumeStatus {
  if (!parsed) {
    return { volume, state: 'missing', logins: [], message: `Docker has no volume named ${volume}. Filling it creates the volume and signs in ${login}.` };
  }
  const gh = parsed['github.com'];
  const logins = gh?.logins ?? [];
  const others = logins.filter((l) => !same(l, login));
  const hasOwn = logins.some((l) => same(l, login));
  const otherHosts = Object.keys(parsed).filter((h) => h !== 'github.com');
  let state: LoginVolumeState;
  let message: string;
  if (logins.length === 0) {
    state = 'empty';
    message = `The volume ${volume} exists but holds no GitHub login. Fill it with ${login}, or sign in through the terminal.`;
  } else if (!hasOwn) {
    state = 'wrong';
    message =
      `The volume ${volume} holds ${listText(others)} instead of ${login}. ` +
      `ACC won't add ${login} beside another login. Remove the volume or sign out the other login, then fill it again.`;
  } else if (others.length > 0) {
    state = 'mixed';
    message =
      `The volume ${volume} holds ${login} and also ${listText(others)}. ` +
      `A volume must hold only one login, because projects with this account could otherwise use the other one. Remove the volume, then fill it again.`;
  } else if (!gh?.tokenInFile) {
    state = 'empty';
    message = `The volume ${volume} names ${login} but stores no token, so containers that mount it are not signed in. Fill it again.`;
  } else {
    state = 'ready';
    message = `The volume ${volume} holds only ${login}.`;
  }
  if (otherHosts.length > 0) message += ` It also holds a login for ${listText(otherHosts)}, which ACC leaves alone.`;
  return { volume, state, logins, message };
}

/** Refuses every token read. Under Vitest the context uses it unless a test injects a reader. */
export const refusingTokenReader: TokenReader = async () => {
  throw new Error('Reading a GitHub token is turned off in tests. A test must inject a token reader.');
};

/**
 * Reads one login's token from ACC's own gh login, as M9's GitHub executor
 * does. GH_TOKEN and its relatives are removed first, because gh would print
 * them instead of the stored token.
 */
export const ghCliTokenReader: TokenReader = (login) =>
  new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[k];
    execFile('gh', ['auth', 'token', '--hostname', 'github.com', '--user', login], { env, timeout: 15_000, encoding: 'utf8' }, (err, stdout) => {
      const token = String(stdout ?? '').trim();
      if (err || !token) {
        reject(new Error(`ACC could not read the token of ${login} from its own GitHub login. Sign in to ${login} with gh in ACC's container, then try again.`));
      } else resolve(token);
    });
  });

/** The logins in ACC's own shared GitHub login. It reads names only, never a token. */
export function sharedGhLogins(): string[] {
  const dir = process.env.GH_CONFIG_DIR?.trim() || path.join(os.homedir(), '.config', 'gh');
  try {
    return parseHostsYml(readFileSync(path.join(dir, 'hosts.yml'), 'utf8'))['github.com']?.logins ?? [];
  } catch {
    return [];
  }
}

export class GhVolumeService {
  private readonly filling = new Set<string>();

  constructor(
    private readonly tools: VolumeTools,
    private readonly tokenReader: TokenReader,
  ) {}

  /** Checks one account's volume. It never creates the volume and never reads a token. */
  async checkVolume(account: GitHubAccount): Promise<LoginVolumeStatus> {
    const { loginStore: volume, identifier: login } = account;
    const status = (state: LoginVolumeState, message: string): LoginVolumeStatus => ({ volume, state, logins: [], message });
    const exists = await this.tools.exists(volume);
    if (typeof exists === 'string') return status('error', `ACC could not ask Docker about the volume ${volume}. Docker said: ${scrubSecrets(exists)}`);
    if (!exists) return volumeState(volume, login, null);
    if (!(await this.tools.imageStatus()).ready) {
      return status('unknown', `The volume ${volume} exists. ACC needs the ${this.tools.image} image to read it, and that image is not built yet.`);
    }
    try {
      const r = await this.tools.run({ slot: `gh-check-${account.id}`, kind: GH_CHECK_KIND, volume, target: CHECK_MOUNT, readonly: true, script: CHECK_SCRIPT });
      // Defense in depth: the container already replaced every token value.
      const out = scrubSecrets(r.stdout);
      if (r.code !== 0) return status('error', `ACC could not read hosts.yml in the volume ${volume}. The check said: ${scrubSecrets(firstLine(r.stderr)) || `exit ${r.code}`}`);
      return volumeState(volume, login, out.includes(NO_HOSTS) ? {} : parseHostsYml(out));
    } catch (err) {
      return status('error', `ACC could not read the volume ${volume}. ${scrubSecrets(errorText(err))}`);
    }
  }

  /**
   * Asks GitHub whether the volume's login still works, with `gh auth status`
   * in a container that mounts only this account's volume (Phase 8 spec
   * section 5.3, item 1). `filled` is null when ACC could not look.
   */
  async checkLogin(account: GitHubAccount): Promise<{ ok: boolean; filled: boolean | null; signedIn?: false; message: string }> {
    const { loginStore: volume, identifier: login } = account;
    // A missing volume needs no image, so the answer comes at once.
    if ((await this.tools.exists(volume)) === true) await this.tools.ensureImage();
    const held = await this.checkVolume(account);
    // Nobody signed in yet, so there is no login to check.
    if (held.state === 'missing' || held.state === 'empty') return { ok: false, filled: false, signedIn: false, message: held.message };
    if (held.state !== 'ready') return { ok: false, filled: held.state === 'error' || held.state === 'unknown' ? null : false, message: held.message };
    const r = await this.tools.run({
      slot: `gh-status-${account.id}`,
      kind: GH_CHECK_KIND,
      volume,
      target: CHECK_MOUNT,
      readonly: true,
      online: true,
      env: ['GH_PROMPT_DISABLED=1', 'GH_NO_UPDATE_NOTIFIER=1'],
      script: STATUS_SCRIPT,
    });
    const signedIn = /Logged in to github\.com account (\S+)/.exec(r.stdout)?.[1] ?? null;
    if (r.code === 0 && signedIn && same(signedIn, login)) return { ok: true, filled: true, message: `GitHub accepted the login of ${login}.` };
    if (r.code === 0 && signedIn) return { ok: false, filled: true, message: `The volume ${volume} is signed in as ${signedIn} instead of ${login}. Remove the volume, then fill it again.` };
    const why = scrubSecrets(r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'github.com')[0] ?? firstLine(r.stderr));
    return { ok: false, filled: true, message: `GitHub did not accept the login of ${login}. gh said: ${why || `exit ${r.code}`} Fill the login again, or sign in through the terminal.` };
  }

  /** Plans the fill of one account's volume. It reads the volume and writes nothing. */
  async preview(account: GitHubAccount): Promise<AccountFillPreview> {
    const { loginStore: volume, identifier: login } = account;
    const current = await this.checkVolume(account);
    const problems: string[] = [];
    const warnings: string[] = [];
    if (current.state === 'wrong' || current.state === 'mixed' || current.state === 'error') problems.push(current.message);
    if (current.state === 'unknown') warnings.push(`ACC builds the ${this.tools.image} image first, which takes a few minutes. It then checks the volume and stops when it holds another login.`);
    if (current.state === 'missing' && !(await this.tools.imageStatus()).ready) warnings.push(`ACC builds the ${this.tools.image} image first, which takes a few minutes.`);
    if (current.state === 'ready') warnings.push(`The volume ${volume} already holds ${login}. gh replaces its stored token with the current one.`);
    const actions = [
      `ACC reads the token of ${login} from its own shared GitHub login with gh auth token --user ${login}. It reads no other login's token.`,
      ...(current.state === 'missing' ? [`Docker creates the volume ${volume}, because it does not exist yet.`] : []),
      `ACC starts a throwaway container from ${this.tools.image}. The container mounts only the volume ${volume}.`,
      `The container runs gh auth login --with-token for ${login}. The token travels over the container's standard input, never on a command line or in a log.`,
      "gh sends the token to GitHub's API to check it and to read its login. Confirming therefore contacts GitHub, and it changes nothing on GitHub.",
      "ACC copies no other account's login.",
      'ACC removes the container afterward. It keeps the token in no database, file, or log.',
      `ACC then reads the volume again to confirm that it holds only ${login}.`,
    ];
    const planKey = createHash('sha256')
      .update(JSON.stringify([account.id, login, volume, this.tools.image, current.state, current.logins.map((l) => l.toLowerCase()).sort()]))
      .digest('hex')
      .slice(0, 32);
    return { accountId: account.id, volume, actions, warnings, problems, planKey };
  }

  /**
   * Fills one account's volume after Dave confirmed the preview with its plan
   * key. A stale key or a preview with problems gives a ConflictError that
   * carries the new preview, and ACC writes nothing.
   */
  async fill(account: GitHubAccount, planKey: string): Promise<FillResult> {
    if (this.filling.has(account.id)) throw new ConflictError('A fill of this account is already running. Wait for it to finish.');
    this.filling.add(account.id);
    try {
      const preview = await this.preview(account);
      if (preview.planKey !== planKey) {
        throw new ConflictError('The volume changed after you saw the preview, so ACC wrote nothing. Check the new preview.', { preview });
      }
      if (preview.problems.length > 0) throw new ConflictError(preview.problems[0]!, { preview });
      // Rule 2: the account picks both the login and the volume.
      const { loginStore: volume, identifier: login } = account;
      await this.tools.ensureImage();
      // Without the image, the preview could not see what the volume holds.
      const before = await this.checkVolume(account);
      if (!['missing', 'empty', 'ready'].includes(before.state)) return { ok: false, message: before.message, status: before };

      let token: string | null = null;
      let failure: string | null = null;
      try {
        token = await this.tokenReader(login);
        if (!token || /\s/.test(token)) throw new Error(`ACC read no usable token for ${login}.`);
        const r = await this.tools.run({
          slot: `gh-fill-${account.id}`,
          kind: GH_FILL_KIND,
          volume,
          target: TARGETS.gh,
          online: true,
          env: [`GH_CONFIG_DIR=${TARGETS.gh}`, 'GH_PROMPT_DISABLED=1', 'GH_NO_UPDATE_NOTIFIER=1'],
          script: FILL_SCRIPT,
          input: `${token}\n`,
          timeoutMs: 120_000,
        });
        if (r.code !== 0 || !r.stdout.includes(FILLED)) {
          failure = `gh could not sign in ${login} in the volume ${volume}. gh said: ${scrubSecrets(firstLine(r.stderr), token) || `exit ${r.code}`}`;
        }
      } catch (err) {
        failure = scrubSecrets(errorText(err), token);
      } finally {
        token = null;
      }

      const status = await this.checkVolume(account);
      if (failure) {
        this.tools.log('filling a GitHub volume failed', { account: account.id, volume, error: failure });
        return { ok: false, message: failure, status };
      }
      if (status.state !== 'ready') return { ok: false, message: `gh finished, but the check afterward found a problem. ${status.message}`, status };
      return { ok: true, message: `The volume ${volume} now holds only ${login}.`, status };
    } finally {
      this.filling.delete(account.id);
    }
  }
}
