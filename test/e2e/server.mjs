// Starts the built ACC server against a small fixture workspace for the
// Playwright tests (milestone M7). Run `npm run build` first.
//
// Safety rules for this launcher:
//   1. The workspace, the data folder, and the git config live under
//      ACC_E2E_ROOT in the system temp folder. The launcher deletes and
//      rebuilds that folder at every start.
//   2. VITEST=1 makes createContext use a Docker runner that refuses every
//      command, so no container ever starts.
//   3. ANTHROPIC_VERTEX_PROJECT_ID is removed, so indexing never calls Claude.
//   4. auth.start(), runtime.start(), and indexer.start() are never called.
//
// The launcher adds test-only routes under /__e2e/ to seed alerts, prompts,
// and conversations. With ACC_E2E_FAKE_SESSIONS=1 it also serves a small
// in-memory copy of the session manager's API (milestone M3), so the prompt
// and chat panels can be tested before M3 merges.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = Number(process.env.ACC_E2E_PORT ?? 4398);
const root = process.env.ACC_E2E_ROOT ?? path.join(os.tmpdir(), `acc-e2e-${port}`);
const fakeSessions = process.env.ACC_E2E_FAKE_SESSIONS === '1';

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

// ---- The server ----------------------------------------------------------------
const { loadConfig } = await import(path.join(repo, 'dist/node/server/config.js'));
const { createContext } = await import(path.join(repo, 'dist/node/server/context.js'));
const { buildApp } = await import(path.join(repo, 'dist/node/server/app.js'));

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
const ctx = createContext(config, {
  log: () => {},
  // A fixed runtime git version, so a task preview never tries to start a container.
  runtimeGit: { gitVersion: async () => 'git version 2.56.1' },
});
const app = await buildApp({ ...ctx, logger: false });

// ---- Test-only seeding routes ---------------------------------------------------
const now = () => new Date().toISOString();
const prompts = new Map();
const conversations = new Map();
const messages = new Map();
const helpers = new Map();
let messageSeq = 0;

function insertConversation(projectId, taskId) {
  const t = now();
  const info = ctx.db
    .prepare('INSERT INTO conversations (project_id, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(projectId, taskId ?? null, t, t);
  return Number(info.lastInsertRowid);
}

function addConversation(projectId, taskId, title, state = 'idle') {
  const id = insertConversation(projectId, taskId);
  const c = {
    id,
    projectId,
    taskId: taskId ?? null,
    origin: 'acc',
    sdkSessionId: `fake-${id}`,
    runtimeContainer: 'acc-dev-fixture',
    cwd: '/workspaces/fixture',
    state,
    model: 'claude-opus-5-5',
    title,
    firstPrompt: null,
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, numTurns: 0, durationMs: 0 },
    modelUsage: {},
    activeHelpers: 0,
    lastError: null,
    live: false,
    canResume: true,
    createdAt: now(),
    updatedAt: now(),
    lastActivityAt: now(),
  };
  conversations.set(id, c);
  messages.set(id, []);
  helpers.set(id, []);
  return c;
}

function addMessage(conversationId, origin, type, content, extra = {}) {
  const list = messages.get(conversationId);
  const m = {
    id: ++messageSeq,
    conversationId,
    seq: list.length + 1,
    origin,
    type,
    subtype: extra.subtype ?? null,
    parentToolUseId: extra.parentToolUseId ?? null,
    content,
    createdAt: now(),
  };
  list.push(m);
  ctx.bus.publish('conversation.message', { conversationId, message: m });
  return m;
}

app.post('/__e2e/alerts', async (req) => ({ alert: ctx.alerts.raise(req.body) }));

app.post('/__e2e/prompt', async (req) => {
  const b = req.body;
  const conversationId = b.conversationId ?? insertConversation(b.projectId, b.taskId ?? null);
  const info = ctx.db
    .prepare(`INSERT INTO prompts (source, kind, project_id, conversation_id, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(b.source ?? 'acc', b.kind, b.projectId, conversationId, now());
  const promptId = Number(info.lastInsertRowid);
  prompts.set(promptId, {
    id: promptId,
    source: b.source ?? 'acc',
    kind: b.kind,
    projectId: b.projectId,
    conversationId,
    toolName: b.toolName ?? (b.kind === 'question' ? 'AskUserQuestion' : 'Bash'),
    toolUseId: `toolu_${promptId}`,
    agentId: null,
    input: b.input ?? {},
    suggestions: b.suggestions ?? [],
    decisionReason: null,
    helpersActive: b.helpersActive ?? false,
    status: 'open',
    answer: null,
    createdAt: now(),
    answeredAt: null,
  });
  ctx.bus.publish('prompt.created', {
    promptId,
    conversationId,
    projectId: b.projectId,
    kind: b.kind,
    helpersActive: b.helpersActive ?? false,
    source: b.source ?? 'acc',
    summary: b.summary,
    toolName: b.toolName,
  });
  return { promptId, conversationId };
});

/** Seeds a conversation with a realistic exchange, for screenshots and chat tests. */
app.post('/__e2e/conversation', async (req) => {
  const { projectId, taskId } = req.body;
  const c = addConversation(projectId, taskId, 'Add grade filters to the route list');
  const id = c.id;
  addMessage(id, 'sdk', 'system', { type: 'system', subtype: 'init', model: 'claude-opus-5-5', cwd: '/workspaces/climbing-log/.claude/worktrees/grade-filters' }, { subtype: 'init' });
  addMessage(id, 'dave', 'user', { type: 'user', message: { role: 'user', content: 'Add a filter by grade to the route list. Keep the existing sort.' }, parent_tool_use_id: null });
  addMessage(id, 'sdk', 'assistant', {
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'I will read the route list first, then add a grade filter that keeps the current sort order.' },
        { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'src/routes.ts' } },
      ],
    },
  });
  addMessage(id, 'sdk', 'user', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: "export const routes = ['Arete', 'Crimp line'];" }] } });
  addMessage(id, 'sdk', 'assistant', {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Find every caller of routes', subagent_type: 'Explore' } }] },
  });
  addMessage(
    id,
    'sdk',
    'assistant',
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Two files import routes: src/list.ts and src/app.ts.' }] } },
    { parentToolUseId: 'toolu_task' },
  );
  addMessage(id, 'sdk', 'user', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'src/list.ts, src/app.ts' }] } });
  addMessage(id, 'sdk', 'assistant', {
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'Here is the filter I added:\n\n```ts\nexport const byGrade = (g: string) => routes.filter((r) => r.grade === g);\n```\n\nNext I will run the tests.' },
        { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'npm test -- routes' } },
      ],
    },
  });
  addMessage(id, 'sdk', 'user', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: '3 tests passed' }] } });
  addMessage(id, 'sdk', 'result', { type: 'result', subtype: 'success', duration_ms: 48200, num_turns: 6, total_cost_usd: 0.4123 }, { subtype: 'success' });
  c.totals = { inputTokens: 18420, outputTokens: 3210, cacheReadTokens: 96000, cacheCreationTokens: 4100, costUsd: 0.4123, numTurns: 6, durationMs: 48200 };
  c.modelUsage = {
    'claude-opus-5-5': { inputTokens: 15200, outputTokens: 2900, cacheReadTokens: 90000, cacheCreationTokens: 4100, costUsd: 0.38 },
    'claude-sonnet-5-6': { inputTokens: 3220, outputTokens: 310, cacheReadTokens: 6000, cacheCreationTokens: 0, costUsd: 0.0323 },
  };
  c.activeHelpers = 1;
  c.state = 'running';
  helpers.get(id).push({
    id: 1,
    conversationId: id,
    toolUseId: 'toolu_task',
    agentType: 'Explore',
    model: 'claude-sonnet-5-6',
    description: 'Find every caller of routes',
    status: 'completed',
    inputTokens: 3220,
    outputTokens: 310,
    cacheReadTokens: 6000,
    cacheCreationTokens: 0,
    totalTokens: 9530,
    toolUses: 4,
    durationMs: 9100,
    costUsd: 0.0323,
  });
  return { conversation: c };
});

// ---- A fake of the session manager's API (milestone M3) ---------------------------
if (fakeSessions) {
  const notFound = (reply, what) => reply.code(404).send({ error: `${what} not found` });

  app.get('/api/prompts', async (req) => {
    const status = req.query.status ?? 'open';
    let list = [...prompts.values()];
    if (status !== 'all') list = list.filter((p) => p.status === status);
    if (req.query.projectId) list = list.filter((p) => p.projectId === Number(req.query.projectId));
    if (req.query.conversationId) list = list.filter((p) => p.conversationId === Number(req.query.conversationId));
    return { prompts: list };
  });
  app.get('/api/prompts/:id', async (req, reply) => {
    const p = prompts.get(Number(req.params.id));
    return p ? { prompt: p } : notFound(reply, 'Prompt');
  });
  app.post('/api/prompts/:id/answer', async (req, reply) => {
    const p = prompts.get(Number(req.params.id));
    if (!p) return notFound(reply, 'Prompt');
    if (p.status !== 'open') return reply.code(409).send({ error: 'The prompt is already answered' });
    const a = req.body;
    if (a.decision === 'deny' && !a.message) return reply.code(400).send({ error: 'A denial needs a reason' });
    p.status = a.decision === 'deny' ? 'denied' : a.decision === 'answer' ? 'answered' : 'allowed';
    p.answer = a;
    p.answeredAt = now();
    ctx.bus.publish('prompt.answered', { promptId: p.id, outcome: p.status });
    return { prompt: p };
  });

  app.get('/api/conversations', async (req) => {
    let list = [...conversations.values()];
    if (req.query.taskId) list = list.filter((c) => c.taskId === Number(req.query.taskId));
    if (req.query.projectId) list = list.filter((c) => c.projectId === Number(req.query.projectId));
    return { conversations: list };
  });
  app.get('/api/conversations/:id', async (req, reply) => {
    const c = conversations.get(Number(req.params.id));
    return c ? { conversation: c, helpers: helpers.get(c.id) } : notFound(reply, 'Conversation');
  });
  app.get('/api/conversations/:id/messages', async (req, reply) => {
    const id = Number(req.params.id);
    if (!conversations.has(id)) return notFound(reply, 'Conversation');
    const after = Number(req.query.after ?? 0);
    return { messages: messages.get(id).filter((m) => m.seq > after) };
  });
  const reply = (id, text) =>
    setTimeout(() => {
      addMessage(id, 'sdk', 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text }] } });
      addMessage(id, 'sdk', 'result', { type: 'result', subtype: 'success', duration_ms: 1200, num_turns: 1, total_cost_usd: 0.01 }, { subtype: 'success' });
    }, 200);
  app.post('/api/conversations/:id/messages', async (req, r) => {
    const id = Number(req.params.id);
    if (!conversations.has(id)) return notFound(r, 'Conversation');
    const m = addMessage(id, 'dave', 'user', { type: 'user', message: { role: 'user', content: req.body.text }, parent_tool_use_id: null });
    reply(id, `Fake agent received: ${req.body.text}`);
    return r.code(202).send({ message: m });
  });
  app.post('/api/projects/:id/conversations', async (req, r) => {
    const b = req.body ?? {};
    const c = addConversation(Number(req.params.id), b.taskId ?? null, b.title ?? (b.message ? b.message.slice(0, 60) : null));
    ctx.bus.publish('conversation.created', { conversation: c });
    let m = null;
    if (b.message) {
      m = addMessage(c.id, 'dave', 'user', { type: 'user', message: { role: 'user', content: b.message }, parent_tool_use_id: null });
      reply(c.id, `Fake agent received: ${b.message}`);
    }
    return r.code(201).send({ conversation: c, message: m });
  });
  app.post('/api/conversations/:id/stop', async (req) => ({ conversation: conversations.get(Number(req.params.id)) }));
  app.post('/api/conversations/:id/resume', async (req, r) => r.code(202).send({ message: null }));
}

// ---- Start --------------------------------------------------------------------
await ctx.indexer.run('startup');
for (const p of ctx.store.list()) {
  const d = DESCRIPTIONS[p.relPath];
  if (!d) continue;
  await app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, headers: { host: `127.0.0.1:${port}` }, payload: { description: d[0], keywords: d[1] } });
}
await app.listen({ host: '127.0.0.1', port });
console.log(`ACC e2e server on http://127.0.0.1:${port} (fixture ${root}, fake sessions ${fakeSessions ? 'on' : 'off'})`);

const shutdown = async () => {
  await app.close();
  ctx.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
