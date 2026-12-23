// Project skills in ACC sessions (spec section 6.19, item 13.3, and section
// 11, item 17) and the judge's view of a runtime's own global files (spec
// section 6.19, item 9.2). Milestone M18. Every Docker call goes to a fake.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { upsertProjectAgent } from '../src/server/review/project-agents.js';
import { GLOBALS_SCRIPT, parseGlobalsOutput, runtimeGlobalFilesReader } from '../src/server/review/runtime-globals.js';
import type { DockerClient, ExecOptions, ExecResult } from '../src/server/sessions/docker.js';
import { StaticRuntimeProvider, type RuntimeHandle } from '../src/server/sessions/runtime-port.js';
import { SKILLS_ROOT, skillMarkdown, skillPluginFiles } from '../src/server/sessions/skills-plugin.js';
import type { RuntimeHandle as M2Handle } from '../src/shared/runtime.js';
import { FakeDescriber } from './helpers/fake-describer.js';
import { fakeSdk, msg, until, type FakeSdk } from './helpers/fake-sdk.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import { messages, reviewFixture, type ReviewFixture } from './helpers/review-fixture.js';
import { addProjects, STANDARD_PROJECTS } from './helpers/add-projects.js';

const HANDLE: RuntimeHandle = { container: 'acc-test-alpha', remoteUser: 'vscode', workdir: '/workspaces/alpha', arch: 'x64', libc: 'glibc' };

/** A fake docker client with an in-memory file system for /tmp/acc. */
class FakeDocker implements DockerClient {
  files = new Map<string, string>();
  calls: { command: string[]; opts: ExecOptions }[] = [];
  failWrites = false;
  async exec(container: string, command: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    this.calls.push({ command, opts });
    expect(container).toBe(HANDLE.container);
    const script = command[0] === 'sh' ? command[2] : null;
    const args = command.slice(4);
    if (script?.includes('mkdir -p')) return { code: 0, stdout: '', stderr: '' };
    if (script?.includes('cat > "$1"')) {
      if (this.failWrites) return { code: 1, stdout: '', stderr: 'disk full' };
      this.files.set(command[4]!, String(opts.input ?? ''));
      return { code: 0, stdout: '', stderr: '' };
    }
    if (script?.includes('wc -c')) {
      return { code: 0, stdout: args.map((p) => (this.files.has(p) ? `${Buffer.byteLength(this.files.get(p)!, 'utf8')}` : 'missing')).join('\n') + '\n', stderr: '' };
    }
    if (command[0] === 'rm') {
      const dir = command[3]!;
      for (const k of [...this.files.keys()]) if (k.startsWith(`${dir}/`)) this.files.delete(k);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }
  async cp(): Promise<void> {}
}

describe('project skills in sessions', () => {
  let f: Fixture;
  let ctx: AppContext;
  let app: FastifyInstance;
  let sdk: FakeSdk;
  let docker: FakeDocker;
  let alphaId: number;

  beforeEach(async () => {
    f = makeFixture();
    buildStandardWorkspace(f);
    sdk = fakeSdk();
    docker = new FakeDocker();
    ctx = createContext(f.config, {
      describer: new FakeDescriber(),
      sessions: {
        runtime: new StaticRuntimeProvider(HANDLE),
        query: sdk.queryFn,
        docker,
        binaries: { ensure: async () => '/tmp/acc/claude-test' },
        repoState: async () => ({ currentBranch: 'main', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
        ghToken: async () => ({ token: null, problem: 'no token in tests' }),
        worktreeRepair: async () => {},
      },
    });
    app = await buildApp(ctx);
    await addProjects(ctx, STANDARD_PROJECTS);
    alphaId = ctx.store.getByRelPath('alpha')!.id;
  });
  afterEach(async () => {
    await app.close();
    await ctx.close();
    f.cleanup();
  });

  const addSkill = (name: string, description: string, prompt: string) =>
    upsertProjectAgent(ctx.db, alphaId, { kind: 'skill', name, description, prompt }, new Date().toISOString());

  const start = async () => {
    const c = ctx.sessions.create({ projectId: alphaId });
    ctx.sessions.send(c.id, 'hello');
    const q = await sdk.next();
    await ctx.sessions.settled(c.id);
    return { id: c.id, q };
  };

  it('writes enabled skills as a local plugin in the container and passes it as options.plugins', async () => {
    addSkill('route-grading', 'Grades climbing routes: "V" scale only.', 'Use the V scale.\nNever use YDS.');
    addSkill('gym-hours', 'Knows the gym hours.', 'The gym opens at 6.');
    const disabled = addSkill('old-skill', 'Retired.', 'Do not use.');
    ctx.db.prepare('UPDATE project_agents SET enabled = 0 WHERE id = ?').run(disabled.id);
    upsertProjectAgent(ctx.db, alphaId, { kind: 'agent', name: 'route-finder', description: 'Finds routes.', prompt: 'Find routes.' }, new Date().toISOString());

    const { id, q } = await start();
    const plugins = q.options.plugins!;
    expect(plugins).toHaveLength(1);
    const dir = plugins[0]!.path;
    expect(plugins[0]).toMatchObject({ type: 'local', skipMcpDiscovery: true });
    expect(dir.startsWith(`${SKILLS_ROOT}/conv-${id}-`)).toBe(true);
    // Agents still arrive as options.agents.
    expect(Object.keys(q.options.agents!)).toEqual(['route-finder']);

    // The files sit only under the session's temp folder, never in the project.
    expect([...docker.files.keys()].sort()).toEqual([`${dir}/.claude-plugin/plugin.json`, `${dir}/skills/gym-hours/SKILL.md`, `${dir}/skills/route-grading/SKILL.md`]);
    const skill = docker.files.get(`${dir}/skills/route-grading/SKILL.md`)!;
    expect(skill).toBe('---\nname: route-grading\ndescription: "Grades climbing routes: \\"V\\" scale only."\n---\n\nUse the V scale.\nNever use YDS.\n');
    expect(JSON.parse(docker.files.get(`${dir}/.claude-plugin/plugin.json`)!)).toMatchObject({ name: 'acc-project' });
    // Contents travel over stdin only, as the remote user.
    for (const c of docker.calls) {
      expect(c.command.join(' ')).not.toContain('Never use YDS');
      expect(c.command.join(' ')).not.toContain('/workspaces/alpha');
      expect(c.opts.user).toBe('vscode');
    }
    expect(docker.calls.filter((c) => c.opts.input !== undefined)).toHaveLength(3);

    // The folder goes away when the Claude process ends.
    q.emit(msg.result());
    q.finish();
    await until(() => docker.calls.some((c) => c.command[0] === 'rm'));
    const rm = docker.calls.find((c) => c.command[0] === 'rm')!;
    expect(rm.command).toEqual(['rm', '-rf', '--', dir]);
    await until(() => docker.files.size === 0);
  });

  it('passes no plugin and runs no exec when the project has no skills', async () => {
    const { q } = await start();
    expect(q.options.plugins).toBeUndefined();
    expect(docker.calls.filter((c) => c.command[0] === 'sh' && c.command[2]!.includes('cat >'))).toHaveLength(0);
  });

  it('starts without the skills and adds a note when the write fails', async () => {
    addSkill('route-grading', 'Grades routes.', 'Use the V scale.');
    docker.failWrites = true;
    const { id, q } = await start();
    expect(q.options.plugins).toBeUndefined();
    const notes = ctx.sessions.store.listMessages(id).filter((m) => m.type === 'acc_note');
    expect(JSON.stringify(notes)).toContain("could not give the agent the project's skills");
  });

  it('leaves out names that Claude Code would refuse', () => {
    const files = skillPluginFiles([
      { name: 'Bad Name', description: 'x', body: 'x' },
      { name: '../escape', description: 'x', body: 'x' },
      { name: 'ok-skill', description: 'line one\nline two', body: 'Body.' },
      { name: 'ok-skill', description: 'repeat', body: 'Again.' },
    ]);
    expect(files.map((f) => f.rel)).toEqual(['.claude-plugin/plugin.json', 'skills/ok-skill/SKILL.md']);
    expect(skillMarkdown({ name: 'ok-skill', description: 'line one\nline two', body: 'Body.' })).toContain('description: "line one line two"');
    expect(skillPluginFiles([{ name: 'Bad Name', description: 'x', body: 'x' }])).toEqual([]);
  });
});

describe('the global files that the judge reads', () => {
  let r: ReviewFixture;
  let reads: { projectId: number; container: string }[];
  let runtimeCopy: { claudeMd: string | null; styleExamples: string | null; container: string } | null;

  beforeEach(async () => {
    reads = [];
    runtimeCopy = null;
    r = await reviewFixture({
      runtimeGlobalFiles: async (projectId, container) => {
        reads.push({ projectId, container });
        return runtimeCopy;
      },
    });
  });
  afterEach(async () => {
    await r.close();
  });

  const flagged = async (container: string | null) => {
    const c = r.ctx.sessions.create({ projectId: r.alphaId }).id;
    const m = messages(r.ctx);
    m.dave(c, 'Fix the bug.');
    m.agent(c, 'Working on it.');
    m.stop(c);
    if (container) r.ctx.db.prepare('UPDATE conversations SET runtime_container = ? WHERE id = ?').run(container, c);
    await r.ctx.review.check(c, r.clock.now().toISOString());
    return c;
  };

  it("reads the runtime's own copies when the runtime runs", async () => {
    runtimeCopy = { claudeMd: '# Container copy\n1. Use numbered lists.', styleExamples: null, container: 'vsc-alpha-1234' };
    const c = await flagged('vsc-alpha-1234');
    const res = await r.ctx.review.runJudge(c);
    expect(reads).toEqual([{ projectId: r.alphaId, container: 'vsc-alpha-1234' }]);
    const input = r.judge.inputs[0]!;
    expect(input.globalClaudeMd).toContain('Container copy');
    expect(input.globalStyleExamples).toBeNull();
    expect(input.globalFilesSource).toContain('vsc-alpha-1234');
    expect(input.globalFilesSource).toContain('docker exec');
    expect(res.globalFilesSource).toBe(input.globalFilesSource);
  });

  it('falls back to the host copies and says so when the runtime is not running', async () => {
    const c = await flagged('vsc-alpha-1234');
    await r.ctx.review.runJudge(c);
    const input = r.judge.inputs[0]!;
    expect(input.globalClaudeMd).toContain('Write one idea per sentence.');
    expect(input.globalFilesSource).toContain('not running');
    expect(input.globalFilesSource).toContain('host copies');
  });

  it('uses the host copies for a conversation without a runtime', async () => {
    const c = await flagged(null);
    await r.ctx.review.runJudge(c);
    expect(reads).toEqual([]);
    expect(r.judge.inputs[0]!.globalFilesSource).toContain('host copies');
  });

  it('splits the read-only script output into the two files', () => {
    const marker = '@@ACC-abc@@';
    const out = `${marker} CLAUDE.md present 12\n# Rules\nOne.\n\n${marker} style-examples.md missing 0\n`;
    expect(parseGlobalsOutput(out, marker)).toEqual({ claudeMd: '# Rules\nOne.\n', styleExamples: null });
    const big = `${marker} CLAUDE.md present 40000\nabc\n${marker} style-examples.md present 3\nxyz\n`;
    const parsed = parseGlobalsOutput(big, marker);
    expect(parsed.claudeMd).toContain('10000 more bytes cut');
    expect(parsed.styleExamples).toBe('xyz');
  });

  it('reads over docker exec only from the running runtime that the conversation used', async () => {
    const handle = { containerName: 'vsc-alpha-1234', containerId: 'abc123', remoteUser: 'vscode' } as M2Handle;
    const execs: string[][] = [];
    const reader = runtimeGlobalFilesReader({
      getHandle: async (id) => (id === 1 ? handle : null),
      exec: async (_h, argv) => {
        execs.push(argv);
        return { code: 0, stdout: `${argv[4]} CLAUDE.md present 5\nRules\n${argv[4]} style-examples.md missing 0\n`, stderr: '' };
      },
    });
    expect(await reader(2, 'vsc-alpha-1234')).toBeNull();
    expect(await reader(1, 'another-container')).toBeNull();
    expect(execs).toHaveLength(0);
    expect(await reader(1, 'vsc-alpha-1234')).toEqual({ claudeMd: 'Rules', styleExamples: null, container: 'vsc-alpha-1234' });
    expect(execs[0]!.slice(0, 3)).toEqual(['sh', '-c', GLOBALS_SCRIPT]);
    expect(GLOBALS_SCRIPT).not.toMatch(/>\s*"?\$d/);
  });
});
