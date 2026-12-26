// The readiness checks that need no state: Docker, the workspace, the Claude
// binaries, and the model provider (Phase 8 spec section 4.3).
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { GCLOUD_ARGV } from '../auth/monitor.js';
import { GOOGLE_FIX_COMMAND } from '../auth/reminders.js';
import type { Instance } from '../config.js';
import type { CommandResult, CommandRunner } from '../runtime/command.js';
import { firstLine, type Docker } from '../runtime/docker.js';
import { locateBinary, readSdkManifest, type LinuxPlatform, type SdkManifest } from '../sessions/binary.js';
import type { CheckResult } from './types.js';

/** Step 0, item 1. ACC reaches the Docker socket and runs `docker version`. */
export async function checkDocker(docker: Docker): Promise<CheckResult> {
  const r = await docker.raw(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 20_000 });
  const version = r.stdout.trim();
  if (r.code === 0 && version) return { ok: true, message: `Docker answers. Its version is ${version}.` };
  const said = firstLine(r.stderr);
  if (r.timedOut) return { ok: false, message: 'Docker did not answer in 20 seconds.', fix: 'Restart Docker Desktop, then run this check again.' };
  if (/command not found|disabled in tests/.test(said)) {
    return { ok: false, message: `ACC could not run the docker command. ${said}`, fix: "ACC's container has no Docker CLI. Rebuild ACC's container." };
  }
  if (/permission denied/i.test(said)) {
    return { ok: false, message: `ACC may not use the Docker socket. Docker said: ${said}`, fix: "Restart ACC's container. Its start script opens the socket to ACC." };
  }
  return {
    ok: false,
    message: `ACC can't reach Docker.${said ? ` Docker said: ${said}` : ''}`,
    fix: 'Start Docker Desktop and wait until it says that it is running. Then run this check again.',
  };
}

/** Step 0, item 3. The workspace exists in ACC's container and ACC can read it. */
export function checkWorkspace(dir: string): CheckResult {
  const fix = `Mount the folder that holds your projects at ${dir} in ACC's container, then start ACC again. For the daily instance, HOST_WORKSPACE_DIR in deploy/.env names that folder.`;
  try {
    if (!statSync(dir).isDirectory()) return { ok: false, message: `${dir} is not a folder.`, fix };
    accessSync(dir, constants.R_OK | constants.X_OK);
    readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, message: `${dir} does not exist in ACC's container.`, fix };
    return { ok: false, message: `ACC can't read ${dir}. The system said: ${code ?? (err as Error).message}`, fix: `Give the user vscode read access to the folder that ACC mounts at ${dir}.` };
  }
  return { ok: true, message: `ACC can read ${dir}.` };
}

export interface BinaryCheckOptions {
  instance: Instance;
  /** ACC_CLAUDE_BIN_DIR. */
  extraDir: string | null;
  /** ACC's own architecture. Defaults to process.arch. */
  arch?: string;
  locate?: (platform: LinuxPlatform) => string | null;
  manifest?: () => SdkManifest;
}

/**
 * Step 0, item 4. The daily image carries the binaries for x64 and arm64, and
 * it needs both. npm gives a development instance only the package of its own
 * architecture, and its containers run on that architecture. A development
 * instance therefore needs only that binary, and the message names the other.
 */
export function checkBinaries(o: BinaryCheckOptions): CheckResult {
  const locate = o.locate ?? ((p: LinuxPlatform) => locateBinary(p, { extraDir: o.extraDir }));
  const manifest = (o.manifest ?? readSdkManifest)();
  const usable = (p: LinuxPlatform): boolean => {
    const file = locate(p);
    if (!file) return false;
    // A copy that stopped halfway has the wrong size. The full checksum runs when ACC copies the binary into a container.
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    return size > 0 && (manifest.platforms[p]?.size === undefined || manifest.platforms[p].size === size);
  };
  const own = `linux-${o.arch ?? process.arch}`;
  const missing = (['linux-x64', 'linux-arm64'] as const).filter((p) => !usable(p));
  const blocking = o.instance === 'dev' ? missing.filter((p) => p === own) : missing;
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `ACC has no usable Claude binary for ${blocking.join(' and ')}. It needs one to run agents in containers.`,
      fix:
        o.instance === 'dev'
          ? "Run npm ci in ACC's repo, then run this check again."
          : 'Build the daily image again: docker compose -f deploy/compose.yaml up -d --build',
    };
  }
  if (missing.length > 0) {
    return { ok: true, message: `The Claude binary for ${own} is ready. This development instance has none for ${missing.join(' and ')}, and it needs none on this computer.` };
  }
  return { ok: true, message: 'The Claude binaries for x64 and arm64 are ready.' };
}

/** One small model call. It rejects when the call fails. */
export type ModelProbe = (target: { projectId: string; region: string; model: string }) => Promise<void>;

/** The real probe (Phase 8 spec section 4.3, step 1, item 3). */
export const vertexProbe: ModelProbe = async ({ projectId, region, model }) => {
  const client = new AnthropicVertex({ projectId, region, maxRetries: 1, timeout: 60_000 });
  await client.messages.create({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word ok.' }] });
};

/** Removes anything that looks like a Google access token, and shortens the text. */
function clean(text: string, max = 300): string {
  const t = text.replace(/ya29\.[\w.-]+/g, '[token]').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

const SIGNIN_FIX = `Open the terminal in this step and sign in to Google, or run ${GOOGLE_FIX_COMMAND} in ACC's container. Then run this check again.`;

/**
 * Checks the Google sign-in with the auth monitor's own command (main spec
 * section 6.8). It runs in ACC's container, which mounts the same
 * gcloud-config volume as the runtimes. A fresh instance has no runtime yet.
 */
export async function checkGoogleSignIn(runner: CommandRunner): Promise<CheckResult> {
  const r: CommandResult = await runner.run(GCLOUD_ARGV[0]!, GCLOUD_ARGV.slice(1), { timeoutMs: 60_000 });
  if (r.code === 0) return { ok: true, message: 'The Google sign-in works.' };
  // Like the monitor, a missing gcloud skips the check. The model call then finds a bad sign-in.
  if (r.code === 127 || /command not found/.test(r.stderr)) return { ok: true, message: 'ACC skipped the sign-in check, because gcloud is not installed.' };
  if (r.timedOut) return { ok: false, reason: 'network', message: 'The Google sign-in check did not finish in 60 seconds.', fix: "Check this computer's network connection, then run this check again." };
  return { ok: false, reason: 'signin', message: `The Google sign-in does not work. gcloud said: ${clean(r.stderr) || `exit ${r.code}`}`, fix: SIGNIN_FIX };
}

/** Explains a failed model call. */
export function explainModelError(err: unknown, target: { projectId: string; region: string; model: string }): CheckResult {
  const status = (err as { status?: unknown }).status;
  const text = clean(err instanceof Error ? err.message : String(err));
  const failed = `The test call to ${target.model} failed.`;
  if (status === 401 || /default credentials|invalid_grant|invalid_rapt|reauth/i.test(text)) {
    return { ok: false, reason: 'signin', message: `${failed} Google refused the sign-in: ${text}`, fix: SIGNIN_FIX };
  }
  if (status === 403) {
    return { ok: false, message: `${failed} Google refused access: ${text}`, fix: 'Check the Vertex project ID. Your Google account needs access to that project, and the project needs the Vertex AI API turned on.' };
  }
  if (status === 404) {
    return { ok: false, message: `${failed} Vertex did not find the model: ${text}`, fix: `Check the project ID and the region. The project must have ${target.model} turned on in the Vertex Model Garden for the region ${target.region}.` };
  }
  if (status === 429) {
    return { ok: false, message: `${failed} Vertex said that the quota is used up: ${text}`, fix: 'Wait a minute, then run this check again. If it fails again, raise the quota of the model in the Google Cloud console.' };
  }
  // The SDK reports a call that got no answer without a status.
  const network = status === undefined && /connection error|timed? ?out|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT/i.test(text);
  return { ok: false, ...(network ? { reason: 'network' as const } : {}), message: `${failed} The error was: ${text}`, fix: "Check the project ID, the region, and this computer's network connection. Then run this check again." };
}

/** Step 1. The values are real, the Google sign-in works, and one model call returns. */
export async function checkProvider(o: {
  projectId: string;
  region: string;
  model: string;
  /** False for a value that Dave has not confirmed, or that is a placeholder. */
  usable: boolean;
  runner: CommandRunner;
  probe: ModelProbe;
}): Promise<CheckResult> {
  if (!o.usable) {
    return { ok: false, message: 'No Vertex project ID is saved yet.', fix: 'Type your Vertex project ID and region in the model provider step, then choose Save.' };
  }
  const signin = await checkGoogleSignIn(o.runner);
  if (!signin.ok) return signin;
  const target = { projectId: o.projectId, region: o.region, model: o.model };
  try {
    await o.probe(target);
  } catch (err) {
    return explainModelError(err, target);
  }
  return { ok: true, message: `ACC called ${o.model} through Vertex, and the call returned.` };
}
