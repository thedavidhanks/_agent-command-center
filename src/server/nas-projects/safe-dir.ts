// Writes into a project's folder that never follow a symbolic link.
//
// An agent can write anything in its own project folder, which includes its
// .git folder. It could replace .git/refs/remotes/origin with a link to
// another project's branches, and a plain write would then change that other
// project. Checking for links first is not enough, because the agent can swap
// a folder after the check.
//
// This class opens each folder once, refuses a link, and reaches its entries
// through the open folder (/proc/self/fd). A later swap therefore has no
// effect. ACC's server always runs on Linux, in a container.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export class SafeDir {
  private constructor(private readonly handle: FileHandle) {}

  static async open(abs: string): Promise<SafeDir> {
    return new SafeDir(await open(abs, DIR));
  }

  close(): Promise<void> {
    return this.handle.close();
  }

  /** The path of an entry, through the open folder. */
  private at(name: string): string {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) throw new Error(`"${name}" is not a plain file name.`);
    return `/proc/self/fd/${this.handle.fd}/${name}`;
  }

  /** Opens a folder inside this one, and fails on a link. With `create`, it makes a missing folder. */
  async child(name: string, opts: { create?: boolean } = {}): Promise<SafeDir> {
    if (opts.create) {
      await mkdir(this.at(name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    }
    return new SafeDir(await open(this.at(name), DIR));
  }

  /** Makes a new folder, and fails when the name is taken. */
  async makeNew(name: string): Promise<SafeDir> {
    await mkdir(this.at(name));
    return this.child(name);
  }

  async readText(name: string): Promise<string> {
    const f = await open(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await f.readFile('utf8');
    } finally {
      await f.close();
    }
  }

  /**
   * Replaces a file the way git does. It writes `<name>.lock`, which must not
   * exist, and renames it. The rename replaces a link and never follows it.
   */
  async replace(name: string, text: string): Promise<void> {
    const lock = `${name}.lock`;
    const f = await open(this.at(lock), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      try {
        await f.writeFile(text);
      } finally {
        await f.close();
      }
      await rename(this.at(lock), this.at(name));
    } catch (err) {
      await rm(this.at(lock), { force: true });
      throw err;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await rename(this.at(from), this.at(to));
  }

  async remove(name: string): Promise<void> {
    await rm(this.at(name), { recursive: true, force: true });
  }

  /** Whether the disk keeps the execute bit of a file. A Windows disk does not, and git needs to know that. */
  async keepsExecuteBit(): Promise<boolean> {
    const name = 'acc-probe';
    const f = await open(this.at(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      const before = (await f.stat()).mode & 0o100;
      await f.chmod(0o755);
      const after = (await lstat(this.at(name))).mode & 0o100;
      return before === 0 && after !== 0;
    } finally {
      await f.close();
      await rm(this.at(name), { force: true });
    }
  }

  /** Copies a folder of ACC's own into this folder. Every copied entry must be new here. */
  async copyFrom(source: string): Promise<void> {
    for (const e of await readdir(source, { withFileTypes: true })) {
      const from = path.join(source, e.name);
      if (e.isDirectory()) {
        const sub = await this.makeNew(e.name);
        try {
          await sub.copyFrom(from);
        } finally {
          await sub.close();
        }
      } else if (e.isFile()) await copyFile(from, this.at(e.name), constants.COPYFILE_EXCL);
    }
  }
}
