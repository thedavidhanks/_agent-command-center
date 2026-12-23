// A fake Docker CLI for the project volumes of milestone M19.
//
// The Vitest suite and the Playwright launcher (test/e2e/server.mjs) both use
// it, so it is plain JavaScript. It keeps each project volume as a folder
// under a root folder in the system temp folder. It never runs docker.
//   1. A clone container (label acc.kind=project-clone) runs a real
//      `git clone` from a local bare repo. The `sources` map turns the URL
//      into the bare repo's path. An unknown URL fails like git does.
//   2. A read container (label acc.kind=project-read) runs ACC's real read
//      script with this machine's `sh`, against the volume's folder.
// Every call lands in `calls` with its arguments and its stdin, so a test can
// prove that a token reached stdin and no argument.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} Result
 * @typedef {{ args: string[], stdin: string | null }} FakeCall
 * @typedef {{ name: string, labels: Record<string, string>, dir: string }} FakeVolume
 */

/** @param {string} stdout */
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
/** @param {string} stderr @param {number} code */
const fail = (stderr, code = 1) => ({ code, stdout: '', stderr });

/**
 * @param {string[]} args
 * @param {string} flag
 * @returns {string[]}
 */
function flagValues(args, flag) {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) if (args[i] === flag) out.push(args[i + 1]);
  return out;
}

/**
 * Creates the fake.
 * @param {{ root: string, sources?: Record<string, string>, gitEnv?: NodeJS.ProcessEnv }} opts
 */
export function createFakeVolumeDocker(opts) {
  const root = opts.root;
  mkdirSync(root, { recursive: true });
  /** @type {Map<string, FakeVolume>} */
  const volumes = new Map();
  /** @type {FakeCall[]} */
  const calls = [];
  const sources = { ...(opts.sources ?? {}) };
  const gitEnv = opts.gitEnv ?? {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, '.no-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };

  /** @param {string} name */
  const volumeDir = (name) => path.join(root, name.replace(/[^A-Za-z0-9._-]/g, '_'));

  /**
   * @param {string} script
   * @param {string[]} argv
   * @returns {Promise<Result>}
   */
  const sh = (script, argv) =>
    new Promise((resolve) => {
      execFile('sh', ['-c', script, ...argv], { env: { ...gitEnv }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const e = /** @type {any} */ (err);
        resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });

  /**
   * @param {string[]} args
   * @param {string | null} stdin
   * @returns {Promise<Result>}
   */
  async function runContainer(args, stdin) {
    const labels = flagValues(args, '--label');
    const kind = labels.find((l) => l.startsWith('acc.kind='))?.slice('acc.kind='.length);
    const mount = flagValues(args, '--mount')[0] ?? '';
    const source = /source=([^,]+)/.exec(mount)?.[1] ?? '';
    const vol = volumes.get(source);
    if (!vol) return fail(`docker: Error response from daemon: volume ${source} not found`, 125);
    const shAt = args.indexOf('sh');
    if (shAt < 0 || args[shAt + 1] !== '-c') return fail('the fake runs only sh -c scripts', 125);
    const script = args[shAt + 2] ?? '';
    const positional = args.slice(shAt + 3); // [$0, /project, ...]
    if (kind === 'project-clone') {
      const url = positional[2] ?? '';
      const bare = sources[url];
      if (!bare) return fail(`Cloning into '/project'...\nremote: Repository not found.\nfatal: repository '${url}' not found`, 128);
      if (!script.includes('-- "$URL"')) return fail('the clone script must put -- before the URL', 125);
      try {
        execFileSync('git', ['clone', '--quiet', '--no-recurse-submodules', '--', bare, vol.dir], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        return fail(String(/** @type {any} */ (err).stderr ?? err), 128);
      }
      return ok('');
    }
    if (kind === 'project-read') {
      const max = positional[2] ?? '8000';
      return sh(script, [positional[0] ?? 'acc-read', vol.dir, max]);
    }
    return fail(`the fake does not know the container kind ${kind ?? 'none'}`, 125);
  }

  /**
   * @param {string} _command
   * @param {string[]} args
   * @param {{ input?: string | Buffer }} [runOpts]
   * @returns {Promise<Result>}
   */
  async function run(_command, args, runOpts = {}) {
    const stdin = runOpts.input === undefined ? null : String(runOpts.input);
    calls.push({ args: [...args], stdin });
    const [a0, a1] = args;
    if (a0 === 'volume' && a1 === 'inspect') {
      const name = args[args.length - 1];
      const vol = volumes.get(name);
      if (!vol) return fail(`Error response from daemon: get ${name}: no such volume`);
      const format = flagValues(args, '--format')[0] ?? '';
      if (format.includes('json .Labels')) return ok(`${JSON.stringify(vol.labels)}\n`);
      return ok(`${name}\n`);
    }
    if (a0 === 'volume' && a1 === 'create') {
      const name = args[args.length - 1];
      /** @type {Record<string, string>} */
      const labels = {};
      for (const l of flagValues(args, '--label')) {
        const i = l.indexOf('=');
        labels[l.slice(0, i)] = l.slice(i + 1);
      }
      if (!volumes.has(name)) {
        const dir = volumeDir(name);
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        volumes.set(name, { name, labels, dir });
      }
      return ok(`${name}\n`);
    }
    if (a0 === 'volume' && a1 === 'rm') {
      const name = args[args.length - 1];
      const vol = volumes.get(name);
      if (!vol) return fail(`Error response from daemon: get ${name}: no such volume`);
      volumes.delete(name);
      rmSync(vol.dir, { recursive: true, force: true });
      return ok(`${name}\n`);
    }
    if (a0 === 'image' && a1 === 'inspect') return ok('sha256:fake\n');
    if (a0 === 'container' && a1 === 'inspect') return { code: 1, stdout: '[]', stderr: 'Error: No such container' };
    if (a0 === 'run') return runContainer(args, stdin);
    return fail(`the fake volume docker does not answer: docker ${args.join(' ')}`);
  }

  return {
    run,
    calls,
    volumes,
    sources,
    /** Adds a volume that ACC did not create, such as one with other labels. */
    addForeignVolume(/** @type {string} */ name, /** @type {Record<string, string>} */ labels = {}) {
      const dir = volumeDir(name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'KEEP'), 'not ACC\n');
      volumes.set(name, { name, labels, dir });
    },
    /** The files at the top of a volume. */
    list(/** @type {string} */ name) {
      const vol = volumes.get(name);
      return vol && existsSync(vol.dir) ? readdirSync(vol.dir).sort() : null;
    },
    volumeDir,
  };
}
