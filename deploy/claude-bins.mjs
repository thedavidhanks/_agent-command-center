#!/usr/bin/env node
// Puts the Claude binary for every Linux platform into one folder.
// Spec section 6.6, item 3, and section 11, item 19.
//
// npm installs only the SDK platform package that matches the build machine.
// ACC copies a binary into each project container, and those containers may
// run x64 or arm64 with glibc or musl. The daily image therefore carries all
// four Linux binaries. Each one must match the SDK version, so the version
// comes from package-lock.json.
//
// Commands:
//   version <package-lock.json> <fallback>
//       Prints the locked SDK version, or the fallback when the lockfile has
//       no SDK yet.
//   fetch <sdk version> <out dir>
//       Downloads the SDK and the four platform packages with `npm pack`.
//       It checks each binary against the SDK's manifest.json and writes
//       <out dir>/<platform>/claude, <out dir>/manifest.json, and
//       <out dir>/sdk-version.
//   verify <out dir>
//       Checks every binary in the folder against its manifest.json again.
//   link-installed <node_modules> <out dir>
//       Replaces the binary of the SDK platform package that npm installed
//       with a link to the checked copy in <out dir>. The image then holds
//       one copy instead of two. It does nothing when no package is
//       installed or when the versions differ.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  copyFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SDK = '@anthropic-ai/claude-agent-sdk';
export const PLATFORMS = ['linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl'];

function fail(msg) {
  console.error(`claude-bins: ${msg}`);
  process.exit(1);
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

function lockedVersion(lockFile, fallback) {
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  const v = lock.packages?.[`node_modules/${SDK}`]?.version;
  return v || fallback;
}

/** Runs `npm pack <spec>` in dir and returns the tarball's path. */
function npmPack(spec, dir) {
  const out = execFileSync('npm', ['pack', spec, '--silent', '--pack-destination', dir], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const name = out.trim().split('\n').pop();
  if (!name) fail(`npm pack ${spec} printed no file name`);
  return path.join(dir, name);
}

function extract(tarball, member, dir) {
  execFileSync('tar', ['-xzf', tarball, '-C', dir, member], { stdio: 'inherit' });
  return path.join(dir, member);
}

async function checkBinary(file, entry, platform) {
  if (!entry) fail(`manifest.json has no entry for ${platform}`);
  const size = statSync(file).size;
  if (entry.size !== undefined && size !== entry.size) {
    fail(`${platform}: size ${size} differs from the manifest's ${entry.size}`);
  }
  const got = await sha256(file);
  if (got !== entry.checksum) fail(`${platform}: SHA-256 ${got} differs from the manifest's ${entry.checksum}`);
  return got;
}

async function fetch(version, outDir) {
  if (!/^\d+\.\d+\.\d+([-.][\w.]+)?$/.test(version)) fail(`"${version}" is not a version`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-bins-'));
  try {
    mkdirSync(outDir, { recursive: true });
    const sdkTgz = npmPack(`${SDK}@${version}`, tmp);
    const manifestFile = extract(sdkTgz, 'package/manifest.json', tmp);
    rmSync(sdkTgz);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    for (const platform of PLATFORMS) {
      const work = mkdtempSync(path.join(tmp, `${platform}-`));
      const tgz = npmPack(`${SDK}-${platform}@${version}`, work);
      const bin = extract(tgz, 'package/claude', work);
      // Drop each tarball at once. Each one is about 160 MB.
      rmSync(tgz);
      const sum = await checkBinary(bin, manifest.platforms?.[platform], platform);
      const dest = path.join(outDir, platform);
      mkdirSync(dest, { recursive: true });
      renameSync(bin, path.join(dest, 'claude'));
      chmodSync(path.join(dest, 'claude'), 0o755);
      rmSync(work, { recursive: true, force: true });
      console.log(`claude-bins: ${platform} ${sum} ok`);
    }
    copyFileSync(manifestFile, path.join(outDir, 'manifest.json'));
    writeFileSync(path.join(outDir, 'sdk-version'), `${version}\n`);
    console.log(`claude-bins: SDK ${version}, Claude Code ${manifest.version}, written to ${outDir}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function verify(outDir) {
  const manifest = JSON.parse(readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  for (const platform of PLATFORMS) {
    const file = path.join(outDir, platform, 'claude');
    if (!existsSync(file)) fail(`${file} is missing`);
    const sum = await checkBinary(file, manifest.platforms?.[platform], platform);
    console.log(`claude-bins: ${platform} ${sum} ok`);
  }
  const sdk = readFileSync(path.join(outDir, 'sdk-version'), 'utf8').trim();
  console.log(`claude-bins: all ${PLATFORMS.length} binaries match SDK ${sdk}, Claude Code ${manifest.version}`);
}

function linkInstalled(nodeModules, outDir) {
  const sdkFile = path.join(outDir, 'sdk-version');
  const want = existsSync(sdkFile) ? readFileSync(sdkFile, 'utf8').trim() : null;
  for (const platform of PLATFORMS) {
    const pkgDir = path.join(nodeModules, `${SDK}-${platform}`);
    const bin = path.join(pkgDir, 'claude');
    if (!existsSync(bin)) continue;
    const have = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version;
    if (have !== want) {
      console.log(`claude-bins: kept ${bin}, because its version ${have} differs from ${want}`);
      continue;
    }
    rmSync(bin);
    symlinkSync(path.join(outDir, platform, 'claude'), bin);
    console.log(`claude-bins: linked ${bin} to ${path.join(outDir, platform, 'claude')}`);
  }
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'version' && a && b) console.log(lockedVersion(a, b));
else if (cmd === 'fetch' && a && b) await fetch(a, b);
else if (cmd === 'verify' && a) await verify(a);
else if (cmd === 'link-installed' && a && b) linkInstalled(a, b);
else fail('usage: version <lock> <fallback> | fetch <version> <dir> | verify <dir> | link-installed <node_modules> <dir>');
