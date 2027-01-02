// The NAS remotes: each NAS account's SSH key, pinned host key, and connection
// test (spec section 6.11, item 5, and section 12, item 12, and Phase 8 spec
// section 5.3, item 3).
//
// The keys live in ACC_SSH_DIR, which is the acc-ssh volume in ACC's
// container, so they survive a rebuild. Each account has its own folder there,
// acc-nas-<id>/. An account that came from the older settings keeps its files
// in ACC_SSH_DIR itself. ACC writes only its own three files: acc_nas_ed25519,
// acc_nas_ed25519.pub, and acc_known_hosts. It never touches any other file.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { HostKeyCheckResult, NasKeyStatus, NasSettings, NasTestResult, ScannedHostKey } from '../../shared/creation.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import type { NasAccount } from '../accounts/store.js';
import { type ExecResult, knownHostsPathFor, run, shellQuote, type SshExecutor, type SshTarget } from './executors.js';

export const NAS_KEY_NAME = 'acc_nas_ed25519';
export const NAS_KEY_COMMENT = 'agent-command-center';

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})$/;
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const BASE_PATH = /^\/[A-Za-z0-9._@/ -]{0,250}$/;

/** Checks NAS settings. Each value ends up in an SSH command, so the rules are strict. */
export function validateNasSettings(s: NasSettings): NasSettings {
  const host = String(s.host ?? '').trim();
  const user = String(s.user ?? '').trim();
  const basePath = String(s.basePath ?? '').trim().replace(/\/+$/, '');
  const port = Number(s.port);
  if (!HOST.test(host)) throw new InvalidInputError('The NAS host must be a host name or an IP address.');
  if (!USER.test(user)) throw new InvalidInputError('The SSH user may hold only letters, digits, ".", "_", and "-".');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InvalidInputError('The SSH port must be a number from 1 to 65535.');
  if (!BASE_PATH.test(basePath) || basePath.split('/').includes('..') || basePath === '') {
    throw new InvalidInputError('The base path must be an absolute folder path on the NAS without "..".');
  }
  return { host, user, port, basePath };
}

/** Scans a host for its SSH host keys. Production uses `ssh-keyscan`. */
export interface HostKeyScanner {
  scan(host: string, port: number): Promise<ExecResult>;
}

/** Runs the real `ssh-keyscan`. */
export class SshKeyscanScanner implements HostKeyScanner {
  scan(host: string, port: number): Promise<ExecResult> {
    return run('ssh-keyscan', ['-p', String(port), '-T', '10', host], { timeoutMs: 15_000 });
  }
}

export interface NasServiceDeps {
  /** ACC's SSH folder. */
  sshDir: string;
  ssh: SshExecutor;
  hostKeyScanner: HostKeyScanner;
}

/** Gives each NAS account its own key folder and its own pinned host key. */
export class NasService {
  constructor(private readonly deps: NasServiceDeps) {}

  get sshDir(): string {
    return this.deps.sshDir;
  }

  for(account: Pick<NasAccount, 'settings' | 'loginStore'>): NasConnection {
    return new NasConnection(this.deps, account.settings, path.join(this.deps.sshDir, account.loginStore), account.loginStore !== '.');
  }
}

/** One NAS account's connection. */
export class NasConnection {
  constructor(
    private readonly deps: NasServiceDeps,
    private readonly nas: NasSettings,
    private readonly keyDir: string,
    /** False when the key files sit in ACC's SSH folder itself, which ACC never removes. */
    private readonly ownFolder: boolean,
  ) {}

  settings(): NasSettings {
    return this.nas;
  }

  keyPath(): string {
    return path.join(this.keyDir, NAS_KEY_NAME);
  }

  keyStatus(): NasKeyStatus {
    const priv = this.keyPath();
    const pubPath = `${priv}.pub`;
    const exists = existsSync(priv) && existsSync(pubPath);
    const publicKey = exists ? readFileSync(pubPath, 'utf8').trim() : null;
    return { exists, privateKeyPath: priv, publicKey, fingerprint: publicKey ? fingerprintOf(publicKey) : null };
  }

  /** Generates ACC's ed25519 key. An existing key stays unless `replace` is true. */
  generateKey(opts: { replace?: boolean } = {}): NasKeyStatus {
    if (this.keyStatus().exists && !opts.replace) {
      throw new ConflictError('ACC already has a key for this NAS account. Send "replace": true to make a new one. The NAS then needs the new public key.');
    }
    const { privateKey, publicKey } = generateOpenSshEd25519(NAS_KEY_COMMENT);
    mkdirSync(this.keyDir, { recursive: true, mode: 0o700 });
    const priv = this.keyPath();
    writeFileSync(priv, privateKey, { mode: 0o600 });
    chmodSync(priv, 0o600);
    writeFileSync(`${priv}.pub`, publicKey + '\n', { mode: 0o644 });
    return this.keyStatus();
  }

  target(): SshTarget {
    const s = this.settings();
    return { host: s.host, user: s.user, port: s.port, keyPath: this.keyPath() };
  }

  // ---- Host key pinning (milestone M23, spec section 12, item 73) ----
  //
  // ACC never accepts a NAS host key on its own. Dave checks the key's
  // fingerprint once in Settings and trusts it; after that, every ACC SSH
  // command (the connection test, the bare-repo create, the first push, and
  // a volume clone) refuses to proceed unless the live key still matches the
  // one Dave trusted.

  knownHostsPath(): string {
    return knownHostsPathFor(this.keyPath());
  }

  /** The host key Dave has trusted, or null when none is pinned yet. */
  pinnedHostKey(): ScannedHostKey | null {
    const p = this.knownHostsPath();
    if (!existsSync(p)) return null;
    const line = readFileSync(p, 'utf8').split('\n').find((l) => l.trim().length > 0);
    if (!line) return null;
    const fingerprint = fingerprintOfKnownHostsLine(line);
    const keyType = line.trim().split(/\s+/)[1];
    if (!fingerprint || !keyType) return null;
    return { keyType, fingerprint, line: line.trim() };
  }

  /**
   * Scans the NAS for its current host key and compares it with the one Dave
   * trusted. This is the single check behind both the Settings "Check host
   * key" button and every real SSH command ACC makes to the NAS.
   */
  async checkHostKey(): Promise<HostKeyCheckResult> {
    const s = this.settings();
    const pinned = this.pinnedHostKey();
    let scanRes: ExecResult;
    try {
      scanRes = await this.deps.hostKeyScanner.scan(s.host, s.port);
    } catch (err) {
      return { status: 'scan-failed', ok: false, message: `ACC could not reach ${s.host}:${s.port} to read its host key. ${(err as Error).message}`, pinned, scanned: null };
    }
    const scanned = scanRes.code === 0 ? parseHostKeyScan(s.host, s.port, scanRes.stdout) : null;
    if (!scanned) {
      return {
        status: 'scan-failed',
        ok: false,
        message: `ACC could not read a host key from ${s.host}:${s.port}. Check the NAS address and port, and that SSH is enabled.`,
        pinned,
        scanned: null,
      };
    }
    if (!pinned) {
      return {
        status: 'no-key',
        ok: false,
        message: `ACC has not trusted a host key for ${s.host}:${s.port} yet. It currently offers ${scanned.keyType} ${scanned.fingerprint}. Check this with the NAS, then trust it on the Settings page, under Accounts.`,
        pinned: null,
        scanned,
      };
    }
    if (pinned.line === scanned.line) {
      return { status: 'match', ok: true, message: `The NAS host key matches the one ACC trusted: ${scanned.keyType} ${scanned.fingerprint}.`, pinned, scanned };
    }
    return {
      status: 'changed',
      ok: false,
      message: `The NAS host key changed. ACC trusted ${pinned.keyType} ${pinned.fingerprint}, but ${s.host}:${s.port} now offers ${scanned.keyType} ${scanned.fingerprint}. Check with the NAS before you trust the new key. Trust it again only if this change is expected.`,
      pinned,
      scanned,
    };
  }

  /**
   * Trusts the host key that Dave saw. ACC scans the NAS again and refuses when
   * the key's fingerprint is not the one that Dave confirmed.
   */
  async trustHostKey(fingerprint: string): Promise<HostKeyCheckResult> {
    const result = await this.checkHostKey();
    if (!result.scanned) throw new ConflictError(result.message, { result });
    if (result.scanned.fingerprint !== fingerprint.trim()) {
      throw new ConflictError(`The NAS now offers ${result.scanned.keyType} ${result.scanned.fingerprint}, which is not the key you confirmed. ACC trusted nothing.`, { result });
    }
    mkdirSync(this.keyDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.knownHostsPath(), `${result.scanned.line}\n`, { mode: 0o600 });
    return { status: 'match', ok: true, message: `ACC now trusts the NAS host key: ${result.scanned.keyType} ${result.scanned.fingerprint}.`, pinned: result.scanned, scanned: result.scanned };
  }

  /** Forgets the trusted host key, so Dave must check and trust it again before the next SSH command. */
  removeHostKey(): void {
    rmSync(this.knownHostsPath(), { force: true });
  }

  /** ACC's files for this account that exist now. */
  files(): string[] {
    return [this.keyPath(), `${this.keyPath()}.pub`, this.knownHostsPath()].filter((f) => existsSync(f));
  }

  /** Deletes ACC's own files for this account, and the account's folder when it is empty then. */
  removeFiles(): void {
    for (const f of this.files()) rmSync(f, { force: true });
    if (!this.ownFolder || !existsSync(this.keyDir)) return;
    try {
      rmdirSync(this.keyDir);
    } catch {
      // Someone put another file in the folder. ACC leaves it.
    }
  }

  /** Throws with `checkHostKey`'s message unless the live key matches the trusted one. Every real NAS SSH command calls this first. */
  async requireTrustedHostKey(): Promise<void> {
    const result = await this.checkHostKey();
    if (!result.ok) throw new ConflictError(result.message);
  }

  /** Runs one read-only command on the NAS after the host key check. */
  private async read(cmd: string): Promise<ExecResult> {
    if (!this.keyStatus().exists) throw new ConflictError('The NAS account has no key yet. Make one on the Settings page, under Accounts, and add it to the NAS first.');
    await this.requireTrustedHostKey();
    return this.deps.ssh.run(this.target(), cmd, { timeoutMs: 20_000 });
  }

  /** The names of the bare repos in the base path, such as "notes.git". A bare repo holds a HEAD file. */
  async listRepos(): Promise<string[]> {
    const s = this.settings();
    const r = await this.read(`cd ${shellQuote(s.basePath)} && for d in *; do if [ -f "$d/HEAD" ]; then printf '%s\\n' "$d"; fi; done`);
    if (r.code !== 0) throw new ConflictError(`ACC could not list the folder ${s.basePath} on ${s.host}. The NAS answered with exit code ${r.code}.`);
    return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  /** Whether git would find a repo at this path. Null means that ACC could not find out. */
  async hasRepo(repoPath: string): Promise<boolean | null> {
    const heads = ['/HEAD', '/.git/HEAD', '.git/HEAD'].map((end) => `[ -f ${shellQuote(`${repoPath.replace(/\/+$/, '')}${end}`)} ]`);
    const r = await this.read(`if ${heads.join(' || ')}; then echo ACC_REPO_OK; else echo ACC_REPO_MISSING; fi`);
    return r.stdout.includes('ACC_REPO_OK') ? true : r.stdout.includes('ACC_REPO_MISSING') ? false : null;
  }

  /**
   * What the NAS holds at a repo path: a bare repo, something else, or
   * nothing. It also says whether the base path exists.
   */
  async repoState(repoPath: string): Promise<{ state: 'repo' | 'other' | 'missing'; basePathExists: boolean }> {
    const q = shellQuote(repoPath);
    const r = await this.read(
      `if [ -f ${shellQuote(`${repoPath}/HEAD`)} ]; then echo ACC_REPO; elif [ -e ${q} ]; then echo ACC_OTHER; else echo ACC_MISSING; fi; ` +
        `if [ -d ${shellQuote(this.nas.basePath)} ]; then echo ACC_BASE_OK; fi`,
    );
    const state = r.stdout.includes('ACC_REPO') ? 'repo' : r.stdout.includes('ACC_OTHER') ? 'other' : r.stdout.includes('ACC_MISSING') ? 'missing' : null;
    if (r.code !== 0 || !state) throw new ConflictError(`ACC could not look for ${repoPath} on ${this.nas.host}. SSH exited with code ${r.code}.`);
    return { state, basePathExists: r.stdout.includes('ACC_BASE_OK') };
  }

  /** Creates a bare repo and every missing folder above it, after the host key check. */
  async createRepo(repoPath: string, branch: string): Promise<void> {
    await this.requireTrustedHostKey();
    const r = await this.deps.ssh.run(this.target(), createRepoCommand(repoPath, branch), { timeoutMs: 60_000 });
    if (r.code !== 0) throw new ConflictError(r.stderr.trim().split(/\r?\n/)[0]?.slice(0, 300) || `SSH exited with code ${r.code}.`);
  }

  /** The ssh URL of a bare repo in the base path. */
  repoUrl(name: string): string {
    return this.urlOf(`${this.nas.basePath.replace(/\/+$/, '')}/${name}`);
  }

  /** The ssh URL of a repo path on the NAS. */
  urlOf(repoPath: string): string {
    const s = this.nas;
    return `ssh://${s.user}@${s.host}${s.port === 22 ? '' : `:${s.port}`}${repoPath}`;
  }

  /** Tests the connection, git on the NAS, and the base path. */
  async test(): Promise<NasTestResult> {
    const s = this.settings();
    if (!this.keyStatus().exists) {
      return { ok: false, message: 'ACC has no NAS key yet. Generate one first.', setupSteps: setupSteps(s, null), gitVersion: null, basePathExists: null };
    }
    try {
      await this.requireTrustedHostKey();
    } catch (err) {
      return { ok: false, message: (err as Error).message, setupSteps: setupSteps(s, this.keyStatus().publicKey), gitVersion: null, basePathExists: null };
    }
    const cmd = `git --version && if test -d ${shellQuote(s.basePath)}; then echo ACC_BASE_OK; else echo ACC_BASE_MISSING; fi`;
    let res;
    try {
      res = await this.deps.ssh.run(this.target(), cmd, { timeoutMs: 20_000 });
    } catch (err) {
      return { ok: false, message: (err as Error).message, setupSteps: setupSteps(s, this.keyStatus().publicKey), gitVersion: null, basePathExists: null };
    }
    const gitVersion = /git version (\S+)/.exec(res.stdout)?.[1] ?? null;
    const basePathExists = res.stdout.includes('ACC_BASE_OK') ? true : res.stdout.includes('ACC_BASE_MISSING') ? false : null;
    if (res.code === 0 && gitVersion && basePathExists) {
      return { ok: true, message: `ACC reached ${s.user}@${s.host}. The NAS has git ${gitVersion}, and the base path exists.`, setupSteps: [], gitVersion, basePathExists };
    }
    let message: string;
    if (res.code === 255) message = `ACC could not sign in to ${s.user}@${s.host} over SSH.`;
    else if (!gitVersion) message = 'ACC signed in, but the NAS has no git command.';
    else message = `ACC signed in, but the base path ${s.basePath} does not exist.`;
    return { ok: false, message, setupSteps: setupSteps(s, this.keyStatus().publicKey), gitVersion, basePathExists };
  }
}

/** The shell command that creates a bare repo on the NAS. It stops when the path exists. */
export function createRepoCommand(repoPath: string, branch: string): string {
  const q = shellQuote(repoPath);
  return (
    `if test -e ${q}; then echo "ACC: ${repoPath.replace(/["\\$`]/g, '')} already exists." >&2; exit 3; fi && ` +
    `mkdir -p ${shellQuote(path.posix.dirname(repoPath))} && git init --bare -q ${q} && git --git-dir=${q} symbolic-ref HEAD ${shellQuote(`refs/heads/${branch}`)}`
  );
}

/** The steps to enable SSH and the Git Server package on a Synology NAS. */
export function setupSteps(s: NasSettings, publicKey: string | null): string[] {
  return [
    'Open DSM on the Synology and go to Control Panel, then Terminal & SNMP.',
    `Turn on "Enable SSH service" and keep port ${s.port}.`,
    'Open Package Center, install the Git Server package, and open it.',
    `In Git Server, give the user ${s.user} permission to use git.`,
    'In Control Panel, go to User & Group, then Advanced, and turn on the user home service.',
    `Sign in to the NAS as ${s.user} and create the folder ~/.ssh with mode 700.`,
    publicKey
      ? `Add this line to ~/.ssh/authorized_keys on the NAS and set that file to mode 600: ${publicKey}`
      : 'Generate ACC\'s key on this page, then add its public key to ~/.ssh/authorized_keys on the NAS with mode 600.',
    `Make sure the home folder of ${s.user} is not writable by others, because SSH refuses keys in such a folder.`,
    `Create the base folder ${s.basePath} on the NAS if it does not exist.`,
    'Check the account again.',
  ];
}

// ---- OpenSSH key format ----

function sshString(buf: Buffer | string): Buffer {
  const b = typeof buf === 'string' ? Buffer.from(buf) : buf;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

function sha256FingerprintOfBlob(base64Blob: string): string {
  const digest = createHash('sha256').update(Buffer.from(base64Blob, 'base64')).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/** Returns the OpenSSH "SHA256:" fingerprint of a public key line ("type base64 comment"). */
export function fingerprintOf(publicKeyLine: string): string | null {
  const blob = publicKeyLine.trim().split(/\s+/)[1];
  if (!blob) return null;
  return sha256FingerprintOfBlob(blob);
}

/** Returns the OpenSSH "SHA256:" fingerprint of a known_hosts line ("host type base64"). */
export function fingerprintOfKnownHostsLine(line: string): string | null {
  const blob = line.trim().split(/\s+/)[2];
  if (!blob) return null;
  return sha256FingerprintOfBlob(blob);
}

/** The host key types ssh-keyscan may report, ranked from most to least preferred. */
const KEY_TYPE_RANK: Record<string, number> = {
  'ssh-ed25519': 0,
  'ecdsa-sha2-nistp256': 1,
  'ecdsa-sha2-nistp384': 1,
  'ecdsa-sha2-nistp521': 1,
  'rsa-sha2-512': 2,
  'rsa-sha2-256': 2,
  'ssh-rsa': 2,
};

/**
 * Picks the best key from `ssh-keyscan`'s output and builds the known_hosts
 * line ACC would pin for it. ACC writes the host part itself, using the
 * bracketed `[host]:port` form for a non-default port, because ssh-keyscan's
 * own host column does not carry the port.
 */
export function parseHostKeyScan(host: string, port: number, stdout: string): ScannedHostKey | null {
  const candidates: { keyType: string; blob: string }[] = [];
  for (const raw of stdout.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    const keyType = parts[1];
    const blob = parts[2];
    if (!keyType || !blob || !(keyType in KEY_TYPE_RANK)) continue;
    candidates.push({ keyType, blob });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => KEY_TYPE_RANK[a.keyType]! - KEY_TYPE_RANK[b.keyType]!);
  const picked = candidates[0]!;
  const hostPart = port === 22 ? host : `[${host}]:${port}`;
  const line = `${hostPart} ${picked.keyType} ${picked.blob}`;
  const fingerprint = fingerprintOfKnownHostsLine(line);
  if (!fingerprint) return null;
  return { keyType: picked.keyType, fingerprint, line };
}

/**
 * Generates an ed25519 key pair in OpenSSH's own formats with Node's crypto,
 * so ACC needs no ssh-keygen. The private key is unencrypted, like a key
 * made with `ssh-keygen -N ''`.
 */
export function generateOpenSshEd25519(comment: string): { privateKey: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string };
  const seed = Buffer.from(jwk.d, 'base64url');
  const pub = Buffer.from(jwk.x, 'base64url');
  const keyType = 'ssh-ed25519';
  const pubBlob = Buffer.concat([sshString(keyType), sshString(pub)]);

  const check = randomBytes(4).readUInt32BE();
  let priv = Buffer.concat([
    uint32(check),
    uint32(check),
    sshString(keyType),
    sshString(pub),
    sshString(Buffer.concat([seed, pub])),
    sshString(comment),
  ]);
  const pad: number[] = [];
  for (let i = 1; (priv.length + pad.length) % 8 !== 0; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);

  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    uint32(1),
    sshString(pubBlob),
    sshString(priv),
  ]).toString('base64');
  const lines = body.match(/.{1,70}/g) ?? [];
  return {
    privateKey: ['-----BEGIN OPENSSH PRIVATE KEY-----', ...lines, '-----END OPENSSH PRIVATE KEY-----', ''].join('\n'),
    publicKey: `${keyType} ${pubBlob.toString('base64')} ${comment}`,
  };
}
