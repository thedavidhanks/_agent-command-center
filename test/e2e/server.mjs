// Starts the built ACC server against a small fixture workspace for the
// Playwright tests (milestone M7). Run `npm run build` first.
//
// Safety rules for this launcher:
//   1. The workspace, the data folder, and the git config live under
//      ACC_E2E_ROOT in the system temp folder. The launcher deletes and
//      rebuilds that folder at every start.
//   2. VITEST=1 makes createContext use a Docker runner that refuses every
//      command, so no container ever starts. The session manager gets a fixed
//      runtime handle and a Docker client that refuses every command.
//   3. ANTHROPIC_VERTEX_PROJECT_ID is removed, so indexing never calls Claude.
//   4. The session manager runs the scripted fake query in fake-sdk.mjs, so no
//      Claude process starts and no model is called.
//   5. VITEST=1 also makes Asana, SSH, GitHub, and push calls refuse. The
//      launcher injects recording fakes for them instead (milestone M13), so
//      the Phase 3 pages can show a success path. The fakes never reach the
//      network. The Asana fake answers only GET requests from fixed data.
//   6. auth.start(), runtime.start(), and indexer.start() are never called.
//   7. The catalog scans a fixture Claude config folder under ACC_E2E_ROOT,
//      never Dave's own folder.
//
// Conversations, messages, prompts, and answers go through the real session
// manager and prompt broker (milestone M3). The launcher adds test-only routes
// under /__e2e/ that seed alerts, prompts, and conversations by sending
// scripted messages to the fake agent.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = Number(process.env.ACC_E2E_PORT ?? 4398);
const root = process.env.ACC_E2E_ROOT ?? path.join(os.tmpdir(), `acc-e2e-${port}`);

if (!root.startsWith(os.tmpdir())) throw new Error(`ACC_E2E_ROOT must sit in ${os.tmpdir()}`);
rmSync(root, { recursive: true, force: true });
const workspace = path.join(root, 'workspace');
const dataDir = path.join(root, 'data');
const records = path.join(root, 'claude-projects');
for (const d of [workspace, dataDir, records]) mkdirSync(d, { recursive: true });

// A private git config, so Dave's own settings never apply.
const gitConfig = path.join(root, '.gitconfig');
writeFileSync(gitConfig, '[user]\n\tname = ACC Test\n\temail = acc-test@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.HOME = root;
process.env.VITEST = '1';
delete process.env.ANTHROPIC_VERTEX_PROJECT_ID;
delete process.env.ACC_DOCKER_TESTS;

const write = (rel, content = '') => {
  const p = path.join(workspace, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const git = (rel, ...args) => execFileSync('git', args, { cwd: path.join(workspace, rel), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

// ---- The fixture workspace ----------------------------------------------------
write('climbing-log/CLAUDE.md', '# Climbing log\n');
write('climbing-log/README.md', '# Climbing log\n\nTracks routes, grades, and sessions at the gym.\n');
write('climbing-log/src/routes.ts', "export const routes = ['Arete', 'Crimp line'];\n");
git('climbing-log', 'init', '-q');
git('climbing-log', 'add', '-A');
git('climbing-log', 'commit', '-q', '-m', 'Start the climbing log');

write('rice-link-shortener/.claude/settings.json', '{}\n');
write('rice-link-shortener/README.md', '# Link shortener\n');
git('rice-link-shortener', 'init', '-q');
git('rice-link-shortener', 'add', '-A');
git('rice-link-shortener', 'commit', '-q', '-m', 'Initial commit');
git('rice-link-shortener', 'remote', 'add', 'origin', 'https://github.com/example/rice-link-shortener.git');

write('employee-portal/CLAUDE.md', '# Employee portal\n');
write('employee-portal/.devcontainer/devcontainer.json', '{ "image": "mcr.microsoft.com/devcontainers/base:bookworm" }\n');
write('claude-convos/CLAUDE.md', '# Topic conversations\n');
write('claude-convos/travel-assistant/CLAUDE.md', '# Travel assistant\n');
write('claude-convos/meal-planner/.claude/settings.json', '{}\n');

const DESCRIPTIONS = {
  'climbing-log': ['A small web app that tracks climbing routes, grades, and gym sessions.', ['climbing', 'bouldering', 'routes', 'grades']],
  'rice-link-shortener': ['A URL shortener for Rice University departments with click statistics.', ['links', 'urls', 'redirects', 'analytics']],
  'employee-portal': ['The HR self-service portal where staff update records and request leave.', ['hr', 'staff', 'leave', 'salesforce']],
  'claude-convos': ['Topic conversations that have no code of their own.', ['topics', 'notes']],
  'claude-convos/travel-assistant': ['Plans trips, books trains, and prints itineraries.', ['travel', 'itinerary', 'trains', 'chicago']],
  'claude-convos/meal-planner': ['Weekly meal plans and shopping lists for the family.', ['food', 'recipes', 'groceries']],
};

// ---- A fixture Claude config folder for the catalog (milestone M13) ------------
const claudeDir = path.join(root, 'claude');
const writeClaude = (rel, content) => {
  const p = path.join(claudeDir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
};
writeClaude('plugins/known_marketplaces.json', {
  'github-workflows': { source: { source: 'github', repo: 'thedavidhanks/github-workflows' } },
  impeccable: { source: { source: 'github', repo: 'pbakaus/impeccable' } },
  'claude-plugins-official': { source: { source: 'github', repo: 'anthropics/claude-plugins-official' } },
});
writeClaude('plugins/installed_plugins.json', { version: 2, plugins: {} });
writeClaude('plugins/marketplaces/github-workflows/.claude-plugin/marketplace.json', {
  name: 'github-workflows',
  plugins: [{ name: 'github-workflow', source: './plugins/github-workflow', description: 'Issue, pull request, and roadmap skills in the house format.', version: '1.4.0' }],
});
const gw = 'plugins/marketplaces/github-workflows/plugins/github-workflow';
writeClaude(`${gw}/.claude-plugin/plugin.json`, { name: 'github-workflow', version: '1.4.0', description: 'Issue, pull request, and roadmap skills in the house format.' });
writeClaude(`${gw}/skills/next-issue/SKILL.md`, '---\nname: next-issue\ndescription: Recommend the single next issue to work on and why.\n---\n');
writeClaude(`${gw}/skills/open-pull-request/SKILL.md`, '---\nname: open-pull-request\ndescription: Check a branch before it becomes a pull request against the base branch.\n---\n');
writeClaude(`${gw}/agents/code-writer.md`, '---\nname: code-writer\ndescription: Changes code on an isolated branch and hands it to the test engineer.\nmodel: opus\n---\n');
writeClaude('plugins/marketplaces/impeccable/.claude-plugin/marketplace.json', { name: 'impeccable', plugins: [{ name: 'impeccable', source: './plugin', version: '4.13.20' }] });
writeClaude('plugins/marketplaces/impeccable/plugin/.claude-plugin/plugin.json', { name: 'impeccable', description: 'Design, critique, and polish a front end.', version: '4.13.20' });
writeClaude('plugins/marketplaces/impeccable/plugin/skills/impeccable/SKILL.md', '---\nname: impeccable\ndescription: Design, redesign, critique, audit, or polish a front end.\n---\n');
writeClaude('plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json', {
  name: 'claude-plugins-official',
  plugins: [
    { name: 'playwright', source: './plugins/playwright', description: 'Browser automation through the Playwright MCP server.', version: '0.2.0' },
    { name: 'code-review', source: './plugins/code-review', description: 'Review a diff for correctness bugs.', version: '1.0.0' },
  ],
});
const pw = 'plugins/marketplaces/claude-plugins-official/plugins/playwright';
writeClaude(`${pw}/.claude-plugin/plugin.json`, { name: 'playwright', version: '0.2.0', description: 'Browser automation through the Playwright MCP server.' });
writeClaude(`${pw}/.mcp.json`, { mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } } });
const cr = 'plugins/marketplaces/claude-plugins-official/plugins/code-review';
writeClaude(`${cr}/.claude-plugin/plugin.json`, { name: 'code-review', version: '1.0.0', description: 'Review a diff for correctness bugs.' });
writeClaude(`${cr}/skills/code-review/SKILL.md`, '---\nname: code-review\ndescription: Review the current diff for correctness bugs.\n---\n');
const claudeUserConfig = path.join(claudeDir, '.claude.json');
writeFileSync(
  claudeUserConfig,
  JSON.stringify({
    mcpServers: {
      context7: { type: 'http', url: 'https://mcp.context7.com/mcp', headers: { CONTEXT7_API_KEY: 'fixture-not-a-secret' } },
      'sf-docs': { command: 'npx', args: ['-y', 'sf-docs-mcp'], env: { SF_DOCS_TOKEN: 'fixture-not-a-secret' } },
    },
  }),
);

// ---- Recording fakes for SSH, GitHub, push, and Asana (milestone M13) ------------
const fakeCalls = [];
const fakeModes = { sshTest: 'fail' };
const sshExecutor = {
  run: async (target, command) => {
    fakeCalls.push({ kind: 'ssh', host: target.host, user: target.user, command });
    if (command.includes('ACC_BASE_OK')) {
      return fakeModes.sshTest === 'ok'
        ? { code: 0, stdout: 'git version 2.39.2\nACC_BASE_OK\n', stderr: '' }
        : { code: 255, stdout: '', stderr: 'Permission denied (publickey).' };
    }
    return { code: 0, stdout: '', stderr: '' };
  },
};
const githubExecutor = {
  run: async (login, argv) => {
    fakeCalls.push({ kind: 'github', login, argv });
    return { code: 0, stdout: `https://github.com/${argv[3] ?? ''}\n`, stderr: '' };
  },
};
const pushExecutor = {
  push: async (req) => {
    const argv = ['git', 'push', '-u', 'origin', req.branch];
    fakeCalls.push({ kind: 'push', remoteKind: req.remoteKind, githubLogin: req.githubLogin, argv });
    return { code: 0, stdout: '', stderr: '', argv };
  },
};

const ASANA_USERS = {
  'asana-test-work-token': {
    gid: '9001',
    name: 'David Hanks',
    email: 'dave@example.invalid',
    workspaces: [
      { gid: '1001', name: 'Rice University' },
      { gid: '1002', name: 'Rice TSS sandbox' },
    ],
  },
  'asana-test-personal-token': { gid: '9002', name: 'David Hanks', email: 'dave@example.invalid', workspaces: [{ gid: '2001', name: 'Home' }] },
};
const ASANA_TASKS = [
  { gid: '5001', name: 'Add grade filters to the climbing log', notes: 'The gym asked for a V-grade filter on the route list.\nKeep the current sort.', due_on: '2027-01-08', workspace: { gid: '1001' } },
  { gid: '5002', name: 'Fix the broken link report', notes: 'Department admins see a 500 on the report page.', due_on: null, workspace: { gid: '1001' } },
  { gid: '5003', name: 'Plan the January train trip', notes: 'Chicago to Saint Louis, three days.', due_on: '2027-01-20', workspace: { gid: '2001' } },
];
const asanaTask = (t) => ({ ...t, permalink_url: `https://app.asana.com/0/0/${t.gid}`, completed: false });
/** Answers like Asana's REST API from fixed data. It throws on anything but GET, like the real read-only wrapper. */
async function asanaFetch(url, init = {}) {
  if ((init.method ?? 'GET') !== 'GET' || (init.body !== undefined && init.body !== null)) throw new Error('The Asana fake answers only GET.');
  const token = (init.headers?.Authorization ?? '').replace(/^Bearer /, '');
  const user = ASANA_USERS[token];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  fakeCalls.push({ kind: 'asana', url });
  if (!user) return reply(401, { errors: [{ message: 'Not Authorized' }] });
  const u = new URL(url);
  if (u.pathname.endsWith('/users/me')) return reply(200, { data: user });
  const one = /\/tasks\/(\d+)$/.exec(u.pathname);
  if (one) {
    const t = ASANA_TASKS.find((x) => x.gid === one[1]);
    return t ? reply(200, { data: { ...asanaTask(t), assignee: { gid: user.gid } } }) : reply(404, { errors: [] });
  }
  if (u.pathname.endsWith('/tasks')) {
    const ws = u.searchParams.get('workspace');
    return reply(200, { data: ASANA_TASKS.filter((t) => t.workspace.gid === ws).map(asanaTask), next_page: null });
  }
  return reply(404, { errors: [] });
}

// ---- The server ----------------------------------------------------------------
const { loadConfig } = await import(path.join(repo, 'dist/node/server/config.js'));
const { createContext } = await import(path.join(repo, 'dist/node/server/context.js'));
const { buildApp } = await import(path.join(repo, 'dist/node/server/app.js'));
const { StaticRuntimeProvider } = await import(path.join(repo, 'dist/node/server/sessions/runtime-port.js'));
const { createFakeSdk } = await import('./fake-sdk.mjs');

const config = loadConfig({
  ...process.env,
  ACC_INSTANCE: 'dev',
  ACC_PORT: String(port),
  ACC_LISTEN_HOST: '127.0.0.1',
  ACC_DATA_DIR: dataDir,
  ACC_WORKSPACE_DIR: workspace,
  ACC_REPO_DIR: path.join(workspace, '_agent-command-center'),
  ACC_HOST_CLAUDE_PROJECTS: records,
  ACC_WEB_DIST_DIR: path.join(repo, 'dist/web'),
  HOST_WORKSPACE_DIR: '/home/dave/workspace',
});

const sdk = createFakeSdk();
const refuse = async () => {
  throw new Error('Docker is off in the browser tests');
};
const ctx = createContext(config, {
  log: () => {},
  claudeConfigDir: claudeDir,
  claudeUserConfigFile: claudeUserConfig,
  sshExecutor,
  githubExecutor,
  pushExecutor,
  asanaFetch,
  // A fixed runtime git version, so a task preview never tries to start a container.
  runtimeGit: { gitVersion: async () => 'git version 2.56.1' },
  sessions: {
    runtime: new StaticRuntimeProvider((projectId) => ({
      container: `acc-e2e-${projectId}`,
      remoteUser: 'vscode',
      workdir: `/workspaces/project-${projectId}`,
      arch: 'x64',
      libc: 'glibc',
    })),
    query: sdk.queryFn,
    docker: { exec: refuse, cp: refuse },
    binaries: { ensure: async () => '/tmp/acc-e2e-claude' },
    repoState: async () => ({ currentBranch: 'main', upstream: null, defaultBranch: 'main', salesforceDefaultTarget: null }),
    ghToken: async () => ({ token: null, problem: 'GitHub is off in the browser tests' }),
    worktreeRepair: async () => {},
    beforeConversation: async () => {},
  },
});
const app = await buildApp({ ...ctx, logger: false });

// ---- Test-only seeding routes ---------------------------------------------------
/** Waits for the first bus event that matches, or fails after `ms`. */
function nextEvent(match, ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error('The expected event did not arrive'));
    }, ms);
    const stop = ctx.bus.subscribe((e) => {
      if (!match(e)) return;
      clearTimeout(timer);
      stop();
      resolve(e);
    });
  });
}

const resultFor = (id) => (e) => e.type === 'conversation.message' && e.data.conversationId === id && e.data.message.type === 'result';

app.post('/__e2e/alerts', async (req) => ({ alert: ctx.alerts.raise(req.body) }));

/** The commands that the SSH, GitHub, push, and Asana fakes received. */
app.get('/__e2e/calls', async () => ({ calls: fakeCalls }));
/** Switches a fake's answer, such as { "sshTest": "ok" }. */
app.post('/__e2e/fakes', async (req) => {
  Object.assign(fakeModes, req.body ?? {});
  return { modes: fakeModes };
});

let promptSeq = 0;

/**
 * Makes the fake agent ask a prompt through the real broker. Without a
 * conversationId the route starts a new conversation, in the task when the
 * body names one. It answers once the prompt is open.
 */
app.post('/__e2e/prompt', async (req) => {
  const b = req.body;
  const id = b.conversationId ?? ctx.sessions.create({ projectId: b.projectId, taskId: b.taskId ?? null }).id;
  const toolName = b.toolName ?? (b.kind === 'question' ? 'AskUserQuestion' : 'Bash');
  const n = ++promptSeq;
  const text = b.message ?? `Check with me before you use ${toolName}. (${n})`;
  sdk.script(text, async (c) => {
    if (b.helpersActive) {
      c.assistant([{ type: 'tool_use', id: `toolu_helper_${n}`, name: 'Task', input: { description: 'Read the lint config', subagent_type: 'Explore' } }]);
    }
    c.say(toolName === 'AskUserQuestion' ? 'I have a question first.' : `I need your go-ahead to use ${toolName}.`);
    const r = await c.ask(toolName, b.input ?? {}, b.suggestions ?? []);
    c.say(r.behavior === 'allow' ? 'Thanks. I will go ahead.' : `Understood. I will not do that: ${r.message}`);
    c.result();
  });
  const opened = nextEvent((e) => e.type === 'prompt.created' && e.data.conversationId === id);
  ctx.sessions.send(id, text);
  const e = await opened;
  return { promptId: e.data.promptId, conversationId: id };
});

const GRADE_FILTER = 'Add a filter by grade to the route list. Keep the existing sort.';

/** Runs a realistic exchange in a new conversation, for screenshots and chat tests. */
app.post('/__e2e/conversation', async (req) => {
  const { projectId, taskId } = req.body;
  const c = ctx.sessions.create({ projectId, taskId: taskId ?? null, title: 'Add grade filters to the route list' });
  sdk.script(GRADE_FILTER, async (a) => {
    a.assistant([
      { type: 'text', text: 'I will read the route list first, then add a grade filter that keeps the current sort order.' },
      { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'src/routes.ts' } },
    ]);
    a.toolResult('toolu_read', "export const routes = ['Arete', 'Crimp line'];");
    a.assistant([{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Find every caller of routes', subagent_type: 'Explore' } }]);
    a.say('Two files import routes: src/list.ts and src/app.ts.', 'toolu_task');
    a.toolResult('toolu_task', 'src/list.ts, src/app.ts', {
      status: 'completed',
      agentType: 'Explore',
      resolvedModel: 'claude-sonnet-5-6',
      usage: { input_tokens: 3220, output_tokens: 310, cache_read_input_tokens: 6000, cache_creation_input_tokens: 0 },
      totalTokens: 9530,
      totalToolUseCount: 4,
      totalDurationMs: 9100,
    });
    a.assistant([
      { type: 'text', text: 'Here is the filter I added:\n\n```ts\nexport const byGrade = (g: string) => routes.filter((r) => r.grade === g);\n```\n\nNext I will run the tests.' },
      { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'npm test -- routes' } },
    ]);
    a.toolResult('toolu_bash', '3 tests passed');
    a.result({
      durationMs: 48200,
      numTurns: 6,
      models: {
        'claude-opus-5-5': { inputTokens: 15200, outputTokens: 2900, cacheReadInputTokens: 90000, cacheCreationInputTokens: 4100, costUSD: 0.38 },
        'claude-sonnet-5-6': { inputTokens: 3220, outputTokens: 310, cacheReadInputTokens: 6000, cacheCreationInputTokens: 0, costUSD: 0.0323 },
      },
    });
  });
  const done = nextEvent(resultFor(c.id));
  ctx.sessions.send(c.id, GRADE_FILTER);
  await done;
  return { conversation: ctx.sessions.get(c.id) };
});

// ---- Start --------------------------------------------------------------------
await ctx.indexer.run('startup');
for (const p of ctx.store.list()) {
  const d = DESCRIPTIONS[p.relPath];
  if (!d) continue;
  await app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, headers: { host: `127.0.0.1:${port}` }, payload: { description: d[0], keywords: d[1] } });
}
await app.listen({ host: '127.0.0.1', port });
console.log(`ACC e2e server on http://127.0.0.1:${port} (fixture ${root})`);

const shutdown = async () => {
  await app.close();
  await ctx.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
