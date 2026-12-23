// A fake "docker exec" into a volume project's own container (milestone
// M22). It never touches Docker. It runs the real command locally, at
// whatever folder the caller names as "root" or passes as the cwd.
//
// A volume project has no separate host path to translate (spec section
// 6.13 and CLAUDE.md's Docker rules: a named volume is not a bind mount), so
// the test gives the project's containerPath the exact value of a real temp
// folder. Git and the shell then see the very same path this fake runs
// against, the way the real container's own git would see its one mounted
// path. This exercises ContainerGitRunner, ContainerFileProbe, and
// GitService exactly the way RuntimeTaskAdapter and the real Docker CLI
// would, without touching Docker.
import { execFile } from 'node:child_process';
import type { CommandExecutor, CommandExecutorOptions, CommandResult } from '../../src/server/tasks/issues.js';
import type { Project } from '../../src/shared/types.js';

export interface FakeContainerCall {
  argv: string[];
  cwd?: string;
}

export interface FakeContainerExec extends CommandExecutor {
  calls: FakeContainerCall[];
}

export function createFakeContainerExec(root: string, env: NodeJS.ProcessEnv): FakeContainerExec {
  const calls: FakeContainerCall[] = [];
  return {
    calls,
    run(_project: Project, argv: string[], opts: CommandExecutorOptions = {}): Promise<CommandResult> {
      calls.push({ argv, cwd: opts.cwd });
      const cwd = opts.cwd ?? root;
      const [cmd, ...rest] = argv;
      return new Promise((resolve) => {
        const child = execFile(
          cmd!,
          rest,
          { cwd, env: { ...env, ...opts.env }, encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 },
          (err, stdout, stderr) => {
            const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
            const code = e ? (typeof e.code === 'number' ? e.code : 1) : 0;
            resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
          },
        );
        if (opts.input !== undefined) child.stdin?.end(opts.input);
        else child.stdin?.end();
      });
    },
  };
}
