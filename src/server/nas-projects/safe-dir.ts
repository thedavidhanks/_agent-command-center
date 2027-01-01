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
import { copyFile, lstat, mkdir, open, readdir, readlink, rename, rm, rmdir, symlink, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const MAX_READ = 4 * 1024 * 1024;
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

  /** Opens a folder further down, one level at a time. No names means this folder itself. */
  async descend(names: string[], opts: { create?: boolean } = {}): Promise<SafeDir> {
    let at: SafeDir = this;
    for (const n of names) {
      const next = await at.child(n, opts).finally(() => (at === this ? undefined : at.close()));
      at = next;
    }
    return at;
  }

  /** Makes a new folder, and fails when the name is taken. */
  async makeNew(name: string): Promise<SafeDir> {
    await mkdir(this.at(name));
    return this.child(name);
  }

  /**
   * Opens a regular file for reading, and fails on a link. O_NONBLOCK keeps a
   * named pipe from holding ACC up before the check finds it.
   */
  private async openFile(name: string): Promise<FileHandle> {
    const f = await open(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if ((await f.stat()).isFile()) return f;
    await f.close();
    throw new Error(`"${name}" is not a regular file.`);
  }

  /** Reads a small file with its mode. */
  async read(name: string): Promise<{ data: Buffer; mode: number }> {
    const f = await this.openFile(name);
    try {
      const s = await f.stat();
      if (s.size > MAX_READ) throw new Error(`"${name}" is larger than ACC expects.`);
      return { data: await f.readFile(), mode: s.mode & 0o777 };
    } finally {
      await f.close();
    }
  }

  /** Copies one file or link out of this folder to a new path of ACC's own. */
  async copyOut(name: string, to: string): Promise<void> {
    if ((await lstat(this.at(name))).isSymbolicLink()) {
      await symlink(await readlink(this.at(name)), to);
      return;
    }
    const from = await this.openFile(name);
    try {
      const mode = (await from.stat()).mode & 0o100 ? 0o755 : 0o644;
      const out = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
      // The streams close both files.
      await pipeline(from.createReadStream(), out.createWriteStream());
    } finally {
      await from.close().catch(() => undefined);
    }
  }

  /**
   * Replaces a file the way git does. It writes `<name>.lock`, which must not
   * exist, and renames it. The rename replaces a link and never follows it.
   */
  async replace(name: string, data: string | Buffer, mode = 0o644): Promise<void> {
    const lock = `${name}.lock`;
    const f = await open(this.at(lock), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      try {
        await f.writeFile(data);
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

  /** Deletes an entry. It enters each folder through an open handle, so a swapped-in link loses only the link itself. */
  async remove(name: string): Promise<void> {
    const gone = (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    };
    const sub = await this.child(name).catch(() => null);
    if (!sub) return unlink(this.at(name)).catch(gone);
    try {
      for (const n of await readdir(`/proc/self/fd/${sub.handle.fd}`)) await sub.remove(n);
    } finally {
      await sub.close();
    }
    await rmdir(this.at(name)).catch(gone);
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
