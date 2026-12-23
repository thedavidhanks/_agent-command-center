// The shared bitbucket-config volume (milestone M24, spec sections 6.10,
// item 6, and 12, item 51).
//
// The "Bitbucket login" add-on mounts this one volume into every ACC
// container that picks it (containers/<slug> definitions in
// src/server/runtime/definitions.ts). The add-on's own GIT_CONFIG_* env vars
// point git's credential helper at a "store" file inside that volume
// (TARGETS.bitbucket + "/credentials"). This module reports what the volume
// holds and fills it from the Bitbucket token that Settings already stores
// (milestone M19), after Dave confirms a preview.
//
// Safety rules in code, mirrored from accounts/gh-volumes.ts:
//   1. The status check reads only the credentials file, in a throwaway
//      container that mounts that one volume read-only, with no network. The
//      container never echoes the file's raw text: its script extracts only
//      the git user name and the host through shell parameter expansion, so
//      a malformed or unexpected file can't leak a token no matter its shape.
//      A missing volume is never mounted, because a mount would create it.
//   2. The fill writes exactly one line: the git credential store line for
//      https://bitbucket.org. It refuses when there is no stored Bitbucket
//      token, and when the work identity still holds its ship-time
//      placeholder, because every Bitbucket commit uses that identity (spec
//      section 6.10, item 5).
//   3. The token reaches the throwaway container only over stdin, inside a
//      line that ACC already percent-encodes, so neither a literal ":" nor a
//      literal "@" inside the username or the token can be mistaken for the
//      line's own separators.
//   4. The fill container runs with --cap-drop ALL, --security-opt
//      no-new-privileges, --user vscode, and no network, and it mounts only
//      the bitbucket-config volume. ACC never stores the token in SQLite, a
//      second file, or a log.
//   5. The confirm call must carry the preview's plan key. ACC checks the
//      volume again and answers 409 with the new preview when anything
//      changed.
import { createHash, randomBytes } from 'node:crypto';
import type {
  BitbucketFillPreview,
  BitbucketFillResult,
  BitbucketImageStatus,
  BitbucketVolumeReport,
  BitbucketVolumeState,
  BitbucketVolumeStatus,
} from '../../shared/bitbucket.js';
import type { Instance } from '../config.js';
import { ConflictError } from '../git/errors.js';
import { LABELS, TARGETS, VSCODE_USER } from '../runtime/constants.js';
import type { Docker } from '../runtime/docker.js';
import { firstLine } from '../runtime/docker.js';
import { scrubSecrets } from '../accounts/gh-volumes.js';
import { BITBUCKET_GIT_USER } from './client.js';

/** One account's Bitbucket credentials, from BitbucketService.gitCredentials(). Null when no token is saved. */
export type BitbucketCredentialsReader = () => { username: string; token: string } | null;

export interface BitbucketVolumeServiceOptions {
  docker: Docker;
  instance: Instance;
  /** The shared volume's name (spec section 6.10, item 6). */
  volume: () => string;
  credentials: BitbucketCredentialsReader;
  /** True while the work identity still holds its ship-time placeholder (milestone M23). */
  workIdentityIsPlaceholder: () => boolean;
  /** The image of the throwaway containers. It must have sh. */
  image: string;
  /** Labels added to every container, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  /** Builds the image when Dave asks. The runtime manager's buildRunner. */
  buildImage?: () => Promise<void>;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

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

/** Decides the volume's state from what the check found. */
export function volumeState(input: { volume: string; exists: boolean; parsed: ParsedCheck | null }): Pick<
  BitbucketVolumeStatus,
  'hasCredentials' | 'username' | 'host' | 'state' | 'message'
> {
  const { volume } = input;
  if (!input.exists) {
    return {
      hasCredentials: false,
      username: null,
      host: null,
      state: 'missing',
      message: `Docker has no volume named ${volume}. Filling it creates the volume and writes the credential line.`,
    };
  }
  const parsed = input.parsed;
  let state: BitbucketVolumeState;
  let message: string;
  if (!parsed || !parsed.present) {
    state = 'empty';
    message = `The volume ${volume} exists but holds no Bitbucket credentials. Fill it so ACC containers with the Bitbucket login add-on can reach Bitbucket.`;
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
  return { hasCredentials: Boolean(parsed?.present && !parsed.badShape), username: parsed?.username ?? null, host: parsed?.host ?? null, state, message };
}

export class BitbucketVolumeService {
  private last: BitbucketVolumeReport | null = null;
  private building: Promise<void> | null = null;
  private buildError: string | null = null;
  private filling = false;
  private readonly now: () => Date;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: BitbucketVolumeServiceOptions) {
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? (() => {});
  }

  private labels(kind: string): string[] {
    const out = ['--label', `${LABELS.kind}=${kind}`, '--label', `${LABELS.instance}=${this.o.instance}`];
    for (const [k, v] of Object.entries(this.o.extraLabels ?? {})) out.push('--label', `${k}=${v}`);
    return out;
  }

  private containerName(kind: 'check' | 'fill'): string {
    return `${this.o.instance === 'daily' ? 'acc' : 'acc-dev'}-bitbucket-${kind}-${randomBytes(4).toString('hex')}`;
  }

  private async removeContainer(name: string): Promise<void> {
    try {
      await this.o.docker.raw(['rm', '-f', name], { timeoutMs: 20_000 });
    } catch (err) {
      this.log('could not remove a Bitbucket volume container', { name, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------------------------------------------------------------------------
  // The image

  async imageStatus(): Promise<BitbucketImageStatus> {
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
  async buildImage(): Promise<BitbucketImageStatus> {
    if (!this.o.buildImage) throw new ConflictError('ACC has no way to build the image here.');
    if (!this.building) {
      const status = await this.imageStatus();
      if (status.ready) return status;
      this.buildError = null;
      this.building = this.o
        .buildImage()
        .catch((err: unknown) => {
          this.buildError = err instanceof Error ? err.message : String(err);
          this.log('building the image for the Bitbucket volume failed', { error: this.buildError });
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

  /** Checks the volume. It never creates the volume and never reads the token. */
  async checkVolume(imageReady?: boolean): Promise<BitbucketVolumeStatus> {
    const volume = this.o.volume();
    const status = (exists: boolean | null, state: BitbucketVolumeState, message: string): BitbucketVolumeStatus => ({
      volume,
      exists,
      hasCredentials: false,
      username: null,
      host: null,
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
    if (!exists) return { volume, exists: false, ...volumeState({ volume, exists: false, parsed: null }) };
    const ready = imageReady ?? (await this.imageStatus()).ready;
    if (!ready) {
      return status(true, 'unknown', `The volume ${volume} exists. ACC needs the ${this.o.image} image to read it, and that image is not built yet.`);
    }

    const name = this.containerName('check');
    const args = [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      ...this.labels(BITBUCKET_CHECK_KIND),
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
      if (r.code !== 0) {
        return status(true, 'error', `ACC could not read the credentials file in the volume ${volume}. The check said: ${scrubSecrets(firstLine(r.stderr)) || `exit ${r.code}`}`);
      }
      const parsed = parseCheckOutput(r.stdout);
      return { volume, exists: true, ...volumeState({ volume, exists: true, parsed }) };
    } finally {
      await this.removeContainer(name);
    }
  }

  /** The status of the volume. ACC keeps the last report until Dave checks again or a fill runs. */
  async report(refresh = false): Promise<BitbucketVolumeReport> {
    if (this.last && !refresh) return { ...this.last, image: await this.imageStatus() };
    const image = await this.imageStatus();
    const status = await this.checkVolume(image.ready);
    this.last = { checkedAt: this.now().toISOString(), image, status };
    return this.last;
  }

  // ---------------------------------------------------------------------------
  // The fill

  /** Plans the fill. It reads the volume and writes nothing. */
  async preview(): Promise<BitbucketFillPreview> {
    const volume = this.o.volume();
    const current = await this.checkVolume();
    this.last = this.last ? { ...this.last, checkedAt: this.now().toISOString(), status: current } : this.last;

    const problems: string[] = [];
    const warnings: string[] = [];
    const creds = this.o.credentials();
    if (!creds) problems.push('ACC has no Bitbucket token yet. Save one in the Bitbucket section of Settings first.');
    if (this.o.workIdentityIsPlaceholder()) {
      problems.push(
        'Filling the Bitbucket login volume needs the real work identity, not the placeholder, because every Bitbucket commit uses it. Set it on the Settings page, under Accounts, or in the private defaults file.',
      );
    }
    if (current.state === 'wrong' || current.state === 'error') problems.push(current.message);
    if (current.state === 'unknown') problems.push(`Build the ${this.o.image} image first. ACC needs it to check and fill the volume.`);
    if (current.state === 'ready') warnings.push(`The volume ${volume} already holds a credential line. ACC replaces it.`);

    const actions = [
      'ACC reads the Bitbucket API token that Settings already stores. It reads no other value.',
      ...(current.state === 'missing' ? [`Docker creates the volume ${volume}, because it does not exist yet.`] : []),
      `ACC starts a throwaway container from ${this.o.image}. The container mounts only the volume ${volume}, with no network access.`,
      `The container writes one line to ${TARGETS.bitbucket}/credentials: the git credential store line for https://${HOST}, with the git user name ${BITBUCKET_GIT_USER} and the stored token. The line travels over the container's standard input, never on a command line or in a log.`,
      'ACC sets the file\u2019s permissions to 600 and leaves its owner as the container\u2019s vscode user. It writes nothing else.',
      'ACC removes the container afterward. It keeps the token in no database, additional file, or log.',
      `ACC then reads the volume again to confirm that it holds the credential line.`,
    ];
    const planKey = createHash('sha256')
      .update(JSON.stringify([volume, this.o.image, current.state, current.exists, current.username, current.host, current.hasCredentials, Boolean(creds)]))
      .digest('hex')
      .slice(0, 32);
    return { volume, username: BITBUCKET_GIT_USER, actions, warnings, problems, current, planKey };
  }

  /**
   * Fills the volume after Dave confirmed the preview with its plan key. A
   * stale key or a preview with problems gives a ConflictError that carries
   * the new preview, and ACC writes nothing.
   */
  async fill(planKey: string): Promise<{ preview: BitbucketFillPreview; result: BitbucketFillResult }> {
    if (this.filling) throw new ConflictError('A fill is already running. Wait for it to finish.');
    this.filling = true;
    try {
      const preview = await this.preview();
      if (preview.planKey !== planKey) {
        throw new ConflictError('The volume changed after you saw the preview, so ACC wrote nothing. Check the new preview.', { preview });
      }
      if (preview.problems.length > 0) throw new ConflictError(preview.problems[0]!, { preview });
      const volume = this.o.volume();
      if (volume !== preview.volume) throw new ConflictError('The volume changed. Check the new preview.', { preview });

      const creds = this.o.credentials();
      if (!creds) throw new ConflictError('ACC has no Bitbucket token yet. Save one in the Bitbucket section of Settings first.', { preview });

      let token: string | null = creds.token;
      let failure: string | null = null;
      const name = this.containerName('fill');
      try {
        const line = credentialLine(creds.username, creds.token);
        const args = [
          'run',
          '--rm',
          '-i',
          '--name',
          name,
          ...this.labels(BITBUCKET_FILL_KIND),
          '--network',
          'none',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--user',
          VSCODE_USER,
          '--mount',
          `type=volume,source=${volume},target=${TARGETS.bitbucket}`,
          '--entrypoint',
          'sh',
          this.o.image,
          '-c',
          fillScript(TARGETS.bitbucket),
        ];
        const r = await this.o.docker.raw(args, { input: `${line}\n`, holdStdin: true, timeoutMs: 60_000 });
        if (r.code !== 0 || !r.stdout.includes(FILLED)) {
          failure = `ACC could not write the credentials in the volume ${volume}. The container said: ${scrubSecrets(firstLine(r.stderr), token) || `exit ${r.code}`}`;
        }
      } catch (err) {
        failure = scrubSecrets(err instanceof Error ? err.message : String(err), token);
      } finally {
        token = null;
        await this.removeContainer(name);
      }

      const status = await this.checkVolume();
      this.last = this.last ? { ...this.last, checkedAt: this.now().toISOString(), status } : this.last;
      if (failure) {
        this.log('filling the Bitbucket volume failed', { volume, error: failure });
        return { preview, result: { ok: false, message: failure, status } };
      }
      if (status.state !== 'ready') {
        return { preview, result: { ok: false, message: `ACC wrote the file, but the check afterward found a problem. ${status.message}`, status } };
      }
      return {
        preview,
        result: { ok: true, message: `The volume ${volume} now holds a Bitbucket credential line. ACC containers with the Bitbucket login add-on can now reach Bitbucket.`, status },
      };
    } finally {
      this.filling = false;
    }
  }
}
