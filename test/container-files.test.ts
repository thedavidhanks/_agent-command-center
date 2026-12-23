// Unit tests for the working-file read that the task diff view needs for an
// untracked file (spec section 6.13, "Changed files", item 4). A project's
// own container also mounts credential volumes outside the worktree, so
// ContainerFileProbe.readWorkingFile must refuse a resolved path that lands
// outside the worktree root, not only a path that is already fully inside it
// (milestone M22, a verifier finding on GitService.readWorkingFile).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InvalidInputError } from '../src/server/git/errors.js';
import { ContainerFileProbe, LocalFileProbe, type FileProbe } from '../src/server/tasks/container-files.js';
import type { Project } from '../src/shared/types.js';
import { createFakeContainerExec } from './helpers/fake-container-exec.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRoot(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'acc-container-files-'));
  dirs.push(d);
  return d;
}

// readWorkingFile never reads project fields, so a plain stand-in is enough
// for both probes under test.
const fakeProject = {} as Project;

const probes: Array<{ name: string; make: (root: string) => FileProbe }> = [
  { name: 'LocalFileProbe', make: () => new LocalFileProbe() },
  { name: 'ContainerFileProbe', make: (root) => new ContainerFileProbe(createFakeContainerExec(root, process.env), fakeProject) },
];

for (const { name, make } of probes) {
  describe(`${name}.readWorkingFile`, () => {
    it('reads a normal untracked file', async () => {
      const root = tempRoot();
      const work = path.join(root, 'work');
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(work, 'notes.txt'), 'hello world\n');

      const probe = make(work);
      const result = await probe.readWorkingFile(work, 'notes.txt', 1024 * 1024);
      expect(result.data.toString('utf8')).toBe('hello world\n');
      expect(result.size).toBe(Buffer.byteLength('hello world\n'));
    });

    it('refuses a path that climbs out of the worktree with ..', async () => {
      const root = tempRoot();
      const work = path.join(root, 'work');
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(root, 'secret.txt'), 'top secret\n');

      const probe = make(work);
      // normalizeRepoPath would already reject a literal ".." before this
      // ever ran in GitService, so this calls the probe directly to prove it
      // refuses the escape on its own, independent of that earlier check.
      await expect(probe.readWorkingFile(work, '../secret.txt', 1024 * 1024)).rejects.toThrow(InvalidInputError);
      await expect(probe.readWorkingFile(work, '../secret.txt', 1024 * 1024)).rejects.toThrow(/leaves the working folder/);
    });

    it('refuses a symlink inside the worktree that points outside it', async () => {
      const root = tempRoot();
      const work = path.join(root, 'work');
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(root, 'secret.txt'), 'top secret\n');
      symlinkSync(path.join('..', 'secret.txt'), path.join(work, 'link.txt'));

      const probe = make(work);
      await expect(probe.readWorkingFile(work, 'link.txt', 1024 * 1024)).rejects.toThrow(InvalidInputError);
      await expect(probe.readWorkingFile(work, 'link.txt', 1024 * 1024)).rejects.toThrow(/leaves the working folder/);
    });

    it('reports the real size and no content for a file over the limit', async () => {
      const root = tempRoot();
      const work = path.join(root, 'work');
      mkdirSync(work, { recursive: true });
      const big = 'x'.repeat(2000);
      writeFileSync(path.join(work, 'big.txt'), big);

      const probe = make(work);
      const result = await probe.readWorkingFile(work, 'big.txt', 1000);
      expect(result.size).toBe(2000);
      expect(result.data.length).toBe(0);
    });

    it('rejects a path that does not exist', async () => {
      const root = tempRoot();
      const work = path.join(root, 'work');
      mkdirSync(work, { recursive: true });

      const probe = make(work);
      await expect(probe.readWorkingFile(work, 'missing.txt', 1024 * 1024)).rejects.toThrow();
    });
  });
}
