// The split GitHub login volumes (spec section 6.10, items 1 and 1a, section
// 6.16, item 7, anti-goals 1 and 2, and section 10, item 3).
//
// ACC containers mount gh-config-personal or gh-config-work, never both. This
// module reports what each volume holds and fills one volume from ACC's own
// shared gh-config login after Dave confirms a preview.
//
// Safety rules in code:
//   1. The status check reads only hosts.yml, in a throwaway container that
//      mounts that one volume read-only, with no network. The container's
//      sed replaces every token value before the text leaves the container.
//      ACC removes the container afterward. A missing volume is never
//      mounted, because a mount would create it.
//   2. A fill copies exactly one account's login into that account's own
//      volume. The account decides both the login and the volume, so no
//      caller can pair a login with the other account's volume.
//   3. A fill refuses when the volume already holds another login, so a
//      volume never ends up with both logins.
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
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  GH_ACCOUNTS,
  type GhAccount,
  type GhFillPreview,
  type GhFillResult,
  type GhImageStatus,
  type GhVolumeState,
  type GhVolumeStatus,
  type GhVolumesReport,
} from '../../shared/accounts.js';
import type { Instance } from '../config.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import { LABELS, TARGETS, VSCODE_USER } from '../runtime/constants.js';
import type { Docker } from '../runtime/docker.js';
import { firstLine } from '../runtime/docker.js';
import { isPlaceholderLogin } from '../settings.js';

/** Reads one login's token from ACC's own shared gh login. The token stays in memory. */
export type TokenReader = (login: string) => Promise<string>;

export interface GhVolumeServiceOptions {
  docker: Docker;
  instance: Instance;
  /** The split volume of each account (spec section 6.10, item 1). */
  volumes: () => Record<GhAccount, string>;
  /** The GitHub login of each account, from the accounts.identities setting. */
  logins: () => Record<GhAccount, string>;
  /** The image of the throwaway containers. It must have sh, sed, and gh. */
  image: string;
  /** Labels added to every container, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  /** The Docker network for the fill container, when ACC uses one. */
  network?: string | null;
  tokenReader: TokenReader;
  /** Builds the image when Dave asks. The runtime manager's buildRunner. */
  buildImage?: () => Promise<void>;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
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

/** Token shapes that gh stores. ACC hides any match before text leaves a container or reaches a log. */
const TOKEN_SHAPE = /\b(?:gh[opusr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;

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

/** Replaces a token and every token-shaped string, so an error text can reach a log or the page. */
export function scrubSecrets(text: string, token?: string | null): string {
  let out = text;
  if (token) out = out.split(token).join('[token]');
  return out.replace(TOKEN_SHAPE, '[token]');
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const listText = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Decides a volume's state from what its hosts.yml holds. */
export function volumeState(input: {
  account: GhAccount;
  volume: string;
  expectedLogin: string;
  exists: boolean;
  parsed: Record<string, ParsedHost> | null;
}): Pick<GhVolumeStatus, 'logins' | 'activeLogin' | 'tokenInFile' | 'otherHosts' | 'state' | 'message'> {
  const { account, volume, expectedLogin } = input;
  if (!input.exists) {
    return {
      logins: [],
      activeLogin: null,
      tokenInFile: false,
      otherHosts: [],
      state: 'missing',
      message: `Docker has no volume named ${volume}. Filling it creates the volume and signs in ${expectedLogin}.`,
    };
  }
  const gh = input.parsed?.['github.com'] ?? null;
  const otherHosts = Object.keys(input.parsed ?? {}).filter((h) => h !== 'github.com');
  const logins = gh?.logins ?? [];
  const base = { logins, activeLogin: gh?.active ?? null, tokenInFile: gh?.tokenInFile ?? false, otherHosts };
  const others = logins.filter((l) => !same(l, expectedLogin));
  const hasOwn = logins.some((l) => same(l, expectedLogin));
  let state: GhVolumeState;
  let message: string;
  if (logins.length === 0) {
    state = 'empty';
    message = `The volume ${volume} exists but holds no GitHub login. Fill it with ${expectedLogin}.`;
  } else if (!hasOwn) {
    state = 'wrong';
    message =
      `The volume ${volume} holds ${listText(others)} instead of ${expectedLogin}. ` +
      `ACC won't add ${expectedLogin} beside another login. Remove the volume or sign out the other login, then fill it again.`;
  } else if (others.length > 0) {
    state = 'mixed';
    message =
      `The volume ${volume} holds ${expectedLogin} and also ${listText(others)}. ` +
      `A volume must hold only one login, because ${account} projects could otherwise use the other account. Remove the volume, then fill it again.`;
  } else if (!base.tokenInFile) {
    state = 'empty';
    message = `The volume ${volume} names ${expectedLogin} but stores no token, so containers that mount it are not signed in. Fill it again.`;
  } else {
    state = 'ready';
    message = `The volume ${volume} holds only ${expectedLogin}, which is the ${account} account's login.`;
  }
  if (otherHosts.length > 0) message += ` It also holds a login for ${listText(otherHosts)}, which ACC leaves alone.`;
  return { ...base, state, message };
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

export class GhVolumeService {
  private last: GhVolumesReport | null = null;
  private building: Promise<void> | null = null;
  private buildError: string | null = null;
  private filling = false;
  private readonly now: () => Date;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: GhVolumeServiceOptions) {
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? (() => {});
  }

  private account(value: string): GhAccount {
    if (!(GH_ACCOUNTS as readonly string[]).includes(value)) throw new InvalidInputError('The account must be personal or work.');
    return value as GhAccount;
  }

  private target(account: GhAccount): { volume: string; login: string } {
    return { volume: this.o.volumes()[account], login: this.o.logins()[account] ?? '' };
  }

  private labels(kind: string): string[] {
    const out = ['--label', `${LABELS.kind}=${kind}`, '--label', `${LABELS.instance}=${this.o.instance}`];
    for (const [k, v] of Object.entries(this.o.extraLabels ?? {})) out.push('--label', `${k}=${v}`);
    return out;
  }

  private containerName(kind: 'check' | 'fill', account: GhAccount): string {
    return `${this.o.instance === 'daily' ? 'acc' : 'acc-dev'}-gh-${kind}-${account}-${randomBytes(4).toString('hex')}`;
  }

  private async removeContainer(name: string): Promise<void> {
    try {
      await this.o.docker.raw(['rm', '-f', name], { timeoutMs: 20_000 });
    } catch (err) {
      this.log('could not remove a GitHub volume container', { name, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------------------------------------------------------------------------
  // The image

  async imageStatus(): Promise<GhImageStatus> {
    let ready = false;
    if (!this.building) {
      try {
        ready = await this.o.docker.imageExists(this.o.image);
      } catch {
        ready = false;
      }
    }
    return { tag: this.o.image, ready, building: this.building !== null, error: this.buildError };
  }

  /** Starts building the image in the background. The status reports progress. */
  async buildImage(): Promise<GhImageStatus> {
    if (!this.o.buildImage) throw new ConflictError('ACC has no way to build the image here.');
    if (!this.building) {
      const status = await this.imageStatus();
      if (status.ready) return status;
      this.buildError = null;
      this.building = this.o
        .buildImage()
        .catch((err: unknown) => {
          this.buildError = err instanceof Error ? err.message : String(err);
          this.log('building the image for the GitHub volumes failed', { error: this.buildError });
        })
        .finally(() => {
          this.building = null;
          this.last = null;
        });
    }
    return this.imageStatus();
  }

  /** Waits for a build that is running, for tests. */
  async settled(): Promise<void> {
    await this.building;
  }

  // ---------------------------------------------------------------------------
  // The status check

  private async volumeExists(volume: string): Promise<boolean | string> {
    const r = await this.o.docker.raw(['volume', 'inspect', '--format', '{{.Name}}', volume], { timeoutMs: 20_000 });
    if (r.code === 0) return true;
    if (/no such volume/i.test(r.stderr)) return false;
    return firstLine(r.stderr) || `docker volume inspect exited with ${r.code}`;
  }

  /** Checks one account's volume. It never creates the volume and never reads a token. */
  async checkVolume(accountValue: string, imageReady?: boolean): Promise<GhVolumeStatus> {
    const account = this.account(accountValue);
    const { volume, login } = this.target(account);
    const status = (exists: boolean | null, state: GhVolumeState, message: string): GhVolumeStatus => ({
      account,
      volume,
      expectedLogin: login,
      exists,
      logins: [],
      activeLogin: null,
      tokenInFile: false,
      otherHosts: [],
      state,
      message,
    });
    let exists: boolean | string;
    try {
      exists = await this.volumeExists(volume);
    } catch (err) {
      exists = err instanceof Error ? err.message : String(err);
    }
    if (typeof exists === 'string') return status(null, 'error', `ACC could not ask Docker about the volume ${volume}. Docker said: ${scrubSecrets(exists)}`);
    if (!exists) return { account, volume, expectedLogin: login, exists: false, ...volumeState({ account, volume, expectedLogin: login, exists: false, parsed: null }) };
    const ready = imageReady ?? (await this.imageStatus()).ready;
    if (!ready) {
      return status(true, 'unknown', `The volume ${volume} exists. ACC needs the ${this.o.image} image to read it, and that image is not built yet.`);
    }

    const name = this.containerName('check', account);
    const args = [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      ...this.labels(GH_CHECK_KIND),
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      VSCODE_USER,
      '--mount',
      `type=volume,source=${volume},target=${CHECK_MOUNT},readonly`,
      '--entrypoint',
      'sh',
      this.o.image,
      '-c',
      CHECK_SCRIPT,
    ];
    try {
      const r = await this.o.docker.raw(args, { timeoutMs: 60_000 });
      // Defense in depth: the container already replaced every token value.
      const out = scrubSecrets(r.stdout);
      if (r.code !== 0) {
        return status(true, 'error', `ACC could not read hosts.yml in the volume ${volume}. The check said: ${scrubSecrets(firstLine(r.stderr)) || `exit ${r.code}`}`);
      }
      const parsed = out.includes(NO_HOSTS) ? {} : parseHostsYml(out);
      return { account, volume, expectedLogin: login, exists: true, ...volumeState({ account, volume, expectedLogin: login, exists: true, parsed }) };
    } finally {
      await this.removeContainer(name);
    }
  }

  /** The status of both volumes. ACC keeps the last report until Dave checks again or a fill runs. */
  async report(refresh = false): Promise<GhVolumesReport> {
    if (this.last && !refresh) return { ...this.last, image: await this.imageStatus() };
    const image = await this.imageStatus();
    const volumes: GhVolumeStatus[] = [];
    for (const account of GH_ACCOUNTS) volumes.push(await this.checkVolume(account, image.ready));
    this.last = { checkedAt: this.now().toISOString(), image, volumes };
    return this.last;
  }

  /** Checks one account's volume again and keeps the result in the last report. The browser terminal calls it after a sign-in (milestone M21). */
  async refreshVolume(accountValue: string): Promise<GhVolumeStatus> {
    const status = await this.checkVolume(accountValue);
    this.remember(status);
    return status;
  }

  private remember(status: GhVolumeStatus): void {
    if (!this.last) return;
    this.last = {
      ...this.last,
      checkedAt: this.now().toISOString(),
      volumes: this.last.volumes.map((v) => (v.account === status.account ? status : v)),
    };
  }

  // ---------------------------------------------------------------------------
  // The fill

  /** Plans the fill of one account's volume. It reads the volume and writes nothing. */
  async preview(accountValue: string): Promise<GhFillPreview> {
    const account = this.account(accountValue);
    const { volume, login } = this.target(account);
    const other: GhAccount = account === 'personal' ? 'work' : 'personal';
    const otherLogin = this.o.logins()[other] ?? '';
    const current = await this.checkVolume(account);
    this.remember(current);

    const problems: string[] = [];
    const warnings: string[] = [];
    if (!login) problems.push(`The ${account} account has no GitHub login in ACC's settings.`);
    else if (!GITHUB_LOGIN.test(login)) problems.push(`The ${account} login "${login}" is not a valid GitHub login.`);
    else if (isPlaceholderLogin(login)) {
      problems.push(`Filling ${volume} needs the real ${account} GitHub login, not the placeholder "${login}". Set it on the Settings page, under Accounts, or in the private defaults file.`);
    }
    if (login && otherLogin && same(login, otherLogin)) problems.push('The personal and work accounts name the same GitHub login. Each volume must hold its own account.');
    if (current.state === 'wrong' || current.state === 'mixed' || current.state === 'error') problems.push(current.message);
    if (current.state === 'unknown') problems.push(`Build the ${this.o.image} image first. ACC needs it to check and fill the volume.`);
    if (current.state === 'ready') warnings.push(`The volume ${volume} already holds ${login}. gh replaces its stored token with the current one.`);

    const actions = [
      `ACC reads the token of ${login} from its own shared GitHub login with gh auth token --user ${login}. It reads no other login's token.`,
      ...(current.state === 'missing' ? [`Docker creates the volume ${volume}, because it does not exist yet.`] : []),
      `ACC starts a throwaway container from ${this.o.image}. The container mounts only the volume ${volume}.`,
      `The container runs gh auth login --with-token for ${login}. The token travels over the container's standard input, never on a command line or in a log.`,
      "gh sends the token to GitHub's API to check it and to read its login. Confirming therefore contacts GitHub, and it changes nothing on GitHub.",
      `ACC copies no other login. ${otherLogin ? `The ${other} login ${otherLogin} stays out of ${volume}.` : `The ${other} account's login stays out of ${volume}.`}`,
      'ACC removes the container afterward. It keeps the token in no database, file, or log.',
      `ACC then reads the volume again to confirm that it holds only ${login}.`,
    ];
    const planKey = createHash('sha256')
      .update(
        JSON.stringify([
          account,
          login,
          volume,
          this.o.image,
          current.state,
          current.exists,
          [...current.logins].map((l) => l.toLowerCase()).sort(),
          current.tokenInFile,
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    return { account, login, volume, actions, contactsGitHub: true, warnings, problems, current, planKey };
  }

  /**
   * Fills one account's volume after Dave confirmed the preview with its plan
   * key. A stale key or a preview with problems gives a ConflictError that
   * carries the new preview, and ACC writes nothing.
   */
  async fill(accountValue: string, planKey: string): Promise<{ preview: GhFillPreview; result: GhFillResult }> {
    const account = this.account(accountValue);
    if (this.filling) throw new ConflictError('A fill is already running. Wait for it to finish.');
    this.filling = true;
    try {
      const preview = await this.preview(account);
      if (preview.planKey !== planKey) {
        throw new ConflictError('The volume changed after you saw the preview, so ACC wrote nothing. Check the new preview.', { preview });
      }
      if (preview.problems.length > 0) throw new ConflictError(preview.problems[0]!, { preview });
      // Rule 2: the account picks both the login and the volume.
      const { volume, login } = this.target(account);
      if (volume !== preview.volume || login !== preview.login) throw new ConflictError('The account settings changed. Check the new preview.', { preview });

      let token: string | null = null;
      let failure: string | null = null;
      const name = this.containerName('fill', account);
      try {
        token = await this.o.tokenReader(login);
        if (!token || /\s/.test(token)) throw new Error(`ACC read no usable token for ${login}.`);
        const args = [
          'run',
          '--rm',
          '-i',
          '--name',
          name,
          ...this.labels(GH_FILL_KIND),
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--user',
          VSCODE_USER,
          '--mount',
          `type=volume,source=${volume},target=${TARGETS.gh}`,
          '--env',
          `GH_CONFIG_DIR=${TARGETS.gh}`,
          '--env',
          'GH_PROMPT_DISABLED=1',
          '--env',
          'GH_NO_UPDATE_NOTIFIER=1',
          ...(this.o.network ? ['--network', this.o.network] : []),
          '--entrypoint',
          'sh',
          this.o.image,
          '-c',
          FILL_SCRIPT,
        ];
        const r = await this.o.docker.raw(args, { input: `${token}\n`, holdStdin: true, timeoutMs: 120_000 });
        if (r.code !== 0 || !r.stdout.includes(FILLED)) {
          failure = `gh could not sign in ${login} in the volume ${volume}. gh said: ${scrubSecrets(firstLine(r.stderr), token) || `exit ${r.code}`}`;
        }
      } catch (err) {
        failure = scrubSecrets(err instanceof Error ? err.message : String(err), token);
      } finally {
        token = null;
        await this.removeContainer(name);
      }

      const status = await this.checkVolume(account);
      this.remember(status);
      if (failure) {
        this.log('filling a GitHub volume failed', { account, volume, error: failure });
        return { preview, result: { ok: false, message: failure, status } };
      }
      if (status.state !== 'ready') {
        return { preview, result: { ok: false, message: `gh finished, but the check afterward found a problem. ${status.message}`, status } };
      }
      return {
        preview,
        result: { ok: true, message: `The volume ${volume} now holds only ${login}. ACC containers of ${account} projects can now use GitHub.`, status },
      };
    } finally {
      this.filling = false;
    }
  }
}
