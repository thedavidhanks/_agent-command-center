// The Docker steps that the GitHub and Bitbucket login volumes share (spec
// section 6.10, item 1a, and Phase 8 spec section 5.1, item 2).
//
// Each step runs in a throwaway container that mounts exactly one volume, runs
// as vscode with no capabilities, and gets every secret on stdin only. ACC
// removes the container afterward.
import { randomBytes } from 'node:crypto';
import type { Instance } from '../config.js';
import { LABELS, VSCODE_USER } from '../runtime/constants.js';
import type { CommandResult } from '../runtime/command.js';
import { firstLine, type Docker } from '../runtime/docker.js';

export interface VolumeToolsOptions {
  docker: Docker;
  instance: Instance;
  /** The image of the throwaway containers. It must have sh, sed, and gh. */
  image: string;
  /** Labels added to every container, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  /** The Docker network for a container that needs one, when ACC uses one. */
  network?: string | null;
  /** Builds the image when it is missing. The runtime manager's buildRunner. */
  buildImage?: () => Promise<void>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface LoginImageStatus {
  /** The image that runs the throwaway containers, normally acc-runner:latest. */
  tag: string;
  ready: boolean;
  building: boolean;
  /** The last build failure, if any. */
  error: string | null;
}

export interface VolumeRun {
  /** A short word for the container name, such as gh-check-<account ID>. */
  slot: string;
  /** The acc.kind label. */
  kind: string;
  volume: string;
  target: string;
  readonly?: boolean;
  /** Whether the container may use the network. */
  online?: boolean;
  env?: string[];
  script: string;
  input?: string;
  timeoutMs?: number;
}

/** Token shapes that gh stores. ACC hides any match before text leaves a container or reaches a log. */
const TOKEN_SHAPE = /\b(?:gh[opusr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;

/** Replaces a token and every token-shaped string, so an error text can reach a log or the page. */
export function scrubSecrets(text: string, token?: string | null): string {
  let out = text;
  if (token) out = out.split(token).join('[token]');
  return out.replace(TOKEN_SHAPE, '[token]');
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class VolumeTools {
  private building: Promise<void> | null = null;
  private buildError: string | null = null;

  constructor(private readonly o: VolumeToolsOptions) {}

  get image(): string {
    return this.o.image;
  }

  log(msg: string, extra?: Record<string, unknown>): void {
    this.o.log?.(msg, extra);
  }

  async imageStatus(): Promise<LoginImageStatus> {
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

  /** Starts building the image in the background when it is missing. The status reports progress. */
  async startBuild(): Promise<LoginImageStatus> {
    const status = await this.imageStatus();
    if (!status.ready && !this.building && this.o.buildImage) {
      this.buildError = null;
      this.building = this.o
        .buildImage()
        .catch((err: unknown) => {
          this.buildError = errorText(err);
          this.log('building the image for the login volumes failed', { error: this.buildError });
        })
        .finally(() => {
          this.building = null;
        });
    }
    return this.imageStatus();
  }

  /** Builds the image when it is missing and waits for it. It throws when the build fails. */
  async ensureImage(): Promise<void> {
    if ((await this.startBuild()).ready) return;
    await this.building;
    if (!(await this.imageStatus()).ready) {
      throw new Error(`ACC could not build the ${this.o.image} image, which it needs to reach a login volume. ${this.buildError ?? 'Docker did not say why.'}`);
    }
  }

  /** Whether a volume exists. A string is Docker's error. */
  async exists(volume: string): Promise<boolean | string> {
    try {
      const r = await this.o.docker.raw(['volume', 'inspect', '--format', '{{.Name}}', volume], { timeoutMs: 20_000 });
      if (r.code === 0) return true;
      if (/no such volume/i.test(r.stderr)) return false;
      return firstLine(r.stderr) || `docker volume inspect exited with ${r.code}`;
    } catch (err) {
      return errorText(err);
    }
  }

  /** Removes a login volume. A volume that is already gone counts as removed. */
  async remove(volume: string): Promise<void> {
    const r = await this.o.docker.raw(['volume', 'rm', volume], { timeoutMs: 30_000 });
    if (r.code !== 0 && !/no such volume/i.test(r.stderr)) {
      throw new Error(`Docker could not remove the volume ${volume}. Docker said: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    }
  }

  /** Runs one script in a throwaway container that mounts only the given volume. */
  async run(v: VolumeRun): Promise<CommandResult> {
    const name = `${this.o.instance === 'daily' ? 'acc' : 'acc-dev'}-${v.slot}-${randomBytes(4).toString('hex')}`;
    const labels = { [LABELS.kind]: v.kind, [LABELS.instance]: this.o.instance, ...(this.o.extraLabels ?? {}) };
    const network = v.online ? this.o.network : 'none';
    const args = [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      ...Object.entries(labels).flatMap(([k, value]) => ['--label', `${k}=${value}`]),
      ...(network ? ['--network', network] : []),
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      VSCODE_USER,
      '--mount',
      `type=volume,source=${v.volume},target=${v.target}${v.readonly ? ',readonly' : ''}`,
      ...(v.env ?? []).flatMap((e) => ['--env', e]),
      '--entrypoint',
      'sh',
      this.o.image,
      '-c',
      v.script,
    ];
    try {
      return await this.o.docker.raw(args, { ...(v.input !== undefined ? { input: v.input, holdStdin: true } : {}), timeoutMs: v.timeoutMs ?? 60_000 });
    } finally {
      await this.o.docker.raw(['rm', '-f', name], { timeoutMs: 20_000 }).catch((err: unknown) => this.log('could not remove a login volume container', { name, error: errorText(err) }));
    }
  }
}
