// Opt-in test for volume-project task worktrees against the real Docker
// daemon (milestone M22, Dave's 2026-12-23 decision that volume projects get
// per-task branches).
//
//   ACC_DOCKER_TESTS=1 npx vitest run test/volume-tasks-docker.test.ts
//
// It builds the acc-runner image, starts a real ACC container for a volume
// project, seeds the project's volume with a tiny repo through a throwaway
// container, then exercises the task service's branch and worktree
// creation, listing, and removal through that running container, the same
// mechanism src/server/tasks/runtime-git.ts and
// src/server/runtime/adapters.ts already use for gh.
//
// Every container, image, and volume carries the labels acc.test=true and
// acc.test.owner=m22-<pid>. The test removes everything it creates at the
// end. It never mounts Dave's real volumes.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { PathTranslator } from '../src/server/paths.js';
import type { VolumeNames } from '../src/server/runtime/constants.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { makeGitFixture } from './helpers/git-fixture.js';

const ENABLED = process.env.ACC_DOCKER_TESTS === '1';

const RUN = `m22-${process.pid}`;
const OWNER_LABEL = 'acc.test.owner';
const OWNER = `${OWNER_LABEL}=${RUN}`;
const SLUG = `m22demo${process.pid}`;
const VOLUMES: VolumeNames = {
  claudeConfig: `acc-test-${RUN}-claude`,
  gcloud: `acc-test-${RUN}-gcloud`,
  ghShared: `acc-test-${RUN}-gh-shared`,
  sf: `acc-test-${RUN}-sf`,
};
/** The login volumes of the two test accounts. */
const GH = { personal: `acc-test-${RUN}-gh-personal`, work: `acc-test-${RUN}-gh-work` };
const ALL_VOLUMES = [...Object.values(VOLUMES), ...Object.values(GH)];
const IMAGE = `acc-runner:test-${RUN}`;
const PROJECT_VOLUME = `acc-test-${RUN}-project`;

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function dockerQuiet(...args: string[]): void {
  try {
    docker(...args);
  } catch {
    // Cleanup of something that is already gone.
  }
}

describe.skipIf(!ENABLED)('volume project task worktrees on real Docker (milestone M22)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const fixtureRoot = path.join(repoRoot, 'projects', `m22-docker-test-${process.pid}`);
  const workspace = path.join(fixtureRoot, 'workspace');
  const home = path.join(fixtureRoot, 'home');
  let tmp: string;
  let ctx: AppContext;
  let projectId: number;
  const createdContainers: string[] = [];

  beforeAll(async () => {
    if (!process.env.HOST_WORKSPACE_DIR) throw new Error('The Docker tests need HOST_WORKSPACE_DIR.');
    const outer = new PathTranslator('/workspace', process.env.HOST_WORKSPACE_DIR);
    const hostWorkspace = outer.containerToHost(workspace)!;
    const hostHome = outer.containerToHost(home)!;

    mkdirSync(workspace, { recursive: true });
    mkdirSync(path.join(home, '.claude'), { recursive: true });

    // A tiny real repo to seed the project's volume with, through a
    // throwaway container that binds this host folder read-only. A volume
    // project's own clone container works the same way (src/server/add-
    // project/volumes.ts), but it clones from a real git origin. This test
    // only needs a repo inside the volume, so it seeds one directly.
    const seedRepo = path.join(workspace, 'seed-repo');
    const g = makeGitFixture(fixtureRoot);
    g.initRepo(seedRepo, { 'CLAUDE.md': '# Vol Demo\n', 'src/app.ts': 'export const v = 1;\n' });

    writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# test global rules\n');
    writeFileSync(path.join(home, '.claude', 'style-examples.md'), '# test style\n');

    tmp = mkdtempSync(path.join(os.tmpdir(), 'acc-m22-docker-test-'));
    const config = loadConfig({
      ACC_INSTANCE: 'dev',
      ACC_DATA_DIR: path.join(tmp, 'data'),
      ACC_WORKSPACE_DIR: workspace,
      ACC_REPO_DIR: path.join(workspace, '_agent-command-center'),
      ACC_HOST_CLAUDE_PROJECTS: path.join(tmp, 'records'),
      HOST_WORKSPACE_DIR: hostWorkspace,
      HOST_USERPROFILE: hostHome,
      ACC_WEB_DIST_DIR: path.join(tmp, 'no-web'),
    });
    ctx = createContext(config, {
      describer: new FakeDescriber(),
      runtime: {
        volumes: VOLUMES,
        baseImage: IMAGE,
        extraLabels: { 'acc.test': 'true', [OWNER_LABEL]: RUN },
        localClaudeDir: path.join(home, '.claude'),
        definitionsDir: path.join(tmp, 'containers'),
      },
    });

    // Pre-create every shared volume with the test labels before the runtime
    // touches them, the same as test/runtime-docker.test.ts. Left to itself
    // the runtime auto-creates these on first use with no labels, so the
    // cleanup below would skip them and leak acc-test-m22-<pid>-claude and
    // -gcloud on every run.
    for (const v of ALL_VOLUMES) docker('volume', 'create', '--label', 'acc.test=true', '--label', OWNER, v);
    docker('volume', 'create', '--label', 'acc.test=true', '--label', OWNER, PROJECT_VOLUME);
    const project = ctx.store.addVolumeProject(
      {
        slug: SLUG,
        name: 'M22 Docker Demo',
        volumeName: PROJECT_VOLUME,
        facts: { kind: 'repo', hasDevcontainer: false, hasGit: true, gitRemote: null },
      },
      { vcAccountId: null, asanaAccountId: null },
    );
    projectId = project.id;

    await ctx.runtime.buildRunner();

    const hostSeedRepo = outer.containerToHost(seedRepo)!;
    docker(
      'run',
      '--rm',
      '--label',
      'acc.test=true',
      '--label',
      OWNER,
      '--mount',
      `type=bind,source=${hostSeedRepo},target=/seed,readonly`,
      '--mount',
      `type=volume,source=${PROJECT_VOLUME},target=/project`,
      '--user',
      'root',
      IMAGE,
      'sh',
      '-c',
      'git -c safe.directory=/seed/.git clone --no-recurse-submodules -- /seed /project && chown -R 1000:1000 /project',
    );
  }, 30 * 60_000);

  afterAll(async () => {
    if (!ENABLED) return;
    try {
      ctx?.close();
    } finally {
      const list = (...args: string[]) => {
        try {
          return docker(...args).split('\n').map((x) => x.trim()).filter(Boolean);
        } catch {
          return [];
        }
      };
      const ids = new Set(createdContainers);
      for (const cid of list('ps', '-a', '-q', '--no-trunc', '--filter', `label=${OWNER}`)) ids.add(cid);
      for (const cid of ids) {
        const owner = list('inspect', '--format', `{{index .Config.Labels "${OWNER_LABEL}"}}`, cid)[0];
        if (owner === RUN) dockerQuiet('rm', '-f', '-v', cid);
      }
      for (const v of [...ALL_VOLUMES, PROJECT_VOLUME]) {
        const owner = list('volume', 'inspect', '--format', `{{index .Labels "${OWNER_LABEL}"}}`, v)[0];
        if (owner === RUN) dockerQuiet('volume', 'rm', '-f', v);
      }
      for (const img of list('images', '-q', '--filter', `label=${OWNER}`)) dockerQuiet('rmi', '-f', img);
      rmSync(fixtureRoot, { recursive: true, force: true });
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it('creates a branch and worktree inside the real container, lists them, and removes the worktree without deleting the branch', async () => {
    const handle = await ctx.runtime.ensureRunning(projectId);
    createdContainers.push(handle.containerId);
    expect(handle).toMatchObject({ kind: 'acc', projectFolder: `/workspaces/${SLUG}` });
    const claudeMd = await ctx.runtime.exec(handle, ['cat', 'CLAUDE.md']);
    expect(claudeMd.stdout).toBe('# Vol Demo\n');

    const preview = await ctx.tasks.preview(projectId, { name: 'Add dark mode' });
    expect(preview).toMatchObject({ mode: 'worktree', branch: 'add-dark-mode', branchExists: false, problems: [] });
    expect(preview.actions.join(' ')).toContain(`is stored in ACC volume ${PROJECT_VOLUME}`);

    const task = await ctx.tasks.create(projectId, { name: 'Add dark mode', planKey: preview.planKey });
    expect(task).toMatchObject({ mode: 'worktree', branch: 'add-dark-mode', worktreeRelPath: '.claude/worktrees/add-dark-mode' });

    // The worktree really exists inside the container, not on ACC's own side.
    const inside = await ctx.runtime.exec(handle, ['cat', '.claude/worktrees/add-dark-mode/CLAUDE.md']);
    expect(inside.stdout).toBe('# Vol Demo\n');

    const worktrees = await ctx.tasks.worktrees(projectId);
    expect(worktrees.map((w) => w.relPath).sort()).toEqual(['', '.claude/worktrees/add-dark-mode']);
    const branches = await ctx.tasks.branches(projectId);
    expect(branches.local.map((b) => b.name).sort()).toEqual(['add-dark-mode', 'main']);
    const tree = await ctx.tasks.tree(task.id);
    expect(tree.entries.map((x) => x.name).sort()).toEqual(['CLAUDE.md', 'src']);

    // Finish and remove the worktree, still through the container. ACC
    // never deletes the branch (spec section 6.13, item 11).
    await ctx.tasks.markDone(task.id);
    await ctx.tasks.removeWorktree(task.id);
    const gone = await ctx.runtime.exec(handle, ['sh', '-c', 'test -d .claude/worktrees/add-dark-mode && echo yes || echo no']);
    expect(gone.stdout.trim()).toBe('no');
    const stillThere = await ctx.runtime.exec(handle, ['git', 'branch', '--list', 'add-dark-mode']);
    expect(stillThere.stdout).toContain('add-dark-mode');
  }, 10 * 60_000);
});
