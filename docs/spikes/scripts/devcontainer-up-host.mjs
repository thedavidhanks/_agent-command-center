#!/usr/bin/env node
// Spike for spec section 6.5, fix 1.
// Runs `devcontainer up` from inside ACC's container so that the result
// matches a container that VS Code on the host would have built.
//
// Usage:
//   node devcontainer-up-host.mjs <container path of project> <host path of project> [--host-home <path>] [--dry-run] [extra devcontainer args...]
//
// Environment:
//   HOST_USERPROFILE  Host home on Windows, for example C:\Users\example.
//   HOST_USER         Host account on macOS. Used only when HOST_USERPROFILE is unset.
//
// What it does:
//   1. Reads the project's devcontainer.json (JSONC).
//   2. Replaces ${localWorkspaceFolder}, ${localWorkspaceFolderBasename},
//      ${localEnv:VAR[:default]} and ${env:VAR[:default]} with host values.
//      The devcontainer CLI would otherwise resolve them from this container.
//   3. Sets workspaceMount to the host path unless the config sets its own.
//   4. Makes build paths absolute (container paths), because the override
//      file lives in /tmp and the CLI resolves relative paths from the
//      override file's folder.
//   5. Writes the override to /tmp and runs devcontainer up with
//      --override-config, --mount-workspace-git-root false, and id labels
//      equal to the labels that VS Code writes.
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { join, dirname, isAbsolute, resolve, posix, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const rest = args.filter((a) => a !== '--dry-run');
const [localFolder, hostFolder, ...extra] = rest;
if (!localFolder || !hostFolder) {
  console.error('usage: devcontainer-up-host.mjs <container path> <host path> [--dry-run] [extra args]');
  process.exit(2);
}

const hostIsWindows = /^[a-zA-Z]:[\\/]/.test(hostFolder);
const hp = hostIsWindows ? win32 : posix;
const hostUserProfile = process.env.HOST_USERPROFILE || '';
const hostUser = process.env.HOST_USER || '';

// Strip // and /* */ comments and trailing commas, leaving strings intact.
function parseJsonc(text) {
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
    out += c;
    i++;
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(out);
}

// The host environment that the CLI would have seen on the host.
// On Windows, USER is unset. On macOS, USERPROFILE is unset.
const hostEnv = hostIsWindows
  ? { USERPROFILE: hostUserProfile, HOME: hostUserProfile, APPDATA: hostUserProfile ? win32.join(hostUserProfile, 'AppData', 'Roaming') : '' }
  : { USER: hostUser, HOME: hostUser ? `/Users/${hostUser}` : '' };

function localEnv(name, dflt) {
  const v = Object.prototype.hasOwnProperty.call(hostEnv, name) ? hostEnv[name] : process.env[`HOST_ENV_${name}`];
  return v ? v : (dflt ?? '');
}

const configPath = existsSync(join(localFolder, '.devcontainer', 'devcontainer.json'))
  ? join(localFolder, '.devcontainer', 'devcontainer.json')
  : join(localFolder, '.devcontainer.json');
const configDir = dirname(configPath);
const relConfig = posix.relative(localFolder, configPath);
const hostConfigPath = hp.join(hostFolder, ...relConfig.split('/'));
const basename = hp.basename(hostFolder);

function substitute(value) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([^}]+)\}/g, (whole, expr) => {
      if (expr === 'localWorkspaceFolder') return hostFolder;
      if (expr === 'localWorkspaceFolderBasename') return basename;
      const m = /^(localEnv|env):([^:]+)(?::(.*))?$/.exec(expr);
      if (m) return localEnv(m[2], m[3]);
      return whole; // containerEnv, containerWorkspaceFolder, devcontainerId stay for the CLI.
    });
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  }
  return value;
}

const config = substitute(parseJsonc(readFileSync(configPath, 'utf8')));

if (config.dockerComposeFile) {
  console.error('Compose-based dev containers are not handled by this spike. Docker Compose resolves relative bind paths from this container.');
  process.exit(3);
}

const abs = (p) => (isAbsolute(p) ? p : resolve(configDir, p));
if (config.build?.dockerfile) config.build.dockerfile = abs(config.build.dockerfile);
if (config.build?.context) config.build.context = abs(config.build.context);
if (config.build && config.build.dockerfile && !config.build.context) config.build.context = configDir;
if (config.dockerFile) { config.dockerFile = abs(config.dockerFile); config.context = abs(config.context ?? '.'); }
if (config.features) {
  config.features = Object.fromEntries(Object.entries(config.features).map(([k, v]) => [k.startsWith('./') || k.startsWith('../') ? abs(k) : k, v]));
}

if (!config.workspaceMount) {
  config.workspaceFolder = config.workspaceFolder ?? `/workspaces/${basename}`;
  config.workspaceMount = `source=${hostFolder},target=${config.workspaceFolder},type=bind,consistency=cached`;
}

const dir = mkdtempSync(join(tmpdir(), 'acc-override-'));
const overridePath = join(dir, 'devcontainer.json');
writeFileSync(overridePath, JSON.stringify(config, null, 2));

const cliArgs = [
  'up',
  '--workspace-folder', localFolder,
  '--override-config', overridePath,
  '--mount-workspace-git-root', 'false',
  '--id-label', `devcontainer.local_folder=${hostFolder}`,
  '--id-label', `devcontainer.config_file=${hostConfigPath}`,
  ...extra,
];

console.error(`override: ${overridePath}`);
console.error(`devcontainer ${cliArgs.map((a) => JSON.stringify(a)).join(' ')}`);
if (dryRun) { console.log(JSON.stringify(config, null, 2)); process.exit(0); }

// The CLI's own environment. HOME stays as this container's home, so the
// docker CLI still finds its config. USER is removed for a Windows host,
// because ${localEnv:USERPROFILE:/Users/}${localEnv:USER} would otherwise
// double the home path. Substitution already happened above, so these only
// matter for anything the CLI resolves on its own.
const env = { ...process.env };
if (hostIsWindows) { delete env.USER; env.USERPROFILE = hostUserProfile; }
const r = spawnSync('devcontainer', cliArgs, { stdio: 'inherit', env });
process.exit(r.status ?? 1);
