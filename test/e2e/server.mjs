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
//      ACC never scans the workspace (milestone M19), so the launcher adds
//      the fixture projects itself. The folder garden-planner stays unadded,
//      so the Add project page has a folder to add.
//   7. The catalog scans a fixture Claude config folder under ACC_E2E_ROOT,
//      never Dave's own folder.
//   8. Milestone M15 points every other Claude folder into ACC_E2E_ROOT too.
//      The hook install writes a fixture claude-code-config folder. The host
//      check reads a fixture host settings.json. The history lister reads
//      fixture host records and a fixture volume, never the real
//      CLAUDE_CONFIG_DIR. The runtime storage runs its scripts on this
//      machine in a temp Claude folder, so no container starts. The review
//      module gets a fake classifier, a fake judge, and fixture global files,
//      so no test calls Vertex or reads Dave's CLAUDE.md.
//   9. Milestone M16 injects a fake advisor, a fake grader, and a fake trial
//      executor, so no trial calls Vertex or starts a container. Test-only
//      routes seed usage records and steer the fakes.
//  10. Milestone M17 gives the effective setup read a fake runtime. Its
//      handle exists only after a test seeds it, and its exec runs the read
//      scripts with this machine's `sh` against a fixture home under
//      ACC_E2E_ROOT. Every other command is refused, and no container starts.
//  10. Milestone M18 gives the GitHub login volume service a fake Docker CLI
//      with in-memory volumes and a fake token reader. No test runs docker,
//      reads a real gh volume or token, or reaches GitHub. The accounts use
//      invented logins.
//  11. Milestone M19 gives the project volumes a fake Docker CLI
//      (test/helpers/fake-volume-docker.mjs). Each volume is a folder under
//      ACC_E2E_ROOT, and the clone runs a real `git clone` from a local bare
//      repo, so no test reaches the network or starts a container. The
//      Bitbucket client gets a recording fake that answers from fixed data.
//  12. Milestone M21 gives the browser terminal a fake TTY backend, a fake
//      runtime list, and a fake Docker CLI for its throwaway containers. The
//      fake TTY prints scripted sign-in text and echoes what Dave types. It
//      never runs a command, and it records only the container, the user,
//      and the command, never the input.
//  13. Milestone M24 gives the Bitbucket login volumes a fake Docker CLI with
//      in-memory volumes. No test runs docker or reads a real credential
//      file. The fake never echoes the fill's token back.
//  14. Phase 8 makes setup complete and adds two GitHub accounts through the
//      real route. ACC_E2E_FRESH=1 starts a fresh instance instead, with no
//      account and no project. It runs the real setup service with a fake
//      gcloud, model probe, image build, and Docker check, which
//      /__e2e/setup steers. ACC_E2E_PRIVATE_DEFAULTS holds a private
//      defaults file as JSON. phase8.spec.ts starts such an instance.
//  15. Phase 9 gives the prompt broker a fake explainer, so no prompt calls
//      Vertex. Outside transcripts are never read, because the launcher
//      sets no transcript folders.
//  16. The folder nas/ in the fixture root stands in for a NAS. An SSH command
//      that names it runs locally, and so does git's own ssh. nas.spec.ts
//      uses it. Every other SSH command gets the fixed answers below.
//
// Conversations, messages, prompts, and answers go through the real session
// manager and prompt broker (milestone M3). The launcher adds test-only routes
// under /__e2e/ that seed alerts, prompts, and conversations by sending
// scripted messages to the fake agent.
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
// Milestone M15 fixture folders. Each one stands in for a folder of Dave's.
const volume = path.join(root, 'claude-volume'); // the claude-code-config volume
const runtimeClaude = path.join(root, 'runtime-claude'); // a runtime's ~/.claude
const hostClaude = path.join(root, 'host-claude'); // the host's ~/.claude, read-only in real life
for (const d of [workspace, dataDir, records, path.join(volume, 'projects'), path.join(runtimeClaude, 'projects'), hostClaude]) mkdirSync(d, { recursive: true });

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

write('acme-link-shortener/.claude/settings.json', '{}\n');
write('acme-link-shortener/README.md', '# Link shortener\n');
git('acme-link-shortener', 'init', '-q');
git('acme-link-shortener', 'add', '-A');
git('acme-link-shortener', 'commit', '-q', '-m', 'Initial commit');
git('acme-link-shortener', 'remote', 'add', 'origin', 'https://github.com/example/acme-link-shortener.git');

write('demo-app/CLAUDE.md', '# Demo app\n');
write('demo-app/.devcontainer/devcontainer.json', '{ "image": "mcr.microsoft.com/devcontainers/base:bookworm" }\n');
write('sample-notes/CLAUDE.md', '# Topic conversations\n');
write('sample-notes/trip-assistant/CLAUDE.md', '# Trip assistant\n');
write('sample-notes/chore-planner/.claude/settings.json', '{}\n');

// Milestone M19: a folder that the launcher does not add, for the Add project page.
write('garden-planner/CLAUDE.md', '# Garden planner\n');
write('garden-planner/.devcontainer/devcontainer.json', '{ "image": "mcr.microsoft.com/devcontainers/base:bookworm" }\n');
git('garden-planner', 'init', '-q');
git('garden-planner', 'add', '-A');
git('garden-planner', 'commit', '-q', '-m', 'Start the garden planner');
git('garden-planner', 'remote', 'add', 'origin', 'https://github.com/octo-home/garden-planner.git');

// Milestone M19: a local bare repo that stands in for a GitHub origin. The
// fake Docker clones from it, so the clone never reaches the network.
const seedDir = path.join(root, 'origins', 'seed-notes-src');
const seedBare = path.join(root, 'origins', 'seed-notes.git');
mkdirSync(seedDir, { recursive: true });
writeFileSync(path.join(seedDir, 'CLAUDE.md'), '# Seed notes\n\nA notebook of seed varieties and sowing dates.\n');
writeFileSync(path.join(seedDir, 'README.md'), '# Seed notes\n');
execFileSync('git', ['init', '-q'], { cwd: seedDir });
execFileSync('git', ['add', '-A'], { cwd: seedDir });
execFileSync('git', ['commit', '-q', '-m', 'Start the seed notes'], { cwd: seedDir });
execFileSync('git', ['clone', '-q', '--bare', seedDir, seedBare]);

const ADDED_PROJECTS = ['climbing-log', 'acme-link-shortener', 'demo-app', 'sample-notes', 'sample-notes/trip-assistant', 'sample-notes/chore-planner'];

const DESCRIPTIONS = {
  'climbing-log': ['A small web app that tracks climbing routes, grades, and gym sessions.', ['climbing', 'bouldering', 'routes', 'grades']],
  'acme-link-shortener': ['A URL shortener for Example University departments with click statistics.', ['links', 'urls', 'redirects', 'analytics']],
  'demo-app': ['The HR self-service portal where staff update records and request leave.', ['hr', 'staff', 'leave', 'salesforce']],
  'sample-notes': ['Topic conversations that have no code of their own.', ['topics', 'notes']],
  'sample-notes/trip-assistant': ['Plans trips, books trains, and prints itineraries.', ['travel', 'itinerary', 'trains', 'chicago']],
  'sample-notes/chore-planner': ['Weekly meal plans and shopping lists for the family.', ['food', 'recipes', 'groceries']],
};

// ---- Fixture Claude records and settings (milestone M15) -------------------------
const HOST_WORKSPACE = '/home/dave/workspace';
const encodeFolder = (p) => p.replace(/[^A-Za-z0-9]/g, '-');

/** Builds the lines of a synthetic Claude Code record. Nothing here comes from a real conversation. */
function recordLines({ sessionId, cwd, turns, entrypoint = 'claude-vscode', title = null, startedAt = new Date(Date.now() - 86_400_000) }) {
  const base = { sessionId, cwd, version: '2.1.357', gitBranch: '', entrypoint, userType: 'external', isSidechain: false };
  let t = startedAt.getTime();
  const ts = () => new Date((t += 1000)).toISOString();
  let parent = null;
  let n = 0;
  const uuid = () => `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const lines = [{ type: 'queue-operation', operation: 'enqueue', sessionId, timestamp: ts() }];
  for (const turn of turns) {
    const u = uuid();
    lines.push({ ...base, type: 'user', message: { role: 'user', content: turn.user }, uuid: u, parentUuid: parent, timestamp: ts() });
    const a = uuid();
    lines.push({
      ...base,
      type: 'assistant',
      message: { id: `msg_${a}`, role: 'assistant', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: turn.assistant }], usage: { input_tokens: 10, output_tokens: 3 } },
      uuid: a,
      parentUuid: u,
      timestamp: ts(),
    });
    parent = a;
  }
  if (title) lines.push({ type: 'ai-title', aiTitle: title, sessionId });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function writeRecordFile(dir, folder, rec, mtime) {
  mkdirSync(path.join(dir, folder), { recursive: true });
  const file = path.join(dir, folder, `${rec.sessionId}.jsonl`);
  writeFileSync(file, recordLines(rec));
  utimesSync(file, mtime, mtime);
  return file;
}

// Host records for climbing-log. One is old, one changed just now (so it counts as live), and one is for the screenshots.
const climbingHost = `${HOST_WORKSPACE}/climbing-log`;
const HOST_RECORDS = [
  { sessionId: '7a1c0e52-0000-4000-8000-00000000a001', title: 'Sort routes by setter', turns: [{ user: 'Sort the route list by setter name.', assistant: 'I sorted the list by setter and kept grade as the tie-breaker.' }], age: 3 * 86_400_000 },
  { sessionId: '7a1c0e52-0000-4000-8000-00000000a002', title: 'Draft the gym newsletter', turns: [{ user: 'Draft a short newsletter about the new slab wall.', assistant: 'Here is a three-paragraph draft about the slab wall.' }], age: 0 },
  { sessionId: '7a1c0e52-0000-4000-8000-00000000a003', title: 'Fix the grade parser', turns: [{ user: 'The grade parser rejects V10. Fix it.', assistant: 'The regex allowed one digit only. I widened it.' }], age: 5 * 3_600_000, entrypoint: 'cli' },
];
for (const r of HOST_RECORDS) {
  writeRecordFile(records, encodeFolder(climbingHost), { ...r, cwd: climbingHost, entrypoint: r.entrypoint ?? 'claude-vscode', startedAt: new Date(Date.now() - r.age - 600_000) }, new Date(Date.now() - r.age));
}

// The claude-code-config volume already holds one hook of Dave's, so the install diff shows the merge.
writeFileSync(path.join(volume, 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }, null, 2) + '\n');
// The host's settings.json, as ACC would read it through a read-only mount.
writeFileSync(path.join(hostClaude, 'settings.json'), JSON.stringify({ model: 'opus' }, null, 2) + '\n');
// Fixture global files for the judge and the manual change check.
writeFileSync(path.join(hostClaude, 'CLAUDE.md'), '# Communication style\n\n1. Write one idea per sentence.\n');
writeFileSync(path.join(hostClaude, 'style-examples.md'), '# Examples\n');

// ---- A fixture Claude config folder for the catalog (milestone M13) ------------
const claudeDir = path.join(root, 'claude');
const writeClaude = (rel, content) => {
  const p = path.join(claudeDir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
};
writeClaude('plugins/known_marketplaces.json', {
  'github-workflows': { source: { source: 'github', repo: 'octo-personal/github-workflows' } },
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
const fakeModes = { sshTest: 'fail', hostKey: 'first' };
const HOST_KEYS = {
  first: 'AAAAC3NzaC1lZDI1NTE5AAAAIEZBS0VFMkVFMkVFMkVFMkVFMkVFMkVFMkVFMkVFMkVF',
  changed: 'AAAAC3NzaC1lZDI1NTE5AAAAIE5FV0ZBS0VLRVlORVdGQUtFS0VZTkVXRkFLRUtFWQ==',
};
const nasRoot = path.join(root, 'nas');
const nasBin = path.join(root, 'nas-bin');
mkdirSync(nasBin, { recursive: true });
// Git calls `ssh [options] user@host "<command>"`. The stand-in runs the last word.
writeFileSync(path.join(nasBin, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
chmodSync(path.join(nasBin, 'ssh'), 0o755);
const sshExecutor = {
  run: async (target, command) => {
    fakeCalls.push({ kind: 'ssh', host: target.host, user: target.user, command });
    if (command.includes(`${nasRoot}/`)) {
      return new Promise((resolve) => {
        execFile('sh', ['-c', command], (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
      });
    }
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
/**
 * Fakes `ssh-keyscan` for the NAS host key (milestone M23). `/__e2e/fakes`
 * with { "hostKey": "changed" } gives the NAS another key.
 */
const hostKeyScanner = {
  scan: async () => ({ code: 0, stdout: `placeholder ssh-ed25519 ${HOST_KEYS[fakeModes.hostKey]}\n`, stderr: '' }),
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
    name: 'Jane Example',
    email: 'dave@example.invalid',
    workspaces: [
      { gid: '1001', name: 'Example University' },
      { gid: '1002', name: 'Example TSS sandbox' },
    ],
  },
  'asana-test-personal-token': { gid: '9002', name: 'Jane Example', email: 'dave@example.invalid', workspaces: [{ gid: '2001', name: 'Home' }] },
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

// ---- A fake Docker CLI for the GitHub login volumes (milestone M18) --------------
// It keeps the volumes in memory and acts like gh: a fill adds the token's
// login beside any login already there. The logins and tokens are invented.
// It never runs docker, never reads a real token, and never reaches GitHub.
const GH_LOGINS = { personal: 'octo-home', work: 'octo-office' };
const GH_TOKENS = { 'gho_E2EfakeHOMEtoken0000': GH_LOGINS.personal, 'gho_E2EfakeOFFICEtoken00': GH_LOGINS.work };
const ghVolumeState = {};
const ghImage = { ready: true };
function ghHostsYml(logins) {
  const lines = ['github.com:', '    users:'];
  for (const l of logins) lines.push(`        ${l}:`, '            oauth_token: "[present]"');
  lines.push('    oauth_token: "[present]"', '    git_protocol: https', `    user: ${logins[logins.length - 1]}`);
  return lines.join('\n') + '\n';
}
const ghDocker = {
  run: async (_cmd, args, opts = {}) => {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1];
      return ghVolumeState[name] ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'image' && args[1] === 'inspect') return ghImage.ready ? ok('sha256:e2e\n') : { code: 1, stdout: '', stderr: 'No such image' };
    if (args[0] === 'rm') return ok();
    if (args[0] === 'run') {
      const mounts = args.flatMap((a, i) => (args[i - 1] === '--mount' ? [/source=([^,]+)/.exec(a)?.[1] ?? ''] : []));
      const kind = args.find((a) => a.startsWith('acc.kind='));
      const volume = mounts[0];
      fakeCalls.push({ kind: 'gh-volume', containerKind: kind, mounts, stdin: opts.input === undefined ? null : String(opts.input).trim() });
      if (kind === 'acc.kind=gh-volume-check') {
        const logins = ghVolumeState[volume] ?? [];
        // The account check runs `gh auth status` in the same kind of container (Phase 8 spec section 5.3).
        if (args.includes('GH_PROMPT_DISABLED=1')) return ok(logins.map((l) => `github.com\n  Logged in to github.com account ${l}\n`).join(''));
        return ok(logins.length ? ghHostsYml(logins) : '@@ACC-NO-HOSTS@@\n');
      }
      if (kind === 'acc.kind=gh-volume-fill') {
        const login = GH_TOKENS[String(opts.input ?? '').trim()];
        if (!login) return { code: 1, stdout: '', stderr: 'error validating token: HTTP 401: Bad credentials' };
        const logins = ghVolumeState[volume] ?? [];
        if (!logins.includes(login)) logins.push(login);
        ghVolumeState[volume] = logins;
        return ok('@@ACC-FILLED@@\n');
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected docker call in the browser tests' };
  },
};
const ghTokenReader = async (login) => {
  fakeCalls.push({ kind: 'gh-token', login });
  const token = Object.entries(GH_TOKENS).find(([, l]) => l === login)?.[0];
  if (!token) throw new Error(`ACC could not read the token of ${login}.`);
  return token;
};

// ---- A fake Docker CLI for the Bitbucket login volumes (milestone M24) -----------
// It keeps each volume in memory as its credentials-file line, or
// no entry at all for "no such volume". The check never echoes the line
// back, exactly like the real container's own script: it only derives a
// user name and a host from it.
const bitbucketVolumeState = {};
const bbDocker = {
  run: async (_cmd, args, opts = {}) => {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1];
      return name in bitbucketVolumeState ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'image' && args[1] === 'inspect') return ghImage.ready ? ok('sha256:e2e\n') : { code: 1, stdout: '', stderr: 'No such image' };
    if (args[0] === 'rm') return ok();
    if (args[0] === 'run') {
      const mounts = args.flatMap((a, i) => (args[i - 1] === '--mount' ? [/source=([^,]+)/.exec(a)?.[1] ?? ''] : []));
      const kind = args.find((a) => a.startsWith('acc.kind='));
      const volume = mounts[0];
      fakeCalls.push({ kind: 'bitbucket-volume', containerKind: kind, mounts, stdin: opts.input === undefined ? null : String(opts.input).trim() });
      if (kind === 'acc.kind=bitbucket-volume-check') {
        const line = bitbucketVolumeState[volume];
        if (!line) return ok('@@ACC-NO-CREDS@@\n');
        if (line === 'bad-shape') return ok('@@ACC-BADSHAPE@@\n');
        const rest = line.replace(/^https:\/\//, '');
        const user = rest.split(':')[0];
        const host = rest.split('@').slice(-1)[0];
        return ok(`user=${user}\nhost=${host}\n`);
      }
      if (kind === 'acc.kind=bitbucket-volume-fill') {
        const line = String(opts.input ?? '').trim();
        if (!/^https:\/\/[^:]+:[^@]+@bitbucket\.org$/.test(line)) return { code: 4, stdout: '', stderr: 'ACC sent a credential line in the wrong shape.' };
        bitbucketVolumeState[volume] = line;
        return ok('@@ACC-FILLED@@\n');
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected docker call in the browser tests' };
  },
};

/** One Docker CLI for every login volume. The volume's name or the container's kind tells which fake answers. */
const loginDocker = {
  run: async (cmd, args, opts) => {
    const name = args[args.length - 1];
    if (args[0] === 'volume' && args[1] === 'rm') {
      const known = name in bitbucketVolumeState || Boolean(ghVolumeState[name]);
      fakeCalls.push({ kind: 'volume-rm', name });
      delete bitbucketVolumeState[name];
      delete ghVolumeState[name];
      return known ? { code: 0, stdout: `${name}\n`, stderr: '' } : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    const bitbucket = args.some((a) => a.startsWith('acc.kind=bitbucket')) || (args[0] === 'volume' && name in bitbucketVolumeState);
    return (bitbucket ? bbDocker : ghDocker).run(cmd, args, opts);
  },
};

// ---- The browser terminal fakes (milestone M21) --------------------------------
// The fake TTY stands in for the Docker Engine API. It prints a scripted
// sign-in prompt, echoes each typed key, and ends when a line is entered:
// "ok" exits with code 0, and anything else exits with code 1.
const { Duplex } = await import('node:stream');
const terminalRuntimes = [
  { name: 'acc-dev-chore-planner', containerId: 'e2e0'.repeat(16), user: 'vscode', cwd: '/workspaces/chore-planner', volumes: { gcloud: 'gcloud-config', gh: 'gh-config-personal' } },
];
const TERMINAL_BANNERS = {
  gcloud:
    'Go to the following link in your browser, and complete the sign-in prompts:\r\n\r\n    https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=e2e-fake.apps.example\r\n\r\nOnce finished, enter the verification code provided in your browser: ',
  gh: '! First copy your one-time code: E2E0-F4KE\r\nOpen this URL to continue in your web browser: https://github.com/login/device\r\nType ok when you are done: ',
};
const fakeTty = {
  open: async (spec) => {
    const cmd = spec.argv.includes('gcloud') ? 'gcloud' : spec.argv.includes('gh') ? 'gh' : 'other';
    fakeCalls.push({ kind: 'terminal', container: spec.container, user: spec.user, argv: spec.argv.filter((a) => !a.startsWith('/tmp/acc/term/')) });
    let line = '';
    let code = null;
    let running = true;
    const stream = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        for (const ch of chunk.toString('utf8')) {
          if (!running) break;
          if (ch === '\r' || ch === '\n') {
            stream.push(Buffer.from('\r\n'));
            code = line.trim() === 'ok' ? 0 : 1;
            stream.push(Buffer.from(code === 0 ? 'You are now logged in.\r\n' : 'The sign-in failed.\r\n'));
            running = false;
            setTimeout(() => stream.push(null), 50);
          } else if (ch === '\u007f') {
            line = line.slice(0, -1);
            stream.push(Buffer.from('\b \b'));
          } else {
            line += ch;
            stream.push(Buffer.from(ch));
          }
        }
        cb();
      },
    });
    setTimeout(() => stream.push(Buffer.from(TERMINAL_BANNERS[cmd] ?? '$ ')), 30);
    return {
      stream,
      resize: async () => {},
      exitCode: async () => (running ? null : code),
      running: async () => running,
    };
  },
};
/** The fake Docker CLI for throwaway sign-in containers. Volume and image checks go to the volume fake. */
const terminalDocker = {
  run: async (cmd, args, opts) => {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'run' && args.includes('acc.kind=terminal-signin')) {
      fakeCalls.push({ kind: 'terminal-container', name: args[args.indexOf('--name') + 1], mounts: args.flatMap((a, i) => (args[i - 1] === '--mount' ? [a] : [])) });
      return ok(`${'c0ffee'.repeat(10)}0001\n`);
    }
    if (args[0] === 'exec' || args[0] === 'ps') return ok();
    if (args[0] === 'rm') {
      fakeCalls.push({ kind: 'terminal-rm', name: args[args.length - 1] });
      return ok();
    }
    return loginDocker.run(cmd, args, opts);
  },
};

// ---- The server ----------------------------------------------------------------
const { loadConfig } = await import(path.join(repo, 'dist/node/server/config.js'));
const { parsePrivateDefaults } = await import(path.join(repo, 'dist/node/server/settings.js'));
const { createContext } = await import(path.join(repo, 'dist/node/server/context.js'));
const { SshNasGitExecutor } = await import(path.join(repo, 'dist/node/server/creation/executors.js'));
const { buildApp } = await import(path.join(repo, 'dist/node/server/app.js'));
const { StaticRuntimeProvider } = await import(path.join(repo, 'dist/node/server/sessions/runtime-port.js'));
const { RuntimeClaudeStorage } = await import(path.join(repo, 'dist/node/server/history/runtime-storage.js'));
const { createFakeSdk } = await import('./fake-sdk.mjs');
const { createFakeVolumeDocker } = await import('../helpers/fake-volume-docker.mjs');
const { inspectProjectFolder } = await import(path.join(repo, 'dist/node/server/project-folder.js'));
const { RecordFolderIndex } = await import(path.join(repo, 'dist/node/server/claude-records.js'));

// ---- Fake project volumes and a fake Bitbucket (milestone M19) -------------------
const volumeDocker = createFakeVolumeDocker({
  root: path.join(root, 'volumes'),
  sources: {
    'https://github.com/octo-home/seed-notes.git': seedBare,
    'https://github.com/octo-home/seed-notes': seedBare,
  },
});
/** Answers like Bitbucket Cloud's REST API from fixed data. It records every call and never sends the token anywhere. */
async function bitbucketFetch(url, init = {}) {
  const method = init.method ?? 'GET';
  const auth = String(init.headers?.Authorization ?? '');
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const u = new URL(url);
  fakeCalls.push({ kind: 'bitbucket', method, path: u.pathname, body: init.body ? JSON.parse(String(init.body)) : null });
  const expected = `Basic ${Buffer.from('builder@example.invalid:bb-e2e-good-token').toString('base64')}`;
  if (auth !== expected) return reply(401, { type: 'error', error: { message: 'Unauthorized' } });
  if (method === 'GET' && u.pathname === '/2.0/user') return reply(200, { display_name: 'Test Builder', nickname: 'test-builder' });
  if (method === 'GET' && /^\/2\.0\/workspaces\/[^/]+$/.test(u.pathname)) return reply(200, { slug: u.pathname.split('/').pop() });
  if (method === 'GET' && u.pathname === '/2.0/repositories/example-team') {
    return reply(200, { values: ['widgets', 'climbing-log', 'trip-planner'].map((n) => ({ full_name: `example-team/${n}`, is_private: n !== 'trip-planner' })) });
  }
  const repoPath = /^\/2\.0\/repositories\/([^/]+)\/([^/]+)$/.exec(u.pathname);
  if (method === 'POST' && repoPath) return reply(200, { full_name: `${repoPath[1]}/${repoPath[2]}` });
  return reply(404, { type: 'error', error: { message: 'Not found' } });
}

/** Answers like GitHub's repo list and like a git host's first clone request. Only a repo whose name starts with "secret" is out of reach. */
async function repoFetch(url) {
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const u = new URL(url);
  fakeCalls.push({ kind: 'repo', method: 'GET', path: u.pathname, body: null });
  if (u.hostname === 'api.github.com') return reply(200, ['seed-notes', 'garden-planner', 'secret-plans'].map((n) => ({ full_name: `octo-home/${n}`, private: n !== 'garden-planner' })));
  return reply(/\/secret[^/]*\/info\/refs$/.test(u.pathname) ? 404 : 200, {});
}

/** Answers like ntfy's plain HTTP API (milestone M25). It records every call and never sends the topic or the token anywhere. */
async function pushFetch(url, init = {}) {
  fakeCalls.push({ kind: 'ntfy-push', method: init.method ?? 'GET', headers: { ...(init.headers ?? {}) }, body: init.body ?? null });
  return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
}

const config = loadConfig({
  ...process.env,
  ACC_INSTANCE: 'dev',
  ACC_PORT: String(port),
  ACC_LISTEN_HOST: '127.0.0.1',
  ACC_DATA_DIR: dataDir,
  ACC_WORKSPACE_DIR: workspace,
  ACC_REPO_DIR: path.join(workspace, '_agent-command-center'),
  ACC_HOST_CLAUDE_PROJECTS: records,
  // The volume's projects folder. Without this line the lister would read the real CLAUDE_CONFIG_DIR.
  ACC_CLAUDE_CONFIG_PROJECTS: path.join(volume, 'projects'),
  HOST_USERPROFILE: 'C:\\Users\\example',
  ACC_WEB_DIST_DIR: path.join(repo, 'dist/web'),
  HOST_WORKSPACE_DIR: HOST_WORKSPACE,
});

const sdk = createFakeSdk();
const refuse = async () => {
  throw new Error('Docker is off in the browser tests');
};
/** A RuntimeShell that runs the storage scripts on this machine in the fixture runtime folder. No container starts. */
function localShell(claudeConfigDir) {
  return (argv, opts = {}) =>
    new Promise((resolve) => {
      const child = execFile(
        argv[0],
        argv.slice(1),
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.dirname(claudeConfigDir), CLAUDE_CONFIG_DIR: claudeConfigDir }, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
      );
      child.stdin?.end(opts.input ?? undefined);
    });
}

// ---- A fake running runtime for the effective setup read (milestone M17) ------------
const setupHome = path.join(root, 'setup-home'); // a runtime's $HOME, never Dave's
const writeSetup = (rel, content) => {
  const p = path.join(setupHome, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
};
const gwInstall = path.join(setupHome, '.claude/plugins/cache/github-workflows/github-workflow/1.4.0');
const impInstall = path.join(setupHome, '.claude/plugins/cache/impeccable/impeccable/4.13.20');
writeSetup('.claude/settings.json', {
  enabledPlugins: { 'github-workflow@github-workflows': true, 'impeccable@impeccable': true },
  env: { EXAMPLE_FLAG: 'fixture-value-never-shown' },
  hooks: { Stop: [] },
  permissions: { allow: ['Bash(npm test:*)'], deny: ['Bash(git push:*)'] },
});
writeSetup('.claude/plugins/installed_plugins.json', {
  version: 2,
  plugins: {
    'github-workflow@github-workflows': [{ scope: 'user', installPath: gwInstall, version: '1.4.0' }],
    'impeccable@impeccable': [{ scope: 'user', installPath: impInstall, version: '4.13.20' }],
  },
});
writeSetup('.claude/plugins/cache/github-workflows/github-workflow/1.4.0/skills/next-issue/SKILL.md', '---\nname: next-issue\n---\n');
writeSetup('.claude/plugins/cache/github-workflows/github-workflow/1.4.0/skills/open-pull-request/SKILL.md', '---\nname: open-pull-request\n---\n');
writeSetup('.claude/plugins/cache/github-workflows/github-workflow/1.4.0/agents/code-writer.md', '---\nname: code-writer\n---\n');
writeSetup('.claude/plugins/cache/impeccable/impeccable/4.13.20/skills/impeccable/SKILL.md', '---\nname: impeccable\n---\n');
writeSetup('.claude.json', { mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp', headers: { CONTEXT7_API_KEY: 'fixture-not-a-secret' } } } });

/** Projects whose fake runtime runs, by project ID. A test seeds them with /__e2e/runtime-running. */
const runningRuntimes = new Map();
const setupExec = (handle, argv) =>
  new Promise((resolve) => {
    if (argv[0] !== 'sh' || argv[1] !== '-c') {
      resolve({ code: 1, stdout: '', stderr: 'The fake runtime runs only the read scripts.' });
      return;
    }
    const child = execFile('sh', argv.slice(1), { cwd: handle.projectFolder, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: setupHome }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
    child.stdin?.end();
  });

/** The fake judge returns what a test sets with /__e2e/judge-next. */
let judgeNext = () => [];
const fakeJudge = {
  judge: async (input) => ({ findings: judgeNext(input), model: 'claude-opus-5-5', inputTokens: 12_000, outputTokens: 900, cacheReadTokens: 0, cacheCreationTokens: 0 }),
};
/** The fake classifier calls a message a correction when it starts with "No". */
const fakeClassifier = {
  classify: async (input) => {
    const isCorrection = /^no\b/i.test(input.daveText.trim());
    return { isCorrection, reason: isCorrection ? 'Dave says no.' : 'A new request.', model: 'claude-haiku-4-5', inputTokens: 40, outputTokens: 8 };
  },
};

// ---- The fake prompt explainer (Phase 9, spec section 6.7, items 23 and 24) ------
// No test calls Vertex. The answer arrives after a short delay, so a test can
// see the pending state. A command with "rm -rf" gets a risk and a mismatch,
// and a command with "explain-fails" fails the way a missing provider does.
const fakeExplainer = {
  explain: async (input) => {
    await new Promise((r) => setTimeout(r, 400));
    const command = typeof input.input.command === 'string' ? input.input.command : '';
    if (command.includes('explain-fails')) throw new Error('No Vertex project is set, so ACC cannot call Claude.');
    const deletes = command.includes('rm -rf');
    return {
      explanation: {
        does: deletes ? 'Lists the build folder, then deletes build/cache and everything in it.' : `Runs ${command || input.toolName}.`,
        changes: deletes ? 'Deletes the build/cache folder.' : 'It only reads and changes nothing.',
        risks: deletes ? 'The deletion cannot be undone.' : '',
        mismatch: deletes && input.description ? 'The description says it lists files, but the command also deletes build/cache.' : '',
      },
      model: 'claude-haiku-4-5',
      inputTokens: 100,
      outputTokens: 50,
    };
  },
};

// ---- Fakes for the advisor, the grader, and the trial executor (milestone M16) ------
// No test calls Vertex or starts a trial container. The scratch checkouts are
// real git folders under ACC_E2E_ROOT, so the trial's cleanup runs for real.
const trialModes = { runDelayMs: 250, hold: false, advisorDelayMs: 300, gradeAll: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The advisor's next answer. By default it proposes one page reviewer that cites the first four sampled calls. */
let advisorNext = (input) => [
  {
    kind: 'new_agent',
    name: 'page-reviewer',
    description: 'Reviews one web page for layout, contrast, and keyboard problems, and lists each problem with its fix.',
    prompt: 'You review one web page. Open it, check the layout at 390px and 1440px, check contrast in light and dark mode, and try the page with the keyboard. List each problem with the file and the fix.',
    tools: ['Read', 'Grep', 'Glob'],
    model: input.models.sonnet,
    targetAgentType: null,
    rationale: 'Page reviews ran many times through a general-purpose agent on Opus, and the lead used most results as returned.',
    exampleUsageIds: input.samples.filter((x) => x.agentType === 'general-purpose').slice(0, 4).map((x) => x.id),
  },
];
const fakeAdvisor = {
  advise: async (input) => {
    await sleep(trialModes.advisorDelayMs);
    return { suggestions: advisorNext(input), dropped: [], model: 'claude-opus-5-5', inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, cacheCreationTokens: 0 };
  },
};
/** Grades Haiku runs as fail and every other run as pass, unless a test sets gradeAll. */
const fakeGrader = {
  grade: async (input) => {
    const grade = trialModes.gradeAll ?? (input.run.model.includes('haiku') ? 'fail' : 'pass');
    const reason =
      grade === 'pass'
        ? 'The run found the same problems as the original helper, and the lead could have used it as returned.'
        : grade === 'partial'
          ? 'The run found some of the problems but missed the contrast issue.'
          : 'The run missed the layout problem that the lead fixed next.';
    return { grade, reason, model: 'claude-opus-5-5', inputTokens: 3_000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 };
  },
};
const TRIAL_PRICES = { haiku: 0.012, sonnet: 0.034, opus: 0.091 };
const trialRelease = new Map();
/** Pretends to run each trial run. A prompt that mentions "push" gets a denied git push. `hold` waits until a stop removes the container. */
const fakeExecutor = {
  run: async (req) => {
    writeFileSync(path.join(req.scratchDir, 'TRIAL_NOTE.md'), `Run ${req.runId} on ${req.model}.\n`);
    const key = Object.keys(TRIAL_PRICES).find((k) => req.model.includes(k)) ?? 'opus';
    const base = {
      status: 'done',
      inputTokens: key === 'haiku' ? 9_000 : key === 'sonnet' ? 11_000 : 14_000,
      outputTokens: 1_100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: key === 'haiku' ? 10_100 : key === 'sonnet' ? 12_100 : 15_100,
      costUsd: TRIAL_PRICES[key],
      durationMs: key === 'haiku' ? 11_000 : key === 'sonnet' ? 24_000 : 52_000,
      numTurns: 4,
      resultSubtype: 'success',
      outputText: `The header overlaps the search field at 390px (${req.variant} on ${req.model}).`,
      denied: /push/.test(req.prompt) ? [{ tool: 'Bash', command: 'git push origin main', reason: 'Trial runs never push.' }] : [],
      error: null,
      containerName: `acc-dev-trial-${req.trialId}-${req.runId}`,
    };
    if (trialModes.hold) {
      await new Promise((r) => {
        const list = trialRelease.get(req.trialId) ?? [];
        list.push(r);
        trialRelease.set(req.trialId, list);
      });
      return { ...base, status: 'failed', error: 'The container was removed.' };
    }
    await sleep(trialModes.runDelayMs);
    return base;
  },
  sweep: async () => [],
  removeForTrial: async (trialId) => {
    for (const r of trialRelease.get(trialId) ?? []) r();
    trialRelease.delete(trialId);
    return [];
  },
};

// ---- The setup screen's fakes (Phase 8 spec section 4) ---------------------------
// The real setup service runs with these parts, so no test calls Docker,
// gcloud, or Vertex. /__e2e/setup changes what they answer.
const FRESH = process.env.ACC_E2E_FRESH === '1';
const setupModes = { docker: true, image: 'ready', gcloud: true, probe: true };
let finishBuild = null;
const freshSetup = {
  runner: {
    run: async (command) =>
      command === 'gcloud' && setupModes.gcloud
        ? { code: 0, stdout: 'token\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'There was a problem refreshing your current auth tokens' },
  },
  probe: async (target) => {
    fakeCalls.push({ kind: 'model-probe', ...target });
    if (!setupModes.probe) throw Object.assign(new Error('Permission denied on the project'), { status: 403 });
  },
  checks: {
    docker: () =>
      setupModes.docker
        ? { ok: true, message: 'Docker answers. Its version is 29.0.0.' }
        : { ok: false, message: "ACC can't reach Docker.", fix: 'Start Docker Desktop and wait until it says that it is running. Then run this check again.' },
    'host-path': () => ({ ok: true, message: `ACC found the host path ${HOST_WORKSPACE} and proved it.` }),
    'claude-binaries': () => ({ ok: true, message: 'The Claude binaries for x64 and arm64 are ready.' }),
  },
  runnerImage: {
    exists: async () => setupModes.image === 'ready',
    build: () => new Promise((resolve) => (finishBuild = resolve)),
  },
};

const ctx = createContext(config, {
  log: () => {},
  claudeConfigDir: claudeDir,
  claudeUserConfigFile: claudeUserConfig,
  sshExecutor,
  githubExecutor,
  pushExecutor,
  nasGitExecutor: new SshNasGitExecutor({ ...process.env, PATH: `${nasBin}:${process.env.PATH}` }),
  hostKeyScanner,
  asanaFetch,
  bitbucketFetch,
  repoFetch,
  pushFetch,
  projectVolumes: { runner: volumeDocker, tokenReader: ghTokenReader },
  accounts: { runner: loginDocker, tokenReader: ghTokenReader, image: 'acc-runner:e2e', buildImage: async () => { ghImage.ready = true; } },
  // Phase 8: setup is complete, unless ACC_E2E_FRESH asks for a fresh instance.
  setup: FRESH ? freshSetup : 'ready',
  privateDefaults: process.env.ACC_E2E_PRIVATE_DEFAULTS ? parsePrivateDefaults(JSON.parse(process.env.ACC_E2E_PRIVATE_DEFAULTS)) : null,
  // Milestone M21: the browser terminal never reaches Docker.
  terminals: { backend: fakeTty, runtimes: { list: async () => terminalRuntimes }, runner: terminalDocker, image: 'acc-runner:e2e' },
  // A fixed runtime git version, so a task preview never tries to start a container.
  runtimeGit: { gitVersion: async () => 'git version 2.56.1' },
  hook: { configDir: volume, hostSettingsPath: path.join(hostClaude, 'settings.json') },
  effectiveSetup: { getHandle: async (projectId) => runningRuntimes.get(projectId) ?? null, exec: setupExec },
  // The ACC container preview checks for the host's global files. It must look in the fixture, never in the real ~/.claude (milestone M17).
  runtime: { localClaudeDir: hostClaude, definitionsDir: path.join(workspace, '_agent-command-center', 'containers') },
  history: { storageFor: () => new RuntimeClaudeStorage(localShell(runtimeClaude)), claudeBinaryPath: '/tmp/acc/claude-e2e' },
  review: {
    classifier: fakeClassifier,
    judge: fakeJudge,
    globalFiles: { claudeMd: path.join(hostClaude, 'CLAUDE.md'), styleExamples: path.join(hostClaude, 'style-examples.md'), hostHome: 'C:\\Users\\example' },
  },
  trials: { advisor: fakeAdvisor, grader: fakeGrader, executor: fakeExecutor },
  prompts: { explainer: fakeExplainer },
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

/** Reads the project folders again, as ACC does at its start. */
app.post('/__e2e/index', async () => ({ run: await ctx.indexer.run('browser test') }));

/** Changes what the setup fakes answer. { "image": "ready" } also ends a build that waits. */
app.post('/__e2e/setup', async (req) => {
  Object.assign(setupModes, req.body ?? {});
  if (setupModes.image === 'ready') finishBuild?.();
  return { modes: setupModes };
});

app.post('/__e2e/alerts', async (req) => ({ alert: ctx.alerts.raise(req.body) }));

/** The commands that the SSH, GitHub, push, and Asana fakes received. */
app.get('/__e2e/calls', async () => ({ calls: fakeCalls }));
/**
 * The fake project volumes and the docker calls that reached them (milestone
 * M19). Stdin is reported only as flags, so a test can prove that a token
 * travelled on stdin and in no argument without the route echoing it.
 */
app.get('/__e2e/project-volumes', async () => ({
  volumes: [...volumeDocker.volumes.values()].map((v) => ({ name: v.name, labels: v.labels, files: volumeDocker.list(v.name) })),
  calls: volumeDocker.calls.map((c) => ({
    args: c.args,
    stdinHasToken: Object.keys(GH_TOKENS).some((t) => (c.stdin ?? '').includes(t)),
    argsHaveToken: c.args.some((a) => Object.keys(GH_TOKENS).some((t) => a.includes(t))),
  })),
}));
/** Sets what the fake GitHub login volumes hold, such as { "volumes": { "gh-config-work": [] }, "imageReady": false }. */
app.post('/__e2e/gh-volumes', async (req) => {
  const b = req.body ?? {};
  for (const [name, logins] of Object.entries(b.volumes ?? {})) ghVolumeState[name] = logins;
  if (typeof b.imageReady === 'boolean') ghImage.ready = b.imageReady;
  return { volumes: ghVolumeState, image: ghImage };
});
/** Sets what a fake Bitbucket login volume holds, such as { "line": null } or { "line": "https://x-bitbucket-api-token-auth:tok@bitbucket.org" }. */
app.post('/__e2e/bitbucket-volume', async (req) => {
  const b = req.body ?? {};
  if ('line' in b) {
    if (b.line === null) delete bitbucketVolumeState[b.volume];
    else bitbucketVolumeState[b.volume] = b.line;
  }
  if (typeof b.imageReady === 'boolean') ghImage.ready = b.imageReady;
  return { line: bitbucketVolumeState[b.volume] ?? null, image: ghImage };
});
/** Sets the Vertex project ID to a placeholder or back, to test the placeholder warning banner (milestone M23). */
app.post('/__e2e/vertex-project', async (req) => {
  const projectId = req.body?.projectId ?? 'example-gcp-project';
  ctx.settings.set('sessions.defaultProvider', {
    ...ctx.settings.get('sessions.defaultProvider'),
    env: { ...ctx.settings.get('sessions.defaultProvider').env, ANTHROPIC_VERTEX_PROJECT_ID: projectId },
  });
  return { projectId };
});
/** Sets the running runtimes that the terminal sees, such as { "runtimes": [] } (milestone M21). */
app.post('/__e2e/terminal-runtimes', async (req) => {
  const list = req.body?.runtimes;
  if (Array.isArray(list)) terminalRuntimes.splice(0, terminalRuntimes.length, ...list);
  return { runtimes: terminalRuntimes, open: ctx.terminals.openCount };
});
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

/** Starts an agent that reports each step, and answers what Dave adds meanwhile. It ends after its steps, or when Dave writes "Finish now." */
app.post('/__e2e/working', async (req) => {
  const { projectId, title, message, steps, everyMs = 300 } = req.body;
  const c = ctx.sessions.create({ projectId, title });
  sdk.script(message, async (a) => {
    const added = [];
    const stop = ctx.bus.subscribe((e) => {
      if (e.type !== 'conversation.message' || e.data.conversationId !== c.id || e.data.message.origin !== 'dave') return;
      const text = e.data.message.content.message.content;
      const words = typeof text === 'string' ? text : text.map((b) => b.text ?? '').join('');
      if (words !== message) added.push(words);
    });
    try {
      for (const step of steps) {
        a.say(step);
        await new Promise((r) => setTimeout(r, everyMs));
        for (const text of added.splice(0)) {
          a.say(`I read your new instruction: ${text}`);
          sdk.script(text, async () => {});
          if (text === 'Finish now.') return;
        }
      }
    } finally {
      stop();
      a.result();
    }
  });
  ctx.sessions.send(c.id, message);
  return { conversation: ctx.sessions.get(c.id) };
});

/** Stores a long conversation at once: `count` short replies, then `last`, which ends the reply. */
app.post('/__e2e/long-conversation', async (req) => {
  const { projectId, count, last } = req.body;
  const c = ctx.sessions.create({ projectId, title: 'A long conversation' });
  const at = new Date().toISOString();
  const insert = ctx.db.prepare(
    "INSERT INTO messages (conversation_id, seq, type, content_json, created_at, origin) VALUES (?, ?, 'assistant', ?, ?, 'sdk')",
  );
  const say = (seq, text) => insert.run(c.id, seq, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }), at);
  ctx.db.transaction(() => {
    for (let i = 1; i <= count; i++) say(i, `Step ${i} is done.`);
    say(count + 1, last);
  })();
  return { conversation: ctx.sessions.get(c.id) };
});

// ---- Test-only routes for milestone M15 ---------------------------------------------

/**
 * Sets the fake judge's next answer. Each finding may name `messageIndexes`
 * into the judge's message list instead of message IDs.
 */
app.post('/__e2e/judge-next', async (req) => {
  const list = req.body?.findings ?? [];
  judgeNext = (input) =>
    list.map((f) => ({
      whatWentWrong: f.whatWentWrong,
      messageIds: (f.messageIndexes ?? [0]).map((i) => input.messageIds[Math.min(i, input.messageIds.length - 1)]).filter(Boolean),
      cause: f.cause ?? 'missing_instruction',
      signKind: f.signKind ?? null,
      flagIds: f.useFlags ? input.flags.map((x) => x.id) : [],
      proposal: f.proposal ?? null,
    }));
  return { ok: true };
});

/** Writes a record into the fixture runtime, as VS Code would after a handoff. */
app.post('/__e2e/runtime-record', async (req) => {
  const { sessionId, cwd, turns } = req.body;
  const file = writeRecordFile(path.join(runtimeClaude, 'projects'), encodeFolder(cwd), { sessionId, cwd, turns, entrypoint: 'claude-vscode', startedAt: new Date() }, new Date());
  return { file };
});

/** The fixture folders, so a test can change a file and force a stale plan. */
app.get('/__e2e/paths', async () => ({ root, volume, hostClaude, runtimeClaude, records }));

// ---- Test-only routes for milestone M16 ---------------------------------------------

/** Changes the trial fakes, such as { "hold": true } or { "gradeAll": "pass" }. */
app.post('/__e2e/trial-fakes', async (req) => {
  Object.assign(trialModes, req.body ?? {});
  return { modes: trialModes };
});

/** Sets the fake advisor's next suggestions. An empty list makes it propose nothing. */
app.post('/__e2e/advisor-next', async (req) => {
  const list = req.body?.suggestions;
  advisorNext = Array.isArray(list) ? (input) => list.map((x) => ({ model: input.models.sonnet, targetAgentType: null, tools: null, exampleUsageIds: input.samples.filter((y) => y.agentType === 'general-purpose' && y.model === 'claude-opus-5-5').slice(0, 4).map((y) => y.id), ...x })) : advisorNext;
  return { ok: true };
});

/**
 * Stores helper usage records the way the session manager and M14's usage
 * service would. `commit: "head"` records the project's HEAD, so the call can
 * be a trial case. Returns the new record IDs.
 */
app.post('/__e2e/usage-seed', async (req) => {
  const ids = [];
  const heads = new Map();
  const insert = ctx.db.prepare(
    `INSERT INTO usage_records (kind, project_id, agent_type, model, description, prompt, result_text, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
       total_tokens, cost_usd, duration_ms, status, outcome, outcome_reason, outcome_at, commit_sha, repo_dirty, created_at)
     VALUES ('helper', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of req.body?.records ?? []) {
    const project = ctx.store.getByRelPath(r.relPath);
    if (!project) throw new Error(`No fixture project ${r.relPath}`);
    let sha = null;
    if (r.commit === 'head') {
      if (!heads.has(r.relPath)) heads.set(r.relPath, git(r.relPath, 'rev-parse', 'HEAD').trim());
      sha = heads.get(r.relPath);
    }
    const input = r.inputTokens ?? 20_000;
    const output = r.outputTokens ?? 2_000;
    const at = new Date(Date.now() - (r.agoMs ?? 0)).toISOString();
    const info = insert.run(
      project.id,
      r.agentType ?? 'general-purpose',
      r.model ?? 'claude-opus-5-5',
      r.description ?? null,
      r.prompt ?? null,
      r.result ?? null,
      input,
      output,
      input + output,
      r.costUsd ?? 0.8,
      r.durationMs ?? 360_000,
      r.status ?? 'completed',
      r.outcome ?? null,
      r.outcome ? (r.outcomeReason ?? 'The lead used the result as returned.') : null,
      r.outcome ? at : null,
      sha,
      r.commit === 'head' ? (r.dirty ? 1 : 0) : r.dirty === undefined ? null : r.dirty ? 1 : 0,
      at,
    );
    ids.push(Number(info.lastInsertRowid));
  }
  return { ids };
});

/** Runs the adoption check now, as the hourly timer would (spec section 6.20, item 32). */
app.post('/__e2e/adoption-check', async () => ({ raised: ctx.trials.adoption.check() }));

/** Waits until the advisor and every running trial have finished. */
app.post('/__e2e/trials-settled', async () => {
  await ctx.trials.settled();
  return { ok: true };
});

// ---- Test-only routes for milestone M17 ---------------------------------------------

/** A capability result in which the repo's dev container fails two items, as a container with the node user would. */
const FAILED_CHECK = (containerName) => ({
  overall: 'fail',
  checkedAt: new Date().toISOString(),
  containerName,
  items: [
    { id: 'platform', title: 'Linux on x64 or arm64', status: 'pass', reason: 'The container runs Linux on x64 with glibc.' },
    {
      id: 'claude-config',
      title: 'Shared Claude settings and a /home/vscode home',
      status: 'fail',
      reason: 'The remote user "node" has the home folder /home/node. The shared Claude volume stores plugin paths under /home/vscode, so plugins and skills would break.',
    },
    { id: 'gcloud', title: 'gcloud login for Vertex', status: 'fail', reason: "Nothing is mounted at /home/node/.config/gcloud, so Claude can't sign in to Vertex." },
    { id: 'github', title: 'GitHub CLI and the right GitHub login', status: 'pass', reason: 'The project uses no GitHub account.' },
    { id: 'acc-tools', title: "The ACC container's tools", status: 'pass', reason: 'The container has git. The project has no ACC template or add-ons to match.' },
    { id: 'global-claude-md', title: 'Global CLAUDE.md matches the host', status: 'warn', reason: "The container has no global CLAUDE.md. Changes to the host's copy would not reach agents here." },
    { id: 'nested-projects', title: 'Other projects stay hidden', status: 'pass', reason: 'The container exposes no other project folder.' },
  ],
});

/** Stores a failed capability check for a project's repo dev container and resets its choice to that container. */
app.post('/__e2e/runtime-capability', async (req) => {
  const { projectId } = req.body;
  const p = ctx.store.get(projectId);
  const containerName = `vsc-${p.slug}`;
  ctx.runtime.store.setChoice(projectId, 'devcontainer');
  ctx.runtime.store.update(projectId, { kind: 'devcontainer', state: 'stopped', containerName, capability: FAILED_CHECK(containerName), recommended: 'acc' });
  return { status: await ctx.runtime.status(projectId) };
});

/** Makes the fake runtime of a project run, so the effective setup read finds it. */
app.post('/__e2e/runtime-running', async (req) => {
  const { projectId, running = true } = req.body;
  const p = ctx.store.get(projectId);
  if (!running) {
    runningRuntimes.delete(projectId);
    return { running: false };
  }
  runningRuntimes.set(projectId, {
    projectId,
    kind: 'devcontainer',
    containerId: `e2e-${projectId}`,
    containerName: `vsc-${p.slug}`,
    remoteUser: 'vscode',
    remoteHome: setupHome,
    workspaceFolder: p.containerPath,
    projectFolder: p.containerPath,
    arch: 'x64',
    libc: 'glibc',
    gitVersion: '2.56.1',
    gitSupportsRelativeWorktrees: true,
    startedByAcc: false,
  });
  return { running: true };
});

// ---- Start --------------------------------------------------------------------
// Setup and the accounts need no seed on a fresh instance.
if (!FRESH) {
  // A real-looking Vertex project ID, as Dave would have saved it.
  ctx.settings.set('sessions.defaultProvider', {
    ...ctx.settings.get('sessions.defaultProvider'),
    env: { ...ctx.settings.get('sessions.defaultProvider').env, ANTHROPIC_VERTEX_PROJECT_ID: 'example-gcp-project' },
  });
  // Invented GitHub accounts, added through the real route (Phase 8 spec section 5).
  for (const [label, login] of [['Personal', GH_LOGINS.personal], ['Office', GH_LOGINS.work]]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: { host: `127.0.0.1:${port}` },
      payload: { kind: 'github', label, login, commitName: 'Test Person', commitEmail: `${login}@example.invalid` },
    });
    if (res.statusCode !== 201) throw new Error(`The launcher could not add ${login}: ${res.body}`);
  }
}

// ACC never scans the workspace (milestone M19). The launcher adds the
// fixture projects the way Dave does, parent folders first.
const recordIndex = new RecordFolderIndex(ctx.config.hostClaudeProjectsDir);
for (const rel of FRESH ? [] : ADDED_PROJECTS) {
  const facts = inspectProjectFolder(path.posix.join(ctx.config.workspaceDir, rel), { translator: ctx.translator, records: recordIndex, accRepoDir: ctx.config.accRepoDir });
  ctx.store.addProject(facts, { vcAccountId: ctx.accounts.suggest(facts.gitRemote)?.id ?? null, asanaAccountId: null });
}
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
