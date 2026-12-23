// The browser terminal against real Docker (milestone M21). It runs only with
// ACC_DOCKER_TESTS=1.
//
// The test starts one throwaway container with the labels acc.test=true and
// acc.test.owner=m21-terminal. It mounts nothing. It opens TTY execs over the
// Engine API, runs echo, resize, and stop checks, and removes the container
// at the end. It never touches another container or any volume, and it never
// runs a real sign-in.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExecFileRunner } from '../src/server/runtime/command.js';
import { Docker } from '../src/server/runtime/docker.js';
import { DockerEngineTty, type TtyExec } from '../src/server/terminal/engine.js';
import { TerminalService, type TerminalIo } from '../src/server/terminal/service.js';
import type { TerminalPlan } from '../src/server/terminal/targets.js';
import type { TerminalServerMessage } from '../src/shared/terminal.js';

const ON = process.env.ACC_DOCKER_TESTS === '1';
const IMAGE = process.env.ACC_M21_IMAGE || 'mcr.microsoft.com/devcontainers/base:bookworm';
const OWNER = 'm21-terminal';
const NAME = `acc-test-${OWNER}-${randomBytes(3).toString('hex')}`;

/** Reads a stream until the text appears. */
function readUntil(exec: TtyExec, text: string, ms = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => {
      exec.stream.off('data', onData);
      reject(new Error(`"${text}" did not appear. The terminal printed: ${JSON.stringify(seen.slice(-300))}`));
    }, ms);
    const onData = (c: Buffer) => {
      seen += c.toString('utf8');
      if (seen.includes(text)) {
        clearTimeout(timer);
        exec.stream.off('data', onData);
        resolve(seen);
      }
    };
    exec.stream.on('data', onData);
  });
}

function ended(exec: TtyExec): Promise<void> {
  return new Promise((resolve) => {
    exec.stream.once('close', () => resolve());
    exec.stream.once('end', () => resolve());
    exec.stream.resume();
  });
}

describe.skipIf(!ON)('browser terminal against real Docker', () => {
  const docker = new Docker(new ExecFileRunner());
  const engine = new DockerEngineTty();
  let containerId = '';

  beforeAll(async () => {
    const out = await docker.ok(
      ['run', '-d', '--name', NAME, '--label', 'acc.test=true', '--label', `acc.test.owner=${OWNER}`, '--entrypoint', 'sleep', IMAGE, 'infinity'],
      { timeoutMs: 300_000 },
    );
    containerId = out.trim();
  }, 320_000);

  afterAll(async () => {
    // Removes only this test's own container, by its owner label and name.
    const ids = await docker.listIds(['label=acc.test=true', `label=acc.test.owner=${OWNER}`, `name=${NAME}`]).catch(() => []);
    for (const id of ids) await docker.raw(['rm', '-f', id]);
  });

  it('runs echo ok in a TTY as vscode and reads the exit code', async () => {
    const exec = await engine.open({ container: containerId, argv: ['sh', '-c', 'echo ok; id -un; exit 3'], user: 'vscode', env: ['TERM=xterm-256color'], cols: 80, rows: 24 });
    const done = ended(exec);
    const seen = await readUntil(exec, 'vscode');
    expect(seen).toContain('ok\r\n');
    await done;
    expect(await exec.exitCode()).toBe(3);
  });

  it('takes input, resizes the TTY, and exits on request', async () => {
    const exec = await engine.open({ container: containerId, argv: ['sh'], user: 'vscode', env: ['TERM=xterm-256color'], cols: 80, rows: 24 });
    exec.stream.write('echo ok-$((40+2))\n');
    await readUntil(exec, 'ok-42');
    await exec.resize(101, 33);
    exec.stream.write('stty size\n');
    await readUntil(exec, '33 101');
    const done = ended(exec);
    exec.stream.write('exit\n');
    await done;
    expect(await exec.exitCode()).toBe(0);
  });

  it('stops a running process through its PID file when the session ends', async () => {
    const plan: TerminalPlan = {
      key: 'docker-test',
      purpose: 'google',
      signin: 'gcloud',
      title: 'Test',
      account: 'Test',
      argv: ['sleep', '317'],
      env: {},
      target: { kind: 'runtime', containerId, name: NAME },
      followUp: { kind: 'none' },
    };
    const svc = new TerminalService({ resolver: { resolve: async () => plan }, backend: engine, docker, instance: 'dev' });
    const messages: TerminalServerMessage[] = [];
    const io: TerminalIo = { sendJson: (m) => messages.push(m), sendBytes: () => {}, close: () => {} };
    const h = svc.open({ purpose: 'google' }, io);
    const end = Date.now() + 10_000;
    while (!messages.some((m) => m.type === 'state' && m.state === 'connected') && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    const count = async () => {
      const r = await docker.exec(containerId, ['sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done | grep -c "^sleep 317" || true']);
      return Number(r.stdout.trim());
    };
    expect(await count()).toBe(1);
    await h.end();
    expect(await count()).toBe(0);
    const pidFiles = await docker.exec(containerId, ['sh', '-c', 'ls /tmp/acc/term 2>/dev/null | wc -l']);
    expect(pidFiles.stdout.trim()).toBe('0');
  });
});
