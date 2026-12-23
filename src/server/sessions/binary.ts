// Delivers the Claude binary into a project's container (spec section 6.6,
// item 3, and spike section 3).
//
// The SDK ships one native binary per platform in packages such as
// `@anthropic-ai/claude-agent-sdk-linux-x64`. npm installs only the package
// for ACC's own platform. ACC's image can add the others under a folder laid
// out as `<dir>/<platform>/claude`, such as `/opt/acc/claude/linux-arm64/claude`.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DockerClient } from './docker.js';
import type { RuntimeHandle } from './runtime-port.js';

const require = createRequire(import.meta.url);

/** Where binaries live inside containers. */
export const CONTAINER_BIN_DIR = '/tmp/acc';

export type LinuxPlatform = 'linux-x64' | 'linux-arm64' | 'linux-x64-musl' | 'linux-arm64-musl';

export function platformFor(arch: RuntimeHandle['arch'], libc: RuntimeHandle['libc']): LinuxPlatform {
  return `linux-${arch}${libc === 'musl' ? '-musl' : ''}` as LinuxPlatform;
}

export interface SdkManifest {
  version: string;
  platforms: Record<string, { binary: string; checksum: string; size: number }>;
}

/** Reads the SDK's manifest.json, which names the bundled Claude Code version. */
export function readSdkManifest(): SdkManifest {
  const sdkMain = require.resolve('@anthropic-ai/claude-agent-sdk');
  return JSON.parse(readFileSync(path.join(path.dirname(sdkMain), 'manifest.json'), 'utf8')) as SdkManifest;
}

export interface BinaryLocatorOptions {
  /** Folder with extra binaries as `<platform>/claude`. */
  extraDir?: string | null;
  /** Folders that hold `node_modules`, for tests. Defaults to Node's own lookup. */
  resolvePackage?: (name: string) => string | null;
}

/** Finds the local binary for a platform, or returns null. */
export function locateBinary(platform: LinuxPlatform, opts: BinaryLocatorOptions = {}): string | null {
  if (opts.extraDir) {
    const p = path.join(opts.extraDir, platform, 'claude');
    if (existsSync(p)) return p;
  }
  const pkg = `@anthropic-ai/claude-agent-sdk-${platform}`;
  const dir = (opts.resolvePackage ?? resolvePackageDir)(pkg);
  if (dir) {
    const p = path.join(dir, 'claude');
    if (existsSync(p)) return p;
  }
  return null;
}

function resolvePackageDir(name: string): string | null {
  try {
    return path.dirname(require.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

export interface BinaryDeliveryOptions extends BinaryLocatorOptions {
  docker: DockerClient;
  /** Defaults to the SDK's manifest. */
  manifest?: SdkManifest;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Copies the matching binary into containers once and remembers the result.
 * Two conversations that start together in one container share one copy.
 */
export class BinaryDelivery {
  private readonly inFlight = new Map<string, Promise<string>>();
  private manifestCache: SdkManifest | null;

  constructor(private readonly opts: BinaryDeliveryOptions) {
    this.manifestCache = opts.manifest ?? null;
  }

  get manifest(): SdkManifest {
    this.manifestCache ??= readSdkManifest();
    return this.manifestCache;
  }

  /** The binary's path inside every container. */
  containerPath(): string {
    return `${CONTAINER_BIN_DIR}/claude-${this.manifest.version}`;
  }

  /** Makes sure the binary is in the container and returns its path there. */
  ensure(handle: RuntimeHandle): Promise<string> {
    const key = `${handle.container}\n${this.manifest.version}`;
    let p = this.inFlight.get(key);
    if (!p) {
      p = this.deliver(handle).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, p);
    }
    return p;
  }

  private async deliver(handle: RuntimeHandle): Promise<string> {
    const { docker } = this.opts;
    const target = this.containerPath();
    const platform = platformFor(handle.arch, handle.libc);

    // Check first, because a copy takes about 17 seconds (spike section 3).
    const check = await docker.exec(handle.container, ['test', '-x', target], { user: handle.remoteUser });
    if (check.code === 0) return target;

    const local = locateBinary(platform, this.opts);
    if (!local) {
      throw new Error(
        `ACC has no Claude binary for ${platform}. Install @anthropic-ai/claude-agent-sdk-${platform}@<SDK version> ` +
          `or put the binary at <ACC_CLAUDE_BINARIES_DIR>/${platform}/claude.`,
      );
    }

    // The folder belongs to the remote user, so pid files can go there too.
    const mk = await docker.exec(handle.container, ['mkdir', '-p', `${CONTAINER_BIN_DIR}/pids`], { user: handle.remoteUser });
    if (mk.code !== 0) throw new Error(`Could not create ${CONTAINER_BIN_DIR} in ${handle.container}: ${mk.stderr.trim()}`);

    // Copy to a temporary name and rename, so a broken copy never looks complete.
    const partial = `${target}.partial-${process.pid}-${Date.now()}`;
    this.opts.log?.('copying the Claude binary into a container', { container: handle.container, platform, target });
    await docker.cp(local, handle.container, partial);
    const expected = this.manifest.platforms[platform]?.checksum;
    const script =
      `set -e; chmod 755 "$1"; ` +
      `if [ -n "$2" ] && command -v sha256sum >/dev/null 2>&1; then ` +
      `got=$(sha256sum "$1" | cut -d' ' -f1); ` +
      `if [ "$got" != "$2" ]; then rm -f "$1"; echo "checksum mismatch: $got" >&2; exit 3; fi; fi; ` +
      `mv -f "$1" "$3"`;
    const fin = await docker.exec(handle.container, ['sh', '-c', script, 'acc-install', partial, expected ?? '', target], { user: 'root' });
    if (fin.code !== 0) throw new Error(`Could not install the Claude binary in ${handle.container}: ${fin.stderr.trim()}`);
    const after = await docker.exec(handle.container, ['test', '-x', target], { user: handle.remoteUser });
    if (after.code !== 0) throw new Error(`The Claude binary is missing in ${handle.container} after the copy`);
    return target;
  }
}
