// The live test of empty worktrees (spec section 6.13, item 18, and section 8,
// item 11). Opt in with ACC_DOCKER_TESTS=1 ACC_LIVE=1.
//
// It holds one real conversation in a throwaway container. ACC then removes the
// task's empty worktree and branch, and the next message must recreate both and
// resume the same Claude session, which still knows a codeword. The repo lives
// inside the container, so git runs there, as in a volume project. The container
// carries the label acc.test=true and is removed at the end.
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../src/server/context.js';
import { StaticRuntimeProvider } from '../src/server/sessions/runtime-port.js';
import type { CommandExecutor } from '../src/server/tasks/issues.js';
import { FixedRuntimeGit } from '../src/server/tasks/runtime-git.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { until } from './helpers/fake-sdk.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { saveLiveProvider } from './helpers/live-provider.js';

const LIVE = process.env.ACC_DOCKER_TESTS === '1' && process.env.ACC_LIVE === '1';
const MODEL = process.env.ACC_LIVE_MODEL ?? 'claude-sonnet-5-6';
const DIR = '/workspaces/demo';
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

describe.skipIf(!LIVE)('an empty worktree with a real Claude session', () => {
  let f: Fixture;
  let ctx: AppContext;
  let container = '';
  const sh = (script: string) => docker('exec', '-w', DIR, container, 'sh', '-c', script);

  beforeAll(() => {
    container = `acc-test-empty-worktree-${Date.now()}`;
    docker('run', '-d', '--label', 'acc.test=true', '--name', container, '-u', 'vscode', '-v', 'gcloud-config:/home/vscode/.config/gcloud:ro', 'mcr.microsoft.com/devcontainers/base:bookworm', 'sleep', 'infinity');
    docker('exec', '-u', 'root', container, 'sh', '-c', `mkdir -p ${DIR} && chown vscode:vscode ${DIR}`);
    sh('git init -q -b main && git config user.name T && git config user.email t@example.invalid && echo one > a.txt && echo .env > .gitignore && git add . && git commit -qm one');
    const exec: CommandExecutor = {
      run: async (_p, argv, o) => {
        const env = Object.entries(o?.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
        const r = spawnSync('docker', ['exec', '-w', o?.cwd ?? DIR, ...env, container, ...argv], { encoding: 'utf8' });
        return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
    };
    f = makeFixture();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      volumeExec: exec,
      runtimeGit: new FixedRuntimeGit(docker('exec', container, 'git', '--version')),
      sessions: {
        runtime: new StaticRuntimeProvider({ container, remoteUser: 'vscode', workdir: DIR, arch: docker('exec', container, 'uname', '-m') === 'aarch64' ? 'arm64' : 'x64', libc: 'glibc' }),
        extraOptions: { maxTurns: 4 },
      },
    });
    saveLiveProvider(ctx);
  }, 120_000);

  afterAll(async () => {
    try {
      await ctx?.close();
    } finally {
      if (container) docker('rm', '-f', container);
      f?.cleanup();
    }
  }, 60_000);

  it('resumes the same session after ACC removed and recreated the worktree', async () => {
    const added = ctx.store.addVolumeProject(
      { slug: 'demo', name: 'Demo', volumeName: 'acc-dev-project-demo', facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null } },
      { vcAccountId: null, asanaAccountId: null },
    );
    ctx.db.prepare('UPDATE projects SET container_path = ? WHERE id = ?').run(DIR, added.id);
    const preview = await ctx.tasks.preview(added.id, { name: 'Remember a word' });
    expect(preview.problems).toEqual([]);
    const task = await ctx.tasks.create(added.id, { name: 'Remember a word', planKey: preview.planKey });
    const wt = task.worktreeRelPath!;
    const c = ctx.sessions.create({ projectId: added.id, taskId: task.id, model: MODEL });
    const turn = async (text: string) => {
      const results = () => ctx.sessions.messages(c.id).filter((m) => m.type === 'result');
      const before = results().length;
      ctx.sessions.send(c.id, text);
      await until(() => results().length > before || ctx.sessions.get(c.id)!.state === 'error', 90_000);
      expect(ctx.sessions.get(c.id)!.lastError).toBeNull();
      return (results().at(-1)!.content as { result?: string }).result ?? '';
    };
    await turn('The codeword is BLUE-HERON-42. Use no tools. Reply with only the word ok.');
    const session = ctx.sessions.get(c.id)!.sdkSessionId;
    sh(`echo A=1 > ${wt}/.env`);

    // The Claude process is idle but still runs in the worktree. ACC ends it first.
    expect(ctx.sessions.isLive(c.id)).toBe(true);
    await ctx.tasks.markDone(task.id);
    expect(ctx.tasks.task(task.id).branchRemovedAt).not.toBeNull();
    expect(sh('ls .claude/worktrees; git branch --format="%(refname:short)"')).toBe('main');
    sh('echo two > a.txt && git commit -qam two');

    expect(await turn('Use no tools. Which codeword did I give you? Reply with only the codeword.')).toContain('BLUE-HERON-42');
    expect(ctx.sessions.get(c.id)!.sdkSessionId).toBe(session);
    expect(sh(`cat ${wt}/a.txt`)).toBe('two');
  }, 240_000);
});
