// A temporary bare repo that borrows a project's commits.
//
// An agent can write to its project's .git/config. That file can rewrite a
// push URL, name another program for the NAS to run, or add more branches to
// a push. ACC pushes with the NAS key, which opens every repo on the NAS, so
// it must not read that file. ACC therefore reads the NAS and pushes from this
// repo. It has its own config and sees the project's commits through git's
// "alternates" file.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GitRunner } from '../git/exec.js';

export async function withCleanRepo<T>(runner: GitRunner, projectDir: string, fn: (gitDir: string) => Promise<T>): Promise<T> {
  const gitDir = await mkdtemp(path.join(os.tmpdir(), 'acc-nas-git-'));
  try {
    await runner.run(['init', '--bare', '--quiet', '--template=', '.'], { cwd: gitDir });
    // A commit graph states each commit's parents without proof, and an agent could forge one. Git must read the commits themselves.
    await runner.run(['config', 'core.commitGraph', 'false'], { cwd: gitDir });
    await writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${path.join(projectDir, '.git', 'objects')}\n`);
    return await fn(gitDir);
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}
