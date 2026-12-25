// The Bitbucket login volumes (spec section 6.10, item 6, and Phase 8 spec
// sections 5.1, item 2.2, and 5.2, item 1).
//
// Each Bitbucket account has its own volume, which only the containers of its
// own projects mount. git's "store" credential helper reads the file
// TARGETS.bitbucket + "/credentials" in it (BITBUCKET_GIT_ENV in
// runtime/constants.ts). This module reports what a volume holds and fills it
// from the account's saved API token, after Dave confirms a preview.
//
// Safety rules in code, mirrored from accounts/gh-volumes.ts:
//   1. The status check reads only the credentials file, in a throwaway
//      container that mounts that one volume read-only, with no network. The
//      container never echoes the file's raw text: its script extracts only
//      the git user name and the host through shell parameter expansion, so
//      a malformed or unexpected file can't leak a token no matter its shape.
//      A missing volume is never mounted, because a mount would create it.
//   2. The fill writes exactly one line: the git credential store line for
//      https://bitbucket.org with the account's own token.
//   3. The token reaches the throwaway container only over stdin, inside a
//      line that ACC already percent-encodes, so neither a literal ":" nor a
//      literal "@" inside the username or the token can be mistaken for the
//      line's own separators.
//   4. The fill container has no network and mounts only the account's volume.
//      ACC never stores the token in SQLite, a second file, or a log.
//   5. The confirm call must carry the preview's plan key. ACC checks the
//      volume again and answers 409 with the new preview when anything
//      changed.
import { createHash } from 'node:crypto';
import type { AccountFillPreview } from '../../shared/account-model.js';
import type { FillResult, LoginVolumeState, LoginVolumeStatus } from '../accounts/gh-volumes.js';
import type { BitbucketAccount } from '../accounts/store.js';
import { errorText, scrubSecrets, type VolumeTools } from '../accounts/volume-tools.js';
import { ConflictError } from '../git/errors.js';
import { TARGETS } from '../runtime/constants.js';
import { firstLine } from '../runtime/docker.js';
import { BITBUCKET_GIT_USER } from './client.js';

/** One account's git credentials, from BitbucketService.gitCredentials(). Null when no token is saved. */
export type BitbucketCredentialsReader = (accountId: string) => { username: string; token: string; savedAt: string } | null;

/** The kind labels of the throwaway containers. */
export const BITBUCKET_CHECK_KIND = 'bitbucket-volume-check';
export const BITBUCKET_FILL_KIND = 'bitbucket-volume-fill';

/** Where the check container mounts the volume. */
const CHECK_MOUNT = '/bb';
const NO_CREDS = '@@ACC-NO-CREDS@@';
const BAD_SHAPE = '@@ACC-BADSHAPE@@';
const FILLED = '@@ACC-FILLED@@';
const HOST = 'bitbucket.org';

/**
 * The check script. It never echoes the file's raw text. It counts the
 * file's lines, and for exactly one https line it extracts only the user
 * name and the host with shell parameter expansion, which never touches the
 * password part. Any other shape becomes a bare marker instead of raw text.
 */
export const CHECK_SCRIPT = [
  `f=${CHECK_MOUNT}/credentials`,
  `if [ ! -e "$f" ]; then echo '${NO_CREDS}'; exit 0; fi`,
  `n=$(wc -l < "$f" | tr -d '[:space:]')`,
  'line=$(head -n 1 "$f")',
  `if [ "$n" != "1" ] || [ -z "$line" ]; then echo '${BAD_SHAPE}'; exit 0; fi`,
  'case "$line" in',
  '  https://*:*@*) ;;',
  `  *) echo '${BAD_SHAPE}'; exit 0 ;;`,
  'esac',
  'rest=${line#https://}',
  'user=${rest%%:*}',
  'host=${rest##*@}',
  'printf \'user=%s\\nhost=%s\\n\' "$user" "$host"',
].join('\n');

/**
 * Builds the fill script for one mount target. It reads one line, the
 * ready-made credential line, from stdin and writes it to the credentials
 * file with mode 600. ACC built that line with every "@", ":", and "\n"
 * inside the user name and the token percent-encoded, so the shape check
 * below is safe. The target is not attacker input: it is always TARGETS.bitbucket.
 */
export function fillScript(target: string): string {
  return [
    `d=${target}`,
    'mkdir -p "$d" || exit $?',
    'umask 077',
    'IFS= read -r line',
    `[ -n "$line" ] || { echo 'ACC sent no credential line.' >&2; exit 3; }`,
    `case "$line" in https://*:*@${HOST}) ;; *) echo 'ACC sent a credential line in the wrong shape.' >&2; exit 4 ;; esac`,
    'f="$d/credentials"',
    // A volume Dave never controls alone could hold a symlink left over from
    // an earlier, different container. ">" would follow it and write
    // wherever it points, instead of into this volume, so remove whatever is
    // there, file or symlink, before creating a fresh regular file.
    'rm -f -- "$f" || exit $?',
    'printf \'%s\\n\' "$line" > "$f" || exit $?',
    'chmod 600 "$f" || exit $?',
    'line=',
    `echo '${FILLED}'`,
  ].join('\n');
}

export interface ParsedCheck {
  present: boolean;
  badShape: boolean;
  username: string | null;
  host: string | null;
}

/** Reads the check script's output. It never contains the token. */
export function parseCheckOutput(text: string): ParsedCheck {
  if (text.includes(NO_CREDS)) return { present: false, badShape: false, username: null, host: null };
  if (text.includes(BAD_SHAPE)) return { present: true, badShape: true, username: null, host: null };
  const user = /^user=(.*)$/m.exec(text)?.[1] ?? null;
  const host = /^host=(.*)$/m.exec(text)?.[1] ?? null;
  if (!user || !host) return { present: true, badShape: true, username: null, host: null };
  return { present: true, badShape: false, username: user, host };
}

/** Percent-encodes a user name or a token for the one credential-store line, so ":" and "@" inside it can't be mistaken for the line's own separators. */
export function encodeCredentialPart(value: string): string {
  return encodeURIComponent(value);
}

/** Builds the one line that the fill container writes. */
export function credentialLine(username: string, token: string): string {
  return `https://${encodeCredentialPart(username)}:${encodeCredentialPart(token)}@${HOST}`;
}

/** Decides the volume's state from what the check found. Null means the volume does not exist. */
export function volumeState(volume: string, parsed: ParsedCheck | null): LoginVolumeStatus {
  let state: LoginVolumeState;
  let message: string;
  if (!parsed) {
    state = 'missing';
    message = `Docker has no volume named ${volume}. Filling it creates the volume and writes the credential line.`;
  } else if (!parsed.present) {
    state = 'empty';
    message = `The volume ${volume} exists but holds no Bitbucket credentials. Fill it so the account's projects can reach Bitbucket.`;
  } else if (parsed.badShape) {
    state = 'wrong';
    message = `The volume ${volume} holds a credentials file that ACC does not recognize. Remove the volume or the file, then fill it again.`;
  } else if (parsed.host !== HOST) {
    state = 'wrong';
    message = `The volume ${volume} holds a credential line for ${parsed.host}, not ${HOST}. Remove the volume or the file, then fill it again.`;
  } else if (parsed.username !== BITBUCKET_GIT_USER) {
    state = 'wrong';
    message = `The volume ${volume} holds a credential line for the git user name "${parsed.username}", not ${BITBUCKET_GIT_USER}. Remove the volume or the file, then fill it again.`;
  } else {
    state = 'ready';
    message = `The volume ${volume} holds a Bitbucket credential line for ${BITBUCKET_GIT_USER}.`;
  }
  return { volume, state, logins: parsed?.username ? [parsed.username] : [], message };
}

const NO_TOKEN = 'ACC has no Bitbucket token for this account. Paste one on the Settings page, under Accounts, first.';

export class BitbucketVolumeService {
  private readonly filling = new Set<string>();

  constructor(
    private readonly tools: VolumeTools,
    private readonly credentials: BitbucketCredentialsReader,
  ) {}

  /** Checks one account's volume. It never creates the volume and never reads the token. */
  async checkVolume(account: BitbucketAccount): Promise<LoginVolumeStatus> {
    const volume = account.loginStore;
    const status = (state: LoginVolumeState, message: string): LoginVolumeStatus => ({ volume, state, logins: [], message });
    const exists = await this.tools.exists(volume);
    if (typeof exists === 'string') return status('error', `ACC could not ask Docker about the volume ${volume}. Docker said: ${scrubSecrets(exists)}`);
    if (!exists) return volumeState(volume, null);
    if (!(await this.tools.imageStatus()).ready) {
      return status('unknown', `The volume ${volume} exists. ACC needs the ${this.tools.image} image to read it, and that image is not built yet.`);
    }
    try {
      const r = await this.tools.run({ slot: `bitbucket-check-${account.id}`, kind: BITBUCKET_CHECK_KIND, volume, target: CHECK_MOUNT, readonly: true, script: CHECK_SCRIPT });
      if (r.code !== 0) return status('error', `ACC could not read the credentials file in the volume ${volume}. The check said: ${scrubSecrets(firstLine(r.stderr)) || `exit ${r.code}`}`);
      return volumeState(volume, parseCheckOutput(r.stdout));
    } catch (err) {
      return status('error', `ACC could not read the volume ${volume}. ${scrubSecrets(errorText(err))}`);
    }
  }

  /** Plans the fill. It reads the volume and writes nothing. */
  async preview(account: BitbucketAccount): Promise<AccountFillPreview> {
    const volume = account.loginStore;
    const current = await this.checkVolume(account);
    const creds = this.credentials(account.id);
    const problems: string[] = [];
    const warnings: string[] = [];
    if (!creds) problems.push(NO_TOKEN);
    if (current.state === 'wrong' || current.state === 'error') problems.push(current.message);
    if (current.state === 'unknown') warnings.push(`ACC builds the ${this.tools.image} image first, which takes a few minutes. It then checks the volume and stops when it holds something else.`);
    if (current.state === 'missing' && !(await this.tools.imageStatus()).ready) warnings.push(`ACC builds the ${this.tools.image} image first, which takes a few minutes.`);
    if (current.state === 'ready') warnings.push(`The volume ${volume} already holds a credential line. ACC replaces it.`);
    const actions = [
      "ACC reads this account's saved Bitbucket API token. It reads no other account's token.",
      ...(current.state === 'missing' ? [`Docker creates the volume ${volume}, because it does not exist yet.`] : []),
      `ACC starts a throwaway container from ${this.tools.image}. The container mounts only the volume ${volume}, with no network access.`,
      `The container writes one line to ${TARGETS.bitbucket}/credentials: the git credential store line for https://${HOST}, with the git user name ${BITBUCKET_GIT_USER} and the saved token. The line travels over the container's standard input, never on a command line or in a log.`,
      'ACC sets the file\u2019s permissions to 600 and leaves its owner as the container\u2019s vscode user. It writes nothing else.',
      'ACC removes the container afterward. It keeps the token in no database, additional file, or log.',
      'ACC then reads the volume again to confirm that it holds the credential line.',
    ];
    // A new token has a new save time, which changes the plan. The key never depends on the token itself.
    const planKey = createHash('sha256')
      .update(JSON.stringify([account.id, volume, this.tools.image, current.state, current.logins, creds?.savedAt ?? null]))
      .digest('hex')
      .slice(0, 32);
    return { accountId: account.id, volume, actions, warnings, problems, planKey };
  }

  /**
   * Fills the volume after Dave confirmed the preview with its plan key. A
   * stale key or a preview with problems gives a ConflictError that carries
   * the new preview, and ACC writes nothing.
   */
  async fill(account: BitbucketAccount, planKey: string): Promise<FillResult> {
    if (this.filling.has(account.id)) throw new ConflictError('A fill of this account is already running. Wait for it to finish.');
    this.filling.add(account.id);
    try {
      const preview = await this.preview(account);
      if (preview.planKey !== planKey) {
        throw new ConflictError('The volume or the token changed after you saw the preview, so ACC wrote nothing. Check the new preview.', { preview });
      }
      if (preview.problems.length > 0) throw new ConflictError(preview.problems[0]!, { preview });
      const volume = account.loginStore;
      await this.tools.ensureImage();
      // Without the image, the preview could not see what the volume holds.
      const before = await this.checkVolume(account);
      if (!['missing', 'empty', 'ready'].includes(before.state)) return { ok: false, message: before.message, status: before };
      const creds = this.credentials(account.id);
      if (!creds) throw new ConflictError(NO_TOKEN, { preview });

      let failure: string | null = null;
      try {
        const r = await this.tools.run({
          slot: `bitbucket-fill-${account.id}`,
          kind: BITBUCKET_FILL_KIND,
          volume,
          target: TARGETS.bitbucket,
          script: fillScript(TARGETS.bitbucket),
          input: `${credentialLine(creds.username, creds.token)}\n`,
        });
        if (r.code !== 0 || !r.stdout.includes(FILLED)) {
          failure = `ACC could not write the credentials in the volume ${volume}. The container said: ${scrubSecrets(firstLine(r.stderr), creds.token) || `exit ${r.code}`}`;
        }
      } catch (err) {
        failure = scrubSecrets(errorText(err), creds.token);
      }
      const status = await this.checkVolume(account);
      if (failure) {
        this.tools.log('filling a Bitbucket volume failed', { account: account.id, volume, error: failure });
        return { ok: false, message: failure, status };
      }
      if (status.state !== 'ready') return { ok: false, message: `ACC wrote the file, but the check afterward found a problem. ${status.message}`, status };
      return { ok: true, message: `The volume ${volume} now holds the account's Bitbucket credential line.`, status };
    } finally {
      this.filling.delete(account.id);
    }
  }
}
