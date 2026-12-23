// The small set of plain file operations that task creation needs beyond
// git itself: making the worktrees folder, and reading and appending
// .git/info/exclude (spec section 6.13, item 6). For a workspace project
// these run on ACC's own mounted filesystem. For a volume project
// (milestone M22) they run inside the project's own container, through the
// same CommandExecutor that ContainerGitRunner uses for git.
import { existsSync } from 'node:fs';
import { appendFile as fsAppendFile, mkdir as fsMkdir, readFile as fsReadFile } from 'node:fs/promises';
import type { Project } from '../../shared/types.js';
import type { CommandExecutor } from './issues.js';

export interface FileProbe {
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
  /** Null when the file does not exist. */
  readFile(path: string): Promise<string | null>;
  /** Creates the file's folder first, the way appendExcludeEntry needs. */
  appendFile(path: string, data: string): Promise<void>;
}

export class LocalFileProbe implements FileProbe {
  async exists(path: string): Promise<boolean> {
    return existsSync(path);
  }

  async mkdirp(path: string): Promise<void> {
    await fsMkdir(path, { recursive: true });
  }

  async readFile(path: string): Promise<string | null> {
    return existsSync(path) ? await fsReadFile(path, 'utf8') : null;
  }

  async appendFile(path: string, data: string): Promise<void> {
    await fsAppendFile(path, data);
  }
}

/** Thrown when a shell call inside the project's container fails outright. */
export class ContainerFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainerFileError';
  }
}

export class ContainerFileProbe implements FileProbe {
  constructor(
    private readonly executor: CommandExecutor,
    private readonly project: Project,
  ) {}

  private async sh(script: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const r = await this.executor.run(this.project, ['sh', '-c', script, 'acc-fs', ...args], { input });
    return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  async exists(path: string): Promise<boolean> {
    const r = await this.sh('[ -e "$1" ]', [path]);
    return r.code === 0;
  }

  async mkdirp(path: string): Promise<void> {
    const r = await this.sh('mkdir -p -- "$1"', [path]);
    if (r.code !== 0) throw new ContainerFileError(`ACC could not create ${path} in the project's container. ${firstLine(r.stderr)}`);
  }

  async readFile(path: string): Promise<string | null> {
    const r = await this.sh('if [ -f "$1" ]; then cat -- "$1"; else exit 3; fi', [path]);
    if (r.code === 3) return null;
    if (r.code !== 0) throw new ContainerFileError(`ACC could not read ${path} in the project's container. ${firstLine(r.stderr)}`);
    return r.stdout;
  }

  async appendFile(path: string, data: string): Promise<void> {
    const r = await this.sh('mkdir -p -- "$(dirname -- "$1")" && cat >> "$1"', [path], data);
    if (r.code !== 0) throw new ContainerFileError(`ACC could not write ${path} in the project's container. ${firstLine(r.stderr)}`);
  }
}

function firstLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}
