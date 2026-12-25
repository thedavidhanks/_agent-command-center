#!/usr/bin/env node
// Smoke test for the daily instance's image and compose file (spec 6.17).
//
// Run it from ACC's dev container, at the repo root:
//   node deploy/smoke-test.mjs              builds the image, then tests it
//   node deploy/smoke-test.mjs --skip-build reuses the image acc-test-daily:test
//   node deploy/smoke-test.mjs --keep       leaves everything running afterwards
//   node deploy/smoke-test.mjs --keep-image removes everything except the image
//   node deploy/smoke-test.mjs --cleanup-only removes what an earlier run left
//
// The test never touches Dave's real daily instance or his volumes.
//   1. The image is acc-test-daily:test, and it carries the label acc.test=true.
//   2. The compose project and the container are named acc-test-daily.
//   3. The port is 127.0.0.1:4397 on the host, not 4317.
//   4. Five empty test volumes named acc-test-* stand in for acc-data,
//      gcloud-config, gh-config, claude-code-config, and acc-ssh.
//   5. A fixture workspace and a fixture home folder live in projects/, which
//      git ignores. HOST_WORKSPACE_DIR names their host path, because Docker
//      resolves bind sources on the host.
//   6. ANTHROPIC_VERTEX_PROJECT_ID is empty and no gcloud login is mounted, so
//      the indexer never calls Vertex.
//   7. The volumes are fresh and hold no login, so setup can't be finished. The
//      test checks that the setup screen's server side blocks adding a project
//      (Phase 8 spec section 11, item 1).
//   8. The last start leaves HOST_WORKSPACE_DIR unset in the container. ACC must
//      then find the host path by itself and prove it (item 3).
// The test removes the container, the network, the volumes, the fixture, and
// the image when it ends, unless --keep is given. The build cache stays.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, mkdtempSync, realpathSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const ROOT = path.resolve(import.meta.dirname, '..');
const NAME = 'acc-test-daily';
const IMAGE = `${NAME}:test`;
const PORT = Number(process.env.ACC_TEST_PORT || 4397);
const NEG_PORT = PORT + 1;
// From inside a container, the host's 127.0.0.1 is host.docker.internal.
const REACH = process.env.ACC_TEST_REACH_HOST || 'host.docker.internal';
const VOLUMES = {
  ACC_VOLUME_DATA: 'acc-test-data',
  ACC_VOLUME_GCLOUD: 'acc-test-gcloud',
  ACC_VOLUME_GH: 'acc-test-gh',
  ACC_VOLUME_CLAUDE: 'acc-test-claude',
  ACC_VOLUME_SSH: 'acc-test-ssh',
};
const FIXTURE = path.join(ROOT, 'projects', NAME);
const TMP = mkdtempSync(path.join(os.tmpdir(), 'acc-smoke-'));

if (PORT === 4317 || PORT === 4318 || NEG_PORT === 4317 || NEG_PORT === 4318) {
  throw new Error('The smoke test must not use port 4317 or 4318.');
}

const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
}
function step(msg) {
  console.log(`\n== ${msg}`);
}

/**
 * Runs docker without the variables that compose.yaml reads. The dev container
 * sets several of them, and shell values would win over the test's env file.
 */
function docker(argv, opts = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(HOST_|ANTHROPIC_|CLAUDE_|CLOUD_ML_|ACC_|COMPOSE_)/.test(k) || k === 'TZ') delete env[k];
  }
  const r = spawnSync('docker', argv, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (opts.allowFail) return r;
  if (r.status !== 0) {
    throw new Error(`docker ${argv.join(' ')} failed (${r.status}):\n${r.stderr || r.stdout}`);
  }
  return r;
}

/** Translates a path under /workspace into the host path that Docker needs (spec 6.5). */
function hostPath(containerPath) {
  const raw = process.env.ACC_TEST_HOST_WORKSPACE_DIR || process.env.HOST_WORKSPACE_DIR;
  if (!raw) throw new Error('HOST_WORKSPACE_DIR is not set, so the test cannot name host paths.');
  const win = /^[a-zA-Z]:/.test(raw.trim());
  const lib = win ? path.win32 : path.posix;
  const root = lib.normalize(raw.trim()).replace(/[\\/]+$/, '');
  const rel = path.posix.relative('/workspace', realpathSync(containerPath));
  if (rel.startsWith('..')) throw new Error(`${containerPath} is not under /workspace`);
  return lib.join(root, ...rel.split('/'));
}

function get(urlPath, { method = 'GET', body, timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: REACH,
        port: PORT,
        path: urlPath,
        method,
        // The app accepts only local Host headers (src/server/security.ts).
        headers: { Host: `127.0.0.1:${PORT}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        timeout,
      },
      (res) => {
        let data = '';
        res.on('data', (d) => (data += d));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', (err) => resolve({ status: 0, body: String(err) }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function waitHealthy(seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const r = await get('/api/health');
    if (r.status === 200) return r;
    await new Promise((res) => setTimeout(res, 2000));
  }
  return get('/api/health');
}

/** Calls the Docker Engine API over the local socket. */
function dockerApi(method, urlPath, body) {
  const host = process.env.DOCKER_HOST ?? '';
  const socketPath = host.startsWith('unix://') ? host.slice('unix://'.length) : '/var/run/docker.sock';
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, method, path: urlPath, headers: body ? { 'content-type': 'application/json' } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

/**
 * Runs a command in the test container through the Engine API.
 * The docker CLI is not used here. In ACC's dev container, the socket proxy of
 * the docker-outside-of-docker feature cuts off the output of "docker exec"
 * after half a second (deploy/entrypoint.sh explains why).
 */
async function exec(argv, user = 'vscode') {
  const created = await dockerApi('POST', `/containers/${NAME}/exec`, {
    AttachStdout: true,
    AttachStderr: true,
    User: user,
    Cmd: argv,
  });
  if (created.status !== 201) return { status: -1, stdout: '', stderr: created.buf.toString() };
  const { Id } = JSON.parse(created.buf.toString());
  const started = await dockerApi('POST', `/exec/${Id}/start`, { Detach: false, Tty: false });
  // The stream holds frames: one byte for the stream, three zero bytes, a
  // four-byte big-endian length, and then the data.
  const out = { 1: [], 2: [] };
  const buf = started.buf;
  for (let i = 0; i + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(i + 4);
    (out[buf[i]] ?? out[1]).push(buf.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  const info = JSON.parse((await dockerApi('GET', `/exec/${Id}/json`)).buf.toString());
  return { status: info.ExitCode, stdout: Buffer.concat(out[1]).toString(), stderr: Buffer.concat(out[2]).toString() };
}

const composeArgs = () => [
  'compose',
  '-p',
  NAME,
  '--env-file',
  path.join(TMP, 'test.env'),
  '-f',
  path.join(ROOT, 'deploy', 'compose.yaml'),
  '-f',
  path.join(TMP, 'test.override.yaml'),
];
/** The same instance without HOST_WORKSPACE_DIR in its environment. Compose still needs the value for the mount itself. */
const composeArgsWithoutHostPath = () => [...composeArgs(), '-f', path.join(TMP, 'no-host-path.yaml')];

/** Runs the setup checks of step 0 and returns the status. */
async function runSystemChecks() {
  const r = await get('/api/setup/check', { method: 'POST', body: { checks: ['docker', 'runner-image', 'host-path', 'workspace', 'claude-binaries'] }, timeout: 90_000 });
  return r.status === 200 ? JSON.parse(r.body) : { checks: [], error: `${r.status} ${r.body.slice(0, 200)}` };
}
const stateOf = (status, id) => status.checks.find((c) => c.id === id) ?? { state: 'none', message: status.error ?? 'no such check' };

function cleanup() {
  step('cleanup');
  // Remove by label and name, so this also works without the compose files.
  const ids = docker(['ps', '-aq', '--filter', 'label=acc.test=true', '--filter', `name=${NAME}`], { allowFail: true })
    .stdout.trim()
    .split('\n')
    .filter(Boolean);
  if (ids.length) docker(['rm', '-f', ...ids], { allowFail: true });
  docker(['network', 'rm', `${NAME}_default`], { allowFail: true });
  for (const v of Object.values(VOLUMES)) docker(['volume', 'rm', '-f', v], { allowFail: true });
  if (!args.has('--keep-image')) docker(['image', 'rm', '-f', IMAGE], { allowFail: true });
  rmSync(FIXTURE, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
  console.log('removed the test containers, network, volumes, fixture, and image');
}

async function main() {
  step('fixture');
  rmSync(FIXTURE, { recursive: true, force: true });
  const ws = path.join(FIXTURE, 'workspace');
  const home = path.join(FIXTURE, 'home');
  mkdirSync(path.join(ws, 'demo-project'), { recursive: true });
  writeFileSync(path.join(ws, 'demo-project', 'README.md'), '# Demo project\n\nA fixture for the smoke test.\n');
  // ACC never scans the workspace (milestone M19). The check below adds this folder by its path.
  writeFileSync(path.join(ws, 'demo-project', 'CLAUDE.md'), '# Demo project\n');
  execFileSync('git', ['init', '-q', path.join(ws, 'demo-project')]);
  mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Fixture CLAUDE.md\n');
  writeFileSync(path.join(home, '.claude', 'style-examples.md'), '# Fixture style examples\n');
  const hostWs = hostPath(ws);
  const hostHome = hostPath(home);
  console.log(`host workspace: ${hostWs}\nhost home: ${hostHome}`);

  writeFileSync(
    path.join(TMP, 'test.env'),
    [
      `HOST_WORKSPACE_DIR=${hostWs}`,
      `HOST_USERPROFILE=${hostHome}`,
      'TZ=America/Chicago',
      // Empty on purpose: the indexer then never calls Vertex.
      'ANTHROPIC_VERTEX_PROJECT_ID=',
      `ACC_CONTAINER_NAME=${NAME}`,
      `ACC_HOST_PORT=${PORT}`,
      ...Object.entries(VOLUMES).map(([k, v]) => `${k}=${v}`),
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(TMP, 'test.override.yaml'),
    [
      'services:',
      '  acc-daily:',
      `    image: ${IMAGE}`,
      '    restart: "no"',
      '    labels:',
      '      acc.test: "true"',
      // The setup check builds a missing acc-runner image. The test's own image stands in for it, so nothing is built.
      '    environment:',
      `      ACC_RUNNER_IMAGE: ${IMAGE}`,
      '',
    ].join('\n'),
  );

  writeFileSync(path.join(TMP, 'no-host-path.yaml'), ['services:', '  acc-daily:', '    environment:', '      HOST_WORKSPACE_DIR: ""', ''].join('\n'));

  if (!args.has('--skip-build')) {
    step(`build ${IMAGE}`);
    docker(['build', '-f', 'deploy/Dockerfile', '--label', 'acc.test=true', '-t', IMAGE, '.'], { stdio: 'inherit' });
  }

  step('volumes');
  for (const v of Object.values(VOLUMES)) docker(['volume', 'create', '--label', 'acc.test=true', v]);

  step('compose up');
  const cfg = docker([...composeArgs(), 'config', '--format', 'json']).stdout;
  const svc = JSON.parse(cfg).services['acc-daily'];
  check('compose maps the data volume to a test volume', JSON.parse(cfg).volumes['acc-data'].name === VOLUMES.ACC_VOLUME_DATA);
  check(
    'compose publishes only on 127.0.0.1',
    svc.ports.length === 1 && svc.ports[0].host_ip === '127.0.0.1',
    JSON.stringify(svc.ports),
  );
  docker([...composeArgs(), 'up', '-d', '--no-build'], { stdio: 'inherit' });

  step('health');
  const health = await waitHealthy(120);
  check('/api/health answers through the published port', health.status === 200, health.body);
  if (health.status !== 200) {
    console.log(docker(['logs', '--tail', '80', NAME], { allowFail: true }).stdout);
    return;
  }
  check('the instance is daily', JSON.parse(health.body).instance === 'daily');

  const inspect = JSON.parse(docker(['inspect', NAME]).stdout)[0];
  const bindings = inspect.HostConfig.PortBindings['4317/tcp'];
  check(
    'Docker publishes port 4317 only on 127.0.0.1',
    bindings.length > 0 && bindings.every((b) => b.HostIp === '127.0.0.1'),
    JSON.stringify(bindings),
  );
  check('the container carries the app labels', inspect.Config.Labels['acc.app.instance'] === 'daily');
  // The test override sets restart "no", so read the policy from compose.yaml alone.
  const plain = docker(['compose', '-f', 'deploy/compose.yaml', '--env-file', path.join(TMP, 'test.env'), 'config', '--format', 'json']);
  check('the restart policy in compose.yaml is unless-stopped', JSON.parse(plain.stdout).services['acc-daily'].restart === 'unless-stopped');
  const logs = docker(['logs', NAME], { allowFail: true });
  check('the server warns that it listens on 0.0.0.0', /listens on 0\.0\.0\.0/.test(logs.stdout + logs.stderr));

  step('tools inside the container');
  const owner = (await exec(['ps', '-o', 'user=', '-C', 'node'])).stdout.trim();
  check('the server runs as vscode', owner === 'vscode', owner);
  const ps = await exec(['docker', 'ps', '--filter', `name=${NAME}`, '--format', '{{.Names}}']);
  const longExec = await exec(['docker', 'exec', NAME, 'sh', '-c', 'sleep 2; echo still-here']);
  check('docker exec inside the container keeps the output of a slow command', longExec.stdout.includes('still-here'), (longExec.stdout + longExec.stderr).trim());
  check('docker ps works as vscode', ps.status === 0 && ps.stdout.includes(NAME), (ps.stderr || ps.stdout).trim());
  const git = (await exec(['git', '--version'])).stdout.trim();
  const gv = git.split(' ')[2] ?? '0';
  const [maj, min] = gv.split('.').map(Number);
  check('git is 2.48 or later', maj > 2 || (maj === 2 && min >= 48), git);
  for (const [name, argv] of [
    ['node 22', ['node', '--version']],
    ['gh', ['gh', '--version']],
    ['gcloud', ['gcloud', '--version']],
    ['devcontainer CLI', ['devcontainer', '--version']],
    ['docker buildx', ['docker', 'buildx', 'version']],
    ['docker compose', ['docker', 'compose', 'version']],
  ]) {
    const r = await exec(argv);
    check(`${name} runs`, r.status === 0, (r.stdout || r.stderr).split('\n')[0].trim());
  }
  check('node is version 22', (await exec(['node', '--version'])).stdout.startsWith('v22.'));
  const tz = (await exec(['date', '+%Z'])).stdout.trim();
  check('TZ reaches the container', tz === 'CST' || tz === 'CDT', tz);

  step('Claude binaries');
  const verify = await exec(['node', '/opt/acc/claude-bins.mjs', 'verify', '/opt/acc/claude-bin']);
  console.log(verify.stdout.trim() || verify.stderr.trim());
  check('all four Linux binaries match the manifest checksums', verify.status === 0, verify.stderr.trim());
  const ver = await exec(['claude', '--version']);
  check('the native claude binary runs', ver.status === 0, (ver.stdout || ver.stderr).trim());
  check('ACC_CLAUDE_BIN_DIR is set', (await exec(['printenv', 'ACC_CLAUDE_BIN_DIR'])).stdout.trim() === '/opt/acc/claude-bin');

  step('workspace and data');
  const setup = await get('/api/setup/status');
  check('a fresh instance is not set up', setup.status === 200 && JSON.parse(setup.body).complete === false, setup.body.slice(0, 200));
  const system = await runSystemChecks();
  for (const id of ['docker', 'runner-image', 'host-path', 'workspace', 'claude-binaries']) {
    check(`the setup check ${id} passes`, stateOf(system, id).state === 'pass', stateOf(system, id).message);
  }
  // `account` is the Phase 7 field, and the two IDs are the Phase 8 fields. The server drops a field that it does not know.
  const addInput = { path: 'demo-project', account: 'none', vcAccountId: null, asanaAccountId: null };
  const addPreview = await get('/api/projects/add/folder/preview', { method: 'POST', body: addInput });
  const preview = addPreview.status === 200 ? JSON.parse(addPreview.body).preview : null;
  check('the app reads the fixture project through the workspace bind', Boolean(preview?.planKey), `${addPreview.status} ${addPreview.body.slice(0, 200)}`);
  const added = await get('/api/projects/add/folder', { method: 'POST', body: { ...addInput, planKey: preview?.planKey ?? '' }, timeout: 90_000 });
  const failing = added.status === 409 ? (JSON.parse(added.body).failing ?? []).map((c) => c.id).join(', ') : '';
  check('adding a project answers 409 and names the failing checks', failing === 'provider, version-control', `${added.status} ${failing || added.body.slice(0, 200)}`);
  const fixtureMd = (await exec(['cat', '/home/vscode/.claude/CLAUDE.md'])).stdout;
  check('the host CLAUDE.md is mounted read-only', fixtureMd.includes('Fixture CLAUDE.md') && (await exec(['sh', '-c', 'echo x >> /home/vscode/.claude/CLAUDE.md'])).status !== 0);

  const put = await get('/api/settings/signin', { method: 'PUT', body: { eveningTime: '18:45' } });
  check('a setting can be saved', put.status === 200, put.body.slice(0, 200));
  docker(['restart', NAME]);
  const again = await waitHealthy(120);
  check('the server comes back after a restart', again.status === 200);
  const s = await get('/api/settings/signin');
  check('the saved setting survives the restart', s.status === 200 && JSON.parse(s.body).settings?.eveningTime === '18:45', s.body.slice(0, 200));
  const ps2 = await exec(['docker', 'ps', '-q', '--filter', `name=${NAME}`]);
  check('docker ps still works after the restart', ps2.status === 0 && ps2.stdout.trim() !== '', ps2.stderr.trim());

  // "down" removes the container. The external data volume must survive it.
  docker([...composeArgs(), 'down'], { stdio: 'inherit' });
  check('compose down keeps the data volume', docker(['volume', 'inspect', VOLUMES.ACC_VOLUME_DATA], { allowFail: true }).status === 0);
  docker([...composeArgs(), 'up', '-d', '--no-build'], { stdio: 'inherit' });
  const fresh = await waitHealthy(120);
  const s2 = await get('/api/settings/signin');
  check(
    'the saved setting survives a new container',
    fresh.status === 200 && s2.status === 200 && JSON.parse(s2.body).settings?.eveningTime === '18:45',
    s2.body.slice(0, 120),
  );

  step('host path without HOST_WORKSPACE_DIR');
  // A new container and a new data volume, so no path from the runs above is stored.
  docker([...composeArgs(), 'down'], { stdio: 'inherit' });
  docker(['volume', 'rm', VOLUMES.ACC_VOLUME_DATA]);
  docker(['volume', 'create', '--label', 'acc.test=true', VOLUMES.ACC_VOLUME_DATA]);
  docker([...composeArgsWithoutHostPath(), 'up', '-d', '--no-build'], { stdio: 'inherit' });
  await waitHealthy(120);
  check('HOST_WORKSPACE_DIR is empty in the container', (await exec(['printenv', 'HOST_WORKSPACE_DIR'])).stdout.trim() === '');
  const hostDir = async () => JSON.parse((await get('/api/projects/add/status')).body).status?.hostWorkspaceDir ?? null;
  check('ACC does not know the host path before the check', (await hostDir()) === null);
  const detected = stateOf(await runSystemChecks(), 'host-path');
  check('ACC detects the host path and proves it', detected.state === 'pass', detected.message);
  const same = (a, b) => (a ?? '').replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase();
  check('the detected path is the real one, and it works without a restart', same(await hostDir(), hostWs), String(await hostDir()));
  docker(['restart', NAME]);
  await waitHealthy(120);
  check('the detected path survives a restart', same(await hostDir(), hostWs), String(await hostDir()));
  const left = docker(['ps', '-aq', '--filter', 'label=acc.kind=setup-host-path']).stdout.trim();
  check('the host path proof leaves no container behind', left === '', left);

  step('listen rule');
  // A container whose port is published on 127.0.0.2 must refuse to start.
  // The address is still loopback, so nothing is exposed while it runs.
  const neg = docker(
    [
      'run', '--rm', '--name', `${NAME}-neg`, '--label', 'acc.test=true', '--init',
      '-p', `127.0.0.2:${NEG_PORT}:4317`,
      '-e', 'ACC_INSTANCE=daily', '-e', 'ACC_LISTEN_HOST=0.0.0.0', '-e', 'ACC_PUBLISHED_ON_HOST_LOOPBACK=1',
      '-e', `ACC_SELF_CONTAINER=${NAME}-neg`, '-e', 'ACC_DATA_DIR=/tmp/acc-data',
      '-v', '/var/run/docker.sock:/var/run/docker-host.sock',
      IMAGE,
    ],
    { allowFail: true, timeout: 120000 },
  );
  check(
    'the server refuses to start when the port is published beyond 127.0.0.1',
    neg.status !== 0 && /Refusing to listen on 0\.0\.0\.0/.test(neg.stderr + neg.stdout),
    (neg.stderr + neg.stdout).split('\n').find((l) => l.includes('Refusing')) ?? `exit ${neg.status}`,
  );
  const neg2 = docker(
    ['run', '--rm', '--name', `${NAME}-neg2`, '--label', 'acc.test=true', '-e', 'ACC_LISTEN_HOST=0.0.0.0', '-e', 'ACC_DATA_DIR=/tmp/acc-data', IMAGE],
    { allowFail: true, timeout: 120000 },
  );
  check('the server refuses 0.0.0.0 without the flag', neg2.status !== 0 && /ACC_PUBLISHED_ON_HOST_LOOPBACK/.test(neg2.stderr + neg2.stdout));

  step('image size');
  const size = Number(docker(['image', 'inspect', IMAGE, '--format', '{{.Size}}']).stdout.trim());
  console.log(`${IMAGE}: ${(size / 1e9).toFixed(2)} GB (${size} bytes)`);
}

if (args.has('--cleanup-only')) {
  cleanup();
  process.exit(0);
}

try {
  await main();
} catch (err) {
  console.error(err);
  failures.push(String(err).split('\n')[0]);
} finally {
  if (args.has('--keep')) console.log(`\n--keep given. Remove things later with: node deploy/smoke-test.mjs --cleanup-only`);
  else cleanup();
}
console.log(failures.length ? `\n${failures.length} check(s) failed:\n  ${failures.join('\n  ')}` : '\nAll checks passed.');
process.exit(failures.length ? 1 : 0);
