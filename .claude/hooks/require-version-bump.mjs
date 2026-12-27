// A Claude Code PreToolUse hook for the Bash tool. It refuses a merge into
// main unless the merged branch raises the version in package.json by one
// semantic versioning step (semver.org) and package-lock.json holds the same
// version. CLAUDE.md says which step fits which change. The hook cannot judge
// that choice. .claude/settings.json installs it.
//
// It checks `git merge`, `git pull <remote> <branch>`, and `gh pr merge`. It
// reads the repo as it is before the command runs, so a bump and a merge in
// one command are refused. Merging main into a branch, and updating main from
// its own remote copy, need no bump.
//
// Exit code 2 blocks the call and shows stderr to the agent.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BASE = 'main';
const HOW = `On the branch, run "npm version <patch|minor|major> --no-git-tag-version": patch for a fix, minor for a new feature, major for a breaking change (CLAUDE.md, "Versions"). Commit package.json and package-lock.json, and then merge in a separate command.`;

class Refusal extends Error {}

function run(program, args, cwd) {
  try {
    return execFileSync(program, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 }).trim();
  } catch {
    return null;
  }
}

/** Splits a shell command into simple commands, each a list of words. Quoted text stays inside its word. */
function parse(text) {
  // A here-document's body is data, such as a commit message.
  const src = text.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|\)|$)/g, '$3').replace(/\\\n/g, ' ');
  const commands = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end === -1 ? src.length : end;
      word = (word ?? '') + src.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      word ??= '';
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '\\') i++;
        word += src[i] ?? '';
      }
    } else if (c === '\\') {
      word = (word ?? '') + (src[++i] ?? '');
    } else if (c === '#' && word === null) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (';&|()\n`'.includes(c)) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  return commands;
}

/** The arguments that are not options. `valued` lists the options whose value is the next word. */
function operands(args, valued) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) i++;
    else if (!args[i].startsWith('-') && !/^\d*[<>]/.test(args[i])) out.push(args[i]);
  }
  return out;
}

function versionAt(ref, cwd) {
  try {
    return JSON.parse(run('git', ['show', `${ref}:package.json`], cwd)).version ?? null;
  } catch {
    return null;
  }
}

/** The versions that may follow `current`: one step up, with every lower part reset to 0. */
function nextVersions(current) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(current ?? '');
  if (!m) throw new Refusal(`The version on ${BASE} is "${current}", which is not MAJOR.MINOR.PATCH. Ask Dave how to correct it.`);
  const [major, minor, patch] = m.slice(1).map(Number);
  return [`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
}

function checkRef(ref, base, cwd) {
  if (!run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)) {
    throw new Refusal(`ACC cannot check the version on "${ref}", because git does not find that commit here. Fetch it first, and name the branch literally.`);
  }
  // Already merged, so there is nothing to version.
  if (run('git', ['merge-base', '--is-ancestor', ref, base], cwd) !== null) return;
  const current = versionAt(base, cwd);
  const next = versionAt(ref, cwd);
  const [patch, minor, major] = nextVersions(current);
  if (![patch, minor, major].includes(next)) {
    throw new Refusal(`A merge into ${BASE} must raise the version by one semantic versioning step. ${BASE} is at ${current}, and "${ref}" is at ${next}. The next version must be ${patch} (patch), ${minor} (minor), or ${major} (major). If ${BASE} moved on, merge ${BASE} into the branch and set the version again. ${HOW}`);
  }
  let lock = null;
  try {
    lock = JSON.parse(run('git', ['show', `${ref}:package-lock.json`], cwd));
  } catch {
    // The check below reports it.
  }
  if (lock?.version !== next || lock?.packages?.['']?.version !== next) {
    throw new Refusal(`package.json on "${ref}" is at ${next}, but package-lock.json does not match. Run "npm install --package-lock-only", commit it, and then merge.`);
  }
}

function checkCommand(text, startDir) {
  let cwd = startDir;
  // The branch that an earlier part of this command switches to, by folder.
  const switched = new Map();

  for (const all of parse(text)) {
    let words = all;
    while (words.length && (/^\w+=/.test(words[0]) || ['env', 'command', 'time', 'then', 'do', 'else', 'if', '!', '{'].includes(words[0]))) words = words.slice(1);
    const program = path.basename(words[0] ?? '');
    let args = words.slice(1);

    if (program === 'cd') {
      cwd = path.resolve(cwd, args[0] ?? '.');
    } else if (['bash', 'sh', 'zsh'].includes(program)) {
      const c = args.findIndex((a) => /^-\w*c$/.test(a));
      if (c !== -1) checkCommand(args[c + 1] ?? '', cwd);
    } else if (program === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
      const [pr] = operands(args.slice(2), ['-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit', '-R', '--repo']);
      const out = run('gh', ['pr', 'view', ...(pr ? [pr] : []), '--json', 'baseRefName,headRefOid'], cwd);
      if (!out) throw new Refusal('ACC cannot read this pull request with gh, so it cannot check the version.');
      const { baseRefName, headRefOid } = JSON.parse(out);
      if (baseRefName === BASE) checkRef(headRefOid, `origin/${BASE}`, cwd);
    } else if (program === 'git') {
      let dir = cwd;
      while (args[0]?.startsWith('-')) {
        if (args[0] === '-C') dir = path.resolve(dir, args[1] ?? '.');
        args = args.slice(['-C', '-c', '--git-dir', '--work-tree'].includes(args[0]) ? 2 : 1);
      }
      const [sub, ...rest] = args;
      if ((sub === 'checkout' || sub === 'switch') && !rest.includes('--')) {
        const target = operands(rest, [])[0];
        if (target) switched.set(dir, target);
        continue;
      }
      if (sub !== 'merge' && sub !== 'pull') continue;
      if ((switched.get(dir) ?? run('git', ['symbolic-ref', '--short', 'HEAD'], dir)) !== BASE) continue;
      if (rest.some((a) => ['--abort', '--continue', '--quit'].includes(a))) continue;

      const names = operands(rest, ['-m', '-F', '--file', '-s', '--strategy', '-X', '--strategy-option', '--into-name']);
      const refs = sub === 'merge' ? names : names.slice(1).map((b) => `${names[0]}/${b.split(':')[0]}`);
      const remotes = (run('git', ['remote'], dir) ?? '').split('\n').filter(Boolean);
      const own = [BASE, ...remotes.map((r) => `${r}/${BASE}`)];
      for (const ref of refs) if (!own.includes(ref)) checkRef(ref, BASE, dir);
    }
  }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input.tool_input?.command ?? '';
  if (/\b(merge|pull)\b/.test(command)) checkCommand(command, input.cwd ?? process.cwd());
} catch (e) {
  // An unexpected fault also blocks, so a broken hook cannot let a merge through.
  console.error(e instanceof Refusal ? e.message : `The version check failed: ${e.message}. See .claude/hooks/require-version-bump.mjs.`);
  process.exit(2);
}
