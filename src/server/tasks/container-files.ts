// The small set of plain file operations that task creation needs beyond
// git itself: making the worktrees folder, reading and appending
// .git/info/exclude (spec section 6.13, item 6), and reading an untracked
// working-tree file for the task diff view (spec section 6.13, "Changed
// files", item 4). For a workspace project these run on ACC's own mounted
// filesystem. For a volume project (milestone M22) they run inside the
// project's own container, through the same CommandExecutor that
// ContainerGitRunner uses for git.
import { existsSync } from 'node:fs';
import { appendFile as fsAppendFile, mkdir as fsMkdir, readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import path from 'node:path';
import { InvalidInputError } from '../git/errors.js';
import type { Project } from '../../shared/types.js';
import type { CommandExecutor } from './issues.js';

export interface FileProbe {
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
  /** Null when the file does not exist. */
  readFile(path: string): Promise<string | null>;
  /** Creates the file's folder first, the way appendExcludeEntry needs. */
  appendFile(path: string, data: string): Promise<void>;
  /**
   * Reads an untracked file from a working tree. relPath has already passed
   * normalizeRepoPath, so it holds no ".." segment and no leading "/". This
   * resolves it through any symlink and refuses a real path that lands
   * outside dir, because a volume project's own container also mounts
   * credential volumes (spec section 6.13, "Changed files", item 4). Throws
   * InvalidInputError for a path that escapes dir or is not a regular file.
   * Rejects, the same as a missing local file, when the path does not exist.
   * Reads at most maxBytes of content; a larger file still reports its real
   * size, with content left empty.
   */
  readWorkingFile(dir: string, relPath: string, maxBytes: number): Promise<{ data: Buffer; size: number }>;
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

  async readWorkingFile(dir: string, relPath: string, maxBytes: number): Promise<{ data: Buffer; size: number }> {
    const root = await fsRealpath(dir);
    const full = await fsRealpath(path.join(dir, relPath));
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new InvalidInputError('The path leaves the working folder.');
    }
    const st = await fsStat(full);
    if (!st.isFile()) throw new InvalidInputError('The path is not a file.');
    if (st.size > maxBytes) return { data: Buffer.alloc(0), size: st.size };
    return { data: await fsReadFile(full), size: st.size };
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

  async readWorkingFile(dir: string, relPath: string, maxBytes: number): Promise<{ data: Buffer; size: number }> {
    // realpath -e requires every path component to exist, the same as
    // node:fs's realpath that LocalFileProbe uses, so a missing file and a
    // dangling symlink fail the same way here as on ACC's own filesystem.
    // Only after that does the script compare the resolved path against the
    // worktree root, so a symlink that points outside it is refused even
    // though relPath itself (checked by normalizeRepoPath before this runs)
    // never contains "..". The container also mounts credential volumes
    // outside the worktree, so this check runs inside the container itself
    // rather than trusting a path computed by the caller.
    const script = [
      'real_dir=$(cd -- "$1" 2>/dev/null && pwd -P) || exit 2',
      'real=$(realpath -e -- "$real_dir/$2" 2>/dev/null) || exit 3',
      'case "$real" in',
      '  "$real_dir") ;;',
      '  "$real_dir"/*) ;;',
      '  *) exit 4 ;;',
      'esac',
      '[ -f "$real" ] || exit 5',
      'size=$(wc -c < "$real" 2>/dev/null) || exit 6',
      'echo "$size" 1>&2',
      '[ "$size" -gt "$3" ] && exit 0',
      'cat -- "$real"',
    ].join('\n');
    const r = await this.sh(script, [dir, relPath, String(maxBytes)]);
    if (r.code === 4) throw new InvalidInputError('The path leaves the working folder.');
    if (r.code === 5) throw new InvalidInputError('The path is not a file.');
    if (r.code !== 0) {
      throw new ContainerFileError(`ACC could not read ${relPath} in the project's container. ${firstLine(r.stderr) || `exit code ${r.code}`}`);
    }
    const size = Number.parseInt(r.stderr.trim(), 10);
    return { data: Buffer.from(r.stdout, 'utf8'), size: Number.isFinite(size) ? size : Buffer.byteLength(r.stdout, 'utf8') };
  }
}

function firstLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}
