// Project volumes (milestone M19, Dave's decision of 2026-12-23).
//
// A project that Dave adds by its git origin lives in its own named Docker
// volume, such as acc-project-demo. ACC never clones into ~/workspace, so a
// cloned project works on a computer without that mount. ACC's own container
// can't mount a volume while it runs, so every look at the files goes through
// a throwaway container:
//   1. The clone container mounts only the new volume. It gets one account's
//      credentials on stdin, never on a command line or in its config.
//   2. The read container mounts only the volume, read-only, without a
//      network. It prints the facts that the project page and the indexer
//      need, and the first part of a few text files.
// Every container and volume carries ACC's labels, so ACC removes only what
// it made. Tests give the Docker wrapper a fake runner.
import { VOLUME_REL_PREFIX, type Project } from '../../shared/types.js';
import type { Instance } from '../config.js';
import { sanitizeRemote, type ProjectFacts } from '../project-folder.js';
import { volumeWorkFolder } from '../projects-store.js';
import type { Docker } from '../runtime/docker.js';
import { LABELS } from '../runtime/constants.js';

/** Where the throwaway containers mount the project volume. */
export const PROJECT_MOUNT = '/project';

/** acc-project-<slug> for the daily instance and acc-dev-project-<slug> for the development instance. */
export function projectVolumeName(instance: Instance, slug: string): string {
  return instance === 'daily' ? `acc-project-${slug}` : `acc-dev-project-${slug}`;
}

export type CloneSecret =
  | { kind: 'token'; username: string; token: string }
  | { kind: 'ssh-key'; privateKey: string; knownHostsLine: string }
  | { kind: 'none' };

/**
 * The clone script. Its arguments are the project folder, the URL, and the
 * kind of secret. A token or a key arrives on stdin. The credential helper
 * reads the token from the environment, so the token never shows on a
 * command line. Only https and ssh may run, and no hook or submodule runs.
 *
 * For an SSH clone, the first line on stdin is the known_hosts line Dave
 * trusted for the NAS in Settings (milestone M23). The script writes it to
 * its own temp file and uses `StrictHostKeyChecking=yes`, so the clone
 * refuses a host key that is not the one Dave trusted.
 */
export const CLONE_SCRIPT = [
  'set -eu',
  'P="$1"; URL="$2"; AUTH="$3"',
  'export GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https:ssh',
  'case "$AUTH" in',
  '  token)',
  '    IFS= read -r ACC_GIT_USER; IFS= read -r ACC_GIT_TOKEN; export ACC_GIT_USER ACC_GIT_TOKEN',
  `    set -- -c credential.helper= -c 'credential.helper=!f() { test "$1" = get || exit 0; echo "username=$ACC_GIT_USER"; echo "password=$ACC_GIT_TOKEN"; }; f' ;;`,
  '  ssh-key)',
  '    umask 077; KH="$(mktemp)"; K="$(mktemp)"',
  '    IFS= read -r ACC_KNOWN_HOSTS_LINE; printf \'%s\\n\' "$ACC_KNOWN_HOSTS_LINE" > "$KH"',
  '    cat > "$K"',
  '    export GIT_SSH_COMMAND="ssh -i $K -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KH -o ConnectTimeout=15"',
  '    set -- -c credential.helper= ;;',
  '  *)',
  '    export GIT_SSH_COMMAND="ssh -o BatchMode=yes"',
  '    set -- -c credential.helper= ;;',
  'esac',
  'git "$@" -c core.hooksPath=/dev/null clone --no-recurse-submodules -- "$URL" "$P"',
  'chown -R 1000:1000 "$P"',
].join('\n');

/** The read script. Its arguments are the project folder and the most characters per file. */
export const READ_SCRIPT = [
  'P="$1"; M="$2"',
  'cd "$P" 2>/dev/null || { echo "@@ACC-NO-FOLDER@@"; exit 0; }',
  'echo "@@ACC-FACTS@@"',
  '{ [ -f CLAUDE.md ] || [ -d .claude ]; } && echo claude=1',
  '[ -e .git ] && echo git=1',
  '[ -f .devcontainer/devcontainer.json ] && echo devcontainer=1',
  'r="$(git -c safe.directory="*" config --get remote.origin.url 2>/dev/null || true)"; [ -n "$r" ] && echo "remote=$r"',
  'for f in CLAUDE.md README.md README README.txt package.json pyproject.toml; do',
  '  if [ -f "$f" ] && [ ! -L "$f" ]; then echo "@@ACC-FILE@@ $f"; head -c "$M" "$f"; echo; fi',
  'done',
  'echo "@@ACC-END@@"',
].join('\n');

export interface VolumeFacts {
  hasClaudeFiles: boolean;
  hasGit: boolean;
  hasDevcontainer: boolean;
  gitRemote: string | null;
  /** The first part of CLAUDE.md, the README, and the package manifest, by file name. */
  files: { name: string; text: string }[];
}

/** Parses the read script's output. Null means the volume holds no project folder. */
export function parseReadOutput(out: string): VolumeFacts | null {
  if (out.includes('@@ACC-NO-FOLDER@@') || !out.includes('@@ACC-FACTS@@')) return null;
  const body = out.slice(out.indexOf('@@ACC-FACTS@@') + '@@ACC-FACTS@@'.length);
  const [factsPart, ...fileParts] = body.split('\n@@ACC-FILE@@ ');
  const lines = (factsPart ?? '').split('\n').map((l) => l.trim());
  const remoteLine = lines.find((l) => l.startsWith('remote='));
  const files: VolumeFacts['files'] = [];
  for (const part of fileParts) {
    const nl = part.indexOf('\n');
    const name = (nl < 0 ? part : part.slice(0, nl)).trim();
    let text = nl < 0 ? '' : part.slice(nl + 1);
    const end = text.indexOf('\n@@ACC-END@@');
    if (end >= 0) text = text.slice(0, end);
    files.push({ name, text: text.replace(/\n$/, '') });
  }
  return {
    hasClaudeFiles: lines.includes('claude=1'),
    hasGit: lines.includes('git=1'),
    hasDevcontainer: lines.includes('devcontainer=1'),
    gitRemote: remoteLine ? sanitizeRemote(remoteLine.slice('remote='.length)) : null,
    files,
  };
}

export interface ProjectVolumesOptions {
  docker: Docker;
  instance: Instance;
  /** The image for the throwaway containers. It needs git and sh. ACC uses acc-runner. */
  image: () => string;
  /** Builds the image when it is missing. */
  ensureImage?: () => Promise<void>;
  /** Extra labels, such as acc.test=true in tests. */
  extraLabels?: Record<string, string>;
  network?: string | null;
}

export class ProjectVolumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectVolumeError';
  }
}

export class ProjectVolumes {
  constructor(private readonly o: ProjectVolumesOptions) {}

  private labels(kind: string, projectId: number | null): string[] {
    const out = ['--label', `${LABELS.kind}=${kind}`, '--label', `${LABELS.instance}=${this.o.instance}`];
    if (projectId !== null) out.push('--label', `${LABELS.projectId}=${projectId}`);
    for (const [k, v] of Object.entries(this.o.extraLabels ?? {})) out.push('--label', `${k}=${v}`);
    return out;
  }

  /** Whether Docker has a volume with this name. */
  async exists(name: string): Promise<boolean> {
    const r = await this.o.docker.raw(['volume', 'inspect', '--format', '{{.Name}}', name]);
    return r.code === 0;
  }

  /** The volume's labels, or null when it does not exist. */
  async labelsOf(name: string): Promise<Record<string, string> | null> {
    const r = await this.o.docker.raw(['volume', 'inspect', '--format', '{{json .Labels}}', name]);
    if (r.code !== 0) return null;
    try {
      return (JSON.parse(r.stdout.trim() || 'null') as Record<string, string> | null) ?? {};
    } catch {
      return {};
    }
  }

  /** Creates the project's volume with ACC's labels. */
  async create(name: string, projectId: number): Promise<void> {
    const r = await this.o.docker.raw(['volume', 'create', ...this.labels('project-volume', projectId), name]);
    if (r.code !== 0) throw new ProjectVolumeError(`Docker could not create the volume ${name}. ${firstLine(r.stderr)}`);
  }

  /** The `docker run` arguments of the clone. They hold no secret. */
  cloneArgs(volume: string, projectId: number, url: string, secret: CloneSecret['kind']): string[] {
    const args = ['run', '--rm', '-i', ...this.labels('project-clone', projectId), '--user', '0:0', '--mount', `type=volume,source=${volume},target=${PROJECT_MOUNT}`];
    if (this.o.network) args.push('--network', this.o.network);
    args.push(this.o.image(), 'sh', '-c', CLONE_SCRIPT, 'acc-clone', PROJECT_MOUNT, url, secret);
    return args;
  }

  /** Clones the URL into the volume with one account's secret. */
  async clone(volume: string, projectId: number, url: string, secret: CloneSecret): Promise<void> {
    await this.o.ensureImage?.();
    const input =
      secret.kind === 'token'
        ? `${secret.username}\n${secret.token}\n`
        : secret.kind === 'ssh-key'
          ? `${secret.knownHostsLine}\n${secret.privateKey.replace(/\n*$/, '\n')}`
          : '';
    const r = await this.o.docker.raw(this.cloneArgs(volume, projectId, url, secret.kind), { input, holdStdin: true, timeoutMs: 15 * 60_000 });
    if (r.code !== 0) {
      const detail = lastLines(r.stderr || r.stdout);
      throw new ProjectVolumeError(`git clone failed. ${detail || `The clone container exited with code ${r.code}.`}`);
    }
  }

  /** The `docker run` arguments of a read. */
  readArgs(volume: string, projectId: number | null, maxChars: number): string[] {
    return [
      'run',
      '--rm',
      ...this.labels('project-read', projectId),
      '--user',
      '1000:1000',
      '--network',
      'none',
      '--mount',
      `type=volume,source=${volume},target=${PROJECT_MOUNT},readonly`,
      this.o.image(),
      'sh',
      '-c',
      READ_SCRIPT,
      'acc-read',
      PROJECT_MOUNT,
      String(maxChars),
    ];
  }

  /** Reads the project's facts and text through a throwaway container. Null means the volume is gone or empty. */
  async read(volume: string, projectId: number | null, maxChars = 8000): Promise<VolumeFacts | null> {
    if (!(await this.exists(volume))) return null;
    await this.o.ensureImage?.();
    const r = await this.o.docker.raw(this.readArgs(volume, projectId, maxChars), { timeoutMs: 120_000 });
    if (r.code !== 0) throw new ProjectVolumeError(`ACC could not read the volume ${volume}. ${firstLine(r.stderr)}`);
    return parseReadOutput(r.stdout);
  }

  /**
   * Removes a project volume. ACC checks the labels first, so it removes only
   * a volume that this instance made for this project.
   */
  async remove(volume: string, projectId: number): Promise<void> {
    const labels = await this.labelsOf(volume);
    if (labels === null) return;
    if (labels[LABELS.kind] !== 'project-volume' || labels[LABELS.instance] !== this.o.instance || labels[LABELS.projectId] !== String(projectId)) {
      throw new ProjectVolumeError(`The volume ${volume} does not carry ACC's labels for this project, so ACC leaves it alone.`);
    }
    const r = await this.o.docker.raw(['volume', 'rm', volume]);
    if (r.code !== 0) throw new ProjectVolumeError(`Docker could not remove the volume ${volume}. ${firstLine(r.stderr)}`);
  }
}

function firstLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}

function lastLines(s: string): string {
  return s.trim().split('\n').slice(-3).join(' ').slice(0, 400);
}

/** The facts of a volume project after ACC read its volume. */
export function volumeProjectFacts(project: Project, facts: VolumeFacts): ProjectFacts {
  return {
    relPath: project.relPath.startsWith(VOLUME_REL_PREFIX) ? project.relPath : `${VOLUME_REL_PREFIX}${project.volumeName}`,
    name: project.name,
    kind: facts.hasClaudeFiles || facts.hasGit ? 'repo' : 'topic',
    containerPath: volumeWorkFolder(project.slug),
    hostPath: null,
    hasClaudeFiles: facts.hasClaudeFiles,
    hasDevcontainer: facts.hasDevcontainer,
    hasGit: facts.hasGit,
    gitRemote: facts.gitRemote,
    recordFolders: [],
  };
}

/** The text that the indexer sends to Claude for a volume project. */
export function volumeProjectText(project: Pick<Project, 'name'>, facts: VolumeFacts, maxChars: number): string {
  const parts = [`# Project: ${project.name}`, 'Stored in its own ACC volume.'];
  for (const f of facts.files) parts.push(`## ${f.name}`, f.text);
  return parts.join('\n\n').slice(0, maxChars);
}
