// The NAS remote: settings, ACC's SSH key, and the connection test (spec
// section 6.11, item 5, and section 12, item 12).
//
// The key lives in ACC_SSH_DIR, which is the acc-ssh volume in ACC's
// container, so it survives a rebuild. ACC writes only its own two files
// there, acc_nas_ed25519 and acc_nas_ed25519.pub, and its own known hosts
// file. It never touches any other file in that folder.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { NasKeyStatus, NasSettings, NasTestResult } from '../../shared/creation.js';
import { ConflictError, InvalidInputError } from '../git/errors.js';
import type { Settings } from '../settings.js';
import { shellQuote, type SshExecutor, type SshTarget } from './executors.js';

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

export class NasService {
  constructor(
    private readonly deps: { settings: Settings; sshDir: string; ssh: SshExecutor },
  ) {}

  get sshDir(): string {
    return this.deps.sshDir;
  }

  settings(): NasSettings {
    const s = this.deps.settings;
    return { host: s.get('nas.host'), user: s.get('nas.user'), port: s.get('nas.port'), basePath: s.get('nas.basePath') };
  }

  saveSettings(patch: Partial<NasSettings>): NasSettings {
    const next = validateNasSettings({ ...this.settings(), ...patch });
    this.deps.settings.set('nas.host', next.host);
    this.deps.settings.set('nas.user', next.user);
    this.deps.settings.set('nas.port', next.port);
    this.deps.settings.set('nas.basePath', next.basePath);
    return next;
  }

  keyPath(): string {
    return path.join(this.deps.sshDir, NAS_KEY_NAME);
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
      throw new ConflictError('ACC already has a NAS key. Send "replace": true to make a new one. The NAS then needs the new public key.');
    }
    const { privateKey, publicKey } = generateOpenSshEd25519(NAS_KEY_COMMENT);
    mkdirSync(this.deps.sshDir, { recursive: true, mode: 0o700 });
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

  /** Tests the connection, git on the NAS, and the base path. */
  async test(): Promise<NasTestResult> {
    const s = this.settings();
    if (!this.keyStatus().exists) {
      return { ok: false, message: 'ACC has no NAS key yet. Generate one first.', setupSteps: setupSteps(s, null), gitVersion: null, basePathExists: null };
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
    'Press "Test connection" again.',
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

/** Returns the OpenSSH "SHA256:" fingerprint of a public key line. */
export function fingerprintOf(publicKeyLine: string): string | null {
  const blob = publicKeyLine.trim().split(/\s+/)[1];
  if (!blob) return null;
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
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
