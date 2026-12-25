// Finds and proves the host path of the workspace (Phase 8 spec section 4.3,
// step 0, item 2).
//
// 1. HOST_WORKSPACE_DIR wins when it is set.
// 2. Otherwise ACC inspects its own container and reads the source of the
//    mount that holds the workspace.
// 3. ACC proves a path before it uses it. A short-lived container mounts the
//    path read-only and lists its top level. ACC compares that list with its
//    own view of the workspace.
//
// The proof can't write a marker file. The mount is read-only, and ACC must
// not write to the workspace without a preview (CLAUDE.md, rule 2). One file
// that both sides have, such as CLAUDE.md, proves little, because another
// folder can hold the same name. The proof therefore compares every top-level
// entry: its name, type, size, modification time, and change time. A copy gets
// new change times, so even an exact copy of the workspace fails the proof.
// The workspace folder itself is one of the entries, so the proof also works
// for an empty workspace.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Instance } from '../config.js';
import { hostFlavorOf, normalizeHostPath, normalizeHostWorkspaceDir } from '../paths.js';
import { LABELS } from '../runtime/constants.js';
import { desktopHostPath, firstLine, parseInspect, type ContainerInfo, type Docker, type MountInfo } from '../runtime/docker.js';

const PROOF_MOUNT = '/acc-host-path-check';
/** The kind label of the proof container. */
export const PROOF_KIND = 'setup-host-path';
/** Prints type, modification time, change time, size, and name for the folder and each of its entries. */
export const PROOF_SCRIPT = `cd ${PROOF_MOUNT} && find . -maxdepth 1 -exec stat --printf '%F|%Y|%Z|%s|%n\\0' {} +`;

/**
 * Turns the source of a bind mount into the path that the host uses. Docker
 * Desktop can report its virtual machine's view of a host folder:
 *   1. /run/desktop/mnt/host/c/Users/... on Windows.
 *   2. /host_mnt/c/Users/... on Windows with older versions.
 *   3. /host_mnt/Users/... on macOS.
 * A trailing "/.." comes from the dev container's ${localWorkspaceFolder}/...
 */
export function hostPathFromMountSource(source: string): string {
  let p = desktopHostPath(source.trim());
  const drive = /^\/host_mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
  if (drive) p = `${drive[1]!.toLowerCase()}:\\${drive[2] ?? ''}`;
  else if (p.startsWith('/host_mnt/')) p = p.slice('/host_mnt'.length);
  return normalizeHostPath(p);
}

/** The mount that holds a folder: the one with the longest matching destination. */
export function mountHolding(mounts: MountInfo[], folder: string): { mount: MountInfo; rel: string } | null {
  let best: { mount: MountInfo; rel: string } | null = null;
  for (const mount of mounts) {
    const rel = path.posix.relative(mount.destination, folder);
    if (rel === '..' || rel.startsWith('../')) continue;
    if (!best || rel.length < best.rel.length) best = { mount, rel };
  }
  return best;
}

function joinHost(root: string, rel: string): string {
  if (!rel) return root;
  return (hostFlavorOf(root) === 'win32' ? path.win32 : path.posix).join(root, ...rel.split('/'));
}

/** ACC's own container ID from its mount table. It works when Compose overrides the hostname. */
export function containerIdFromMountInfo(text: string): string | null {
  return /\/containers\/([0-9a-f]{64})\/(?:hostname|hosts|resolv\.conf)\s/.exec(text)?.[1] ?? null;
}

function ownMountInfo(): string {
  try {
    return readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return '';
  }
}

/** One top-level entry as "type|mtime|ctime|size". A folder's size depends on the file system, so it is left out. */
type Snapshot = Map<string, string>;

function entryKey(type: string, mtime: string, ctime: string, size: string): string {
  return [type, mtime, ctime, type === 'd' ? '' : size].join('|');
}

/** ACC's own view of the workspace's top level. An entry that is its own mount maps to null. */
export function localSnapshot(dir: string): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const root = lstatSync(dir, { bigint: true });
  const read = (name: string) => {
    const st = name === '.' ? root : lstatSync(path.join(dir, name), { bigint: true, throwIfNoEntry: false });
    if (!st) return;
    // ACC's container can mount something else over an entry, which the host's folder does not show.
    if (st.dev !== root.dev) return void out.set(name, null);
    const type = st.isDirectory() ? 'd' : st.isFile() ? 'f' : st.isSymbolicLink() ? 'l' : 'o';
    out.set(name, entryKey(type, String(st.mtimeNs / 1_000_000_000n), String(st.ctimeNs / 1_000_000_000n), String(st.size)));
  };
  for (const name of ['.', ...readdirSync(dir)]) read(name);
  return out;
}

/** Parses the proof container's output. */
export function parseProof(stdout: string): Snapshot {
  const out: Snapshot = new Map();
  for (const line of stdout.split('\0')) {
    const m = /^([^|]*)\|(-?\d+)\|(-?\d+)\|(\d+)\|([\s\S]+)$/.exec(line);
    if (!m) continue;
    const type = m[1]!.startsWith('regular') ? 'f' : m[1] === 'directory' ? 'd' : m[1] === 'symbolic link' ? 'l' : 'o';
    out.set(m[5] === '.' ? '.' : m[5]!.replace(/^\.\//, ''), entryKey(type, m[2]!, m[3]!, m[4]!));
  }
  return out;
}

/**
 * Compares the container's list with ACC's lists from before and after the
 * container ran. An entry that changed in between proves nothing, so it is
 * left out. Returns how many entries matched, or null for a mismatch.
 */
export function compareSnapshots(before: Map<string, string | null>, seen: Snapshot, after: Map<string, string | null>): number | null {
  let matched = 0;
  for (const [name, key] of before) {
    if (key === null || after.get(name) !== key) continue;
    if (seen.get(name) !== key) return null;
    matched++;
  }
  for (const name of seen.keys()) if (!before.has(name) && !after.has(name)) return null;
  return matched;
}

export type ProofResult =
  | { ok: true; entries: number }
  /** "mismatch" and "missing" say that the path is wrong. "error" says that the proof could not run. */
  | { ok: false; why: 'mismatch' | 'missing' | 'error'; detail: string };

export interface HostPathFinderOptions {
  docker: Docker;
  instance: Instance;
  workspaceDir: string;
  /** An image to use when ACC's own image can't be found, such as acc-runner. */
  fallbackImage: () => string;
  /** Labels for the proof container, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  /** Names or IDs that may be ACC's own container, best first. */
  selfRefs?: () => string[];
  /** The wait before a mismatch is tried again. */
  retryMs?: number;
}

export interface HostPathResult {
  ok: boolean;
  /** The proven host path, normalized. */
  hostPath: string | null;
  /** True when every known path is proven wrong. A Docker fault leaves it false. */
  disproven: boolean;
  source: 'environment' | 'detected' | 'stored' | null;
  message: string;
  fix: string | null;
}

function defaultSelfRefs(): string[] {
  return [process.env.ACC_SELF_CONTAINER?.trim(), os.hostname(), containerIdFromMountInfo(ownMountInfo())].filter((r): r is string => Boolean(r));
}

export class HostPathFinder {
  constructor(private readonly o: HostPathFinderOptions) {}

  /** ACC's own container, with the ID of its image. Null when Docker knows none of the names. */
  private async self(): Promise<{ info: ContainerInfo; images: string[] } | null> {
    let fallback: { info: ContainerInfo; images: string[] } | null = null;
    for (const ref of [...new Set((this.o.selfRefs ?? defaultSelfRefs)())]) {
      const r = await this.o.docker.raw(['container', 'inspect', ref], { timeoutMs: 15_000 });
      if (r.code !== 0) {
        if (/no such container/i.test(r.stderr)) continue;
        throw new Error(firstLine(r.stderr) || `docker inspect exited with code ${r.code}`);
      }
      const raw = (JSON.parse(r.stdout) as (Parameters<typeof parseInspect>[0] | undefined)[])[0];
      if (!raw) continue;
      const info = parseInspect(raw);
      const found = { info, images: [raw.Image, info.image] };
      if (mountHolding(info.mounts, this.o.workspaceDir)) return found;
      fallback ??= found;
    }
    return fallback;
  }

  /**
   * An image that is already on this machine. ACC's own image is always there
   * on a fresh instance, because ACC runs from it. Its ID can be gone after a
   * rebuild moved the tag, and then the tag names the new image.
   */
  private async image(own: string[]): Promise<string | null> {
    for (const image of [...own, this.o.fallbackImage()]) {
      if (image && (await this.o.docker.imageExists(image))) return image;
    }
    return null;
  }

  /** The `docker run` arguments of the proof (Phase 8 spec section 7, item 2). */
  proofArgs(name: string, hostPath: string, image: string): string[] {
    const labels = { ...(this.o.extraLabels ?? {}), [LABELS.instance]: this.o.instance, [LABELS.kind]: PROOF_KIND };
    // --mount reads its value as CSV, so a path with a comma or a quote needs quotes.
    const source = `source=${hostPath}`;
    const field = /[",]/.test(source) ? `"${source.replaceAll('"', '""')}"` : source;
    return [
      'run', '--rm', '-i', '--name', name,
      ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
      '--pull', 'never',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      // The same user as ACC, so the container reads only what ACC can read.
      '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '--mount', `type=bind,${field},target=${PROOF_MOUNT},readonly`,
      '--entrypoint', 'sh',
      image,
      '-c', PROOF_SCRIPT,
    ];
  }

  /** Proves that a host path is the folder that ACC sees as its workspace. */
  async prove(hostPath: string, image: string): Promise<ProofResult> {
    let detail = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      // Docker Desktop can show a fresh change late in one of the two views, so a mismatch gets another try.
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.o.retryMs ?? 700));
      const name = `acc-${this.o.instance}-host-path-${randomBytes(4).toString('hex')}`;
      try {
        const before = localSnapshot(this.o.workspaceDir);
        const r = await this.o.docker.raw(this.proofArgs(name, hostPath, image), { timeoutMs: 60_000 });
        if (r.code !== 0) {
          const text = firstLine(r.stderr) || `The container exited with code ${r.code}.`;
          return { ok: false, why: /does not exist|no such file|mounts denied|not shared/i.test(r.stderr) ? 'missing' : 'error', detail: text };
        }
        const entries = compareSnapshots(before, parseProof(r.stdout), localSnapshot(this.o.workspaceDir));
        if (entries) return { ok: true, entries };
        detail = entries === null ? 'The two folders hold different files.' : 'The folder changed during every try.';
      } catch (err) {
        return { ok: false, why: 'error', detail: (err as Error).message };
      } finally {
        // --rm removes the container. This also covers a run that ACC cut off at its time limit.
        await this.o.docker.raw(['rm', '-f', name], { timeoutMs: 15_000 }).catch(() => undefined);
      }
    }
    return { ok: false, why: 'mismatch', detail };
  }

  /**
   * Finds and proves the host path.
   * @param fromEnv The raw HOST_WORKSPACE_DIR, or null when unset.
   * @param stored The path that an earlier run detected.
   */
  async find(fromEnv: string | null, stored: string | null): Promise<HostPathResult> {
    const { workspaceDir } = this.o;
    const fail = (message: string, fix: string, disproven = false): HostPathResult => ({ ok: false, hostPath: null, disproven, source: null, message, fix });
    const setByHand = `Set HOST_WORKSPACE_DIR to the folder on this computer that ACC mounts at ${workspaceDir}, then restart ACC.`;

    let self: Awaited<ReturnType<HostPathFinder['self']>>;
    try {
      self = await this.self();
    } catch (err) {
      return fail(`ACC could not ask Docker about its own container. Docker said: ${(err as Error).message}`, 'Check that Docker runs, then run this check again.');
    }

    const candidates: { path: string; source: 'environment' | 'detected' | 'stored' }[] = [];
    let volume = false;
    if (fromEnv) candidates.push({ path: normalizeHostWorkspaceDir(fromEnv).root, source: 'environment' });
    else {
      const holding = self && mountHolding(self.info.mounts, workspaceDir);
      volume = holding?.mount.type === 'volume';
      if (holding?.mount.type === 'bind') {
        // The raw form comes second, for a real Linux folder that only looks like one of Docker Desktop's.
        for (const root of [hostPathFromMountSource(holding.mount.source), normalizeHostPath(holding.mount.source)]) {
          candidates.push({ path: joinHost(root, holding.rel), source: 'detected' });
        }
      }
      if (stored) candidates.push({ path: stored, source: 'stored' });
    }
    if (candidates.length === 0) {
      return volume
        ? fail(`${workspaceDir} is a Docker volume, so it has no folder on this computer.`, `Mount a folder of this computer at ${workspaceDir} instead, then start ACC again.`)
        : fail(
            self ? `ACC's container ${self.info.name} has no folder of this computer mounted at ${workspaceDir}.` : 'ACC could not find its own container in Docker, so it does not know the host path of the workspace.',
            setByHand,
          );
    }

    const image = await this.image(self?.images ?? []);
    if (!image) {
      return fail(
        "ACC found no image for the short test container. ACC's own image and the acc-runner image are both missing.",
        'Build the image again. For the daily instance, run: docker compose -f deploy/compose.yaml up -d --build',
      );
    }

    const tried = new Set<string>();
    let last: { path: string; source: string; proof: Extract<ProofResult, { ok: false }> } | null = null;
    let disproven = true;
    for (const c of candidates) {
      if (tried.has(c.path)) continue;
      tried.add(c.path);
      const proof = await this.prove(c.path, image);
      if (proof.ok) {
        return {
          ok: true,
          hostPath: c.path,
          disproven: false,
          source: c.source,
          message: `${workspaceDir} is the folder ${c.path} on this computer. A test container saw the same files there.`,
          fix: null,
        };
      }
      if (proof.why === 'error') disproven = false;
      last ??= { path: c.path, source: c.source, proof };
    }
    const { path: wrong, proof } = last!;
    if (proof.why === 'error') {
      return fail(`ACC could not test the host path ${wrong}. ${proof.detail}`, 'Check that Docker can start containers, then run this check again.');
    }
    const what = proof.why === 'missing' ? `Docker could not mount the folder ${wrong}. ${proof.detail}` : `The folder ${wrong} is not the folder that ACC sees at ${workspaceDir}. ${proof.detail}`;
    return fail(
      what,
      fromEnv
        ? 'HOST_WORKSPACE_DIR names the wrong folder. Correct it, or remove it so that ACC finds the folder by itself. Then restart ACC.'
        : `Check that Docker Desktop shares this folder (Settings, Resources, File sharing). If it does: ${setByHand}`,
      disproven,
    );
  }
}
