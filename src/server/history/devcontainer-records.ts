// Conversation records in a dev container's own Claude volume (spec section
// 6.15, item 3b).
//
// Some repo dev containers do not share the claude-code-config volume. Their
// devcontainer.json mounts a volume of their own at the Claude folder, such as
// `claude-code-config-${devcontainerId}` at /home/node/.claude. ACC's own
// container cannot mount such a volume after it starts, so ACC copies the
// volume's `projects` folder into a cache in its own data folder.
//
// 1. ACC finds a project's dev containers by the `devcontainer.local_folder`
//    label. The label must equal the project's host path or one of its parent
//    folders, so a nested project finds its parent's container.
// 2. A container's Claude volume is a named volume mounted at a folder named
//    `.claude` or at the container's CLAUDE_CONFIG_DIR. The shared
//    claude-code-config volume is skipped, because ACC already reads it.
// 3. `docker cp` reads the folder, which works for a stopped container too.
//    The copy keeps each file's modification time, which the live check uses.
// 4. Each volume has one cache folder. A copy happens at most once per
//    interval while the container runs. ACC copies once more after the
//    container stops. That copy then stays until the container starts again.
//    Only the first copy holds up a list. Later copies run in the background.
// 5. ACC only reads the volume. It never writes to it from here.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Project } from '../../shared/types.js';
import type { ContainerInfo, Docker } from '../runtime/docker.js';
import { hostRelative, LOCAL_FOLDER_LABEL } from '../runtime/devcontainer.js';

/** The Docker calls that the mirror needs. */
export type MirrorDocker = Pick<Docker, 'listIds' | 'inspectMany' | 'raw'>;

export interface DevcontainerRecordsOptions {
  /** Null when ACC runs without Docker. The mirror then finds nothing. */
  docker: MirrorDocker | null;
  /** The cache folder in ACC's data folder. */
  cacheRoot: string;
  /** The shared volume, which ACC reads directly. */
  sharedVolumeName?: string;
  /** The shortest time between two copies of a running container's volume. */
  minIntervalMs?: number;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export const SHARED_CLAUDE_VOLUME = 'claude-code-config';
const DEFAULT_INTERVAL_MS = 15_000;
// Docker volume names use only these characters, so a name is a safe folder name.
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** A dev container's own Claude volume. */
export interface ClaudeVolume {
  volume: string;
  container: string;
  /** The Claude folder inside the container, such as /home/node/.claude. */
  claudeDir: string;
  running: boolean;
  startedAt: string | null;
}

/** The named volume that holds a container's Claude folder, other than the shared one. */
export function claudeVolumeOf(c: ContainerInfo, sharedVolumeName = SHARED_CLAUDE_VOLUME): ClaudeVolume | null {
  const configDir = c.env.CLAUDE_CONFIG_DIR?.replace(/\/+$/, '') || null;
  const volumes = c.mounts.filter((m) => m.type === 'volume' && typeof m.name === 'string' && VOLUME_NAME.test(m.name));
  // CLAUDE_CONFIG_DIR wins over a `.claude` folder, because Claude uses it first.
  const mount = (configDir ? volumes.find((m) => m.destination.replace(/\/+$/, '') === configDir) : undefined) ?? volumes.find((m) => path.posix.basename(m.destination) === '.claude');
  if (!mount || !mount.name || mount.name === sharedVolumeName) return null;
  return { volume: mount.name, container: c.id, claudeDir: mount.destination.replace(/\/+$/, ''), running: c.running, startedAt: c.startedAt };
}

/** Whether the container's `devcontainer.local_folder` label holds the project's host path. */
export function containerHoldsProject(c: ContainerInfo, hostPath: string): boolean {
  const label = c.labels[LOCAL_FOLDER_LABEL];
  return typeof label === 'string' && label.trim() !== '' && hostRelative(label, hostPath) !== null;
}

interface CacheState {
  copiedAt: number;
  /** The container and its start time at the last copy. */
  container: string;
  startedAt: string | null;
  /** Whether the container ran at the last copy. */
  running: boolean;
}

export class DevcontainerRecordMirror {
  private readonly state = new Map<string, CacheState>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private containers: { at: number; list: Promise<ContainerInfo[]> } | null = null;

  constructor(private readonly o: DevcontainerRecordsOptions) {}

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  private interval(): number {
    return this.o.minIntervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** The cached `projects` folder of a volume, as ACC's container sees it. */
  folderFor(volume: string): string {
    return path.join(this.o.cacheRoot, volume, 'projects');
  }

  /** Every dev container with a `devcontainer.local_folder` label. One lookup serves one interval. */
  private devContainers(): Promise<ContainerInfo[]> {
    const docker = this.o.docker;
    if (!docker) return Promise.resolve([]);
    const now = this.now();
    if (this.containers && now - this.containers.at < this.interval()) return this.containers.list;
    const list = docker
      .listIds([`label=${LOCAL_FOLDER_LABEL}`])
      .then((ids) => docker.inspectMany(ids))
      .catch((err: unknown) => {
        this.o.log?.('could not list dev containers for conversation records', { error: String(err) });
        this.containers = null;
        return [] as ContainerInfo[];
      });
    this.containers = { at: now, list };
    return list;
  }

  /** The dev container Claude volumes that may hold the project's records. A running container wins for each volume. */
  async volumesFor(project: Project): Promise<ClaudeVolume[]> {
    if (!project.hostPath) return [];
    const byVolume = new Map<string, ClaudeVolume>();
    for (const c of await this.devContainers()) {
      if (!containerHoldsProject(c, project.hostPath)) continue;
      const v = claudeVolumeOf(c, this.o.sharedVolumeName);
      if (!v) continue;
      const prev = byVolume.get(v.volume);
      if (!prev || (v.running && !prev.running)) byVolume.set(v.volume, v);
    }
    return [...byVolume.values()];
  }

  /**
   * Brings the cache up to date for the project's dev container volumes and
   * returns the cached `projects` folders. A failed copy keeps the last good
   * copy, so the list still shows what ACC saw before.
   *
   * A volume without a copy is always copied before this returns. A volume
   * that already has a copy is refreshed in the background, so a slow copy
   * never holds up the list. `wait` waits for every refresh, which
   * continuing a conversation needs. `maxAgeMs` lets a caller accept an
   * older copy, such as Home, which asks for its list every 30 seconds.
   */
  async refresh(project: Project, opts: { wait?: boolean; maxAgeMs?: number } = {}): Promise<string[]> {
    const volumes = await this.volumesFor(project);
    const waits: Promise<void>[] = [];
    for (const v of volumes) {
      const p = this.refreshVolume(v, opts.maxAgeMs);
      if (opts.wait || !existsSync(this.folderFor(v.volume))) waits.push(p);
    }
    await Promise.all(waits);
    return volumes.map((v) => this.folderFor(v.volume)).filter((f) => existsSync(f));
  }

  private refreshVolume(v: ClaudeVolume, maxAgeMs?: number): Promise<void> {
    const running = this.inFlight.get(v.volume);
    if (running) return running;
    if (!this.stale(v, maxAgeMs)) return Promise.resolve();
    // A background copy has no caller that awaits it, so no error may escape.
    const p = this.copy(v)
      .catch((err: unknown) => this.o.log?.('could not copy dev container conversation records', { volume: v.volume, error: String(err) }))
      .finally(() => this.inFlight.delete(v.volume));
    this.inFlight.set(v.volume, p);
    return p;
  }

  private stale(v: ClaudeVolume, maxAgeMs = this.interval()): boolean {
    const s = this.state.get(v.volume);
    if (!s || !existsSync(this.folderFor(v.volume))) return true;
    // A stopped container's volume does not change until it starts again. A
    // copy taken while it ran may miss its last minutes, so the first look
    // after it stops copies once more. Docker keeps StartedAt when it stops.
    if (!v.running) return s.running || s.container !== v.container || s.startedAt !== v.startedAt;
    return this.now() - s.copiedAt >= Math.max(maxAgeMs, this.interval());
  }

  private async copy(v: ClaudeVolume): Promise<void> {
    const docker = this.o.docker;
    if (!docker) return;
    const base = path.join(this.o.cacheRoot, v.volume);
    const target = path.join(base, 'projects');
    const tmp = path.join(base, `.copy-${process.pid}-${this.now()}`);
    try {
      mkdirSync(tmp, { recursive: true });
      // The trailing "/." copies the folder's contents into tmp.
      const r = await docker.raw(['cp', `${v.container}:${v.claudeDir}/projects/.`, tmp], { timeoutMs: 120_000 });
      if (r.code !== 0) {
        // A volume without a projects folder has no records yet.
        if (/no such file|could not find/i.test(r.stderr)) {
          rmSync(target, { recursive: true, force: true });
          this.remember(v);
        } else {
          this.o.log?.('could not copy dev container conversation records', { volume: v.volume, error: r.stderr.trim() });
        }
        return;
      }
      const old = path.join(base, `.old-${process.pid}-${this.now()}`);
      if (existsSync(target)) renameSync(target, old);
      renameSync(tmp, target);
      rmSync(old, { recursive: true, force: true });
      this.remember(v);
    } catch (err) {
      this.o.log?.('could not copy dev container conversation records', { volume: v.volume, error: String(err) });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private remember(v: ClaudeVolume): void {
    this.state.set(v.volume, { copiedAt: this.now(), container: v.container, startedAt: v.startedAt, running: v.running });
  }
}
