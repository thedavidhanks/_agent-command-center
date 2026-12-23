// Collects the text that describes a project (spec section 6.3, item 1).
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { listRecordFiles, readFirstPrompt } from '../claude-records.js';

export interface CollectInput {
  name: string;
  relPath: string;
  containerPath: string;
  /** Confirmed record folders for the project (spec section 6.2, item 4). */
  recordFolders: string[];
}

export interface CollectOptions {
  maxChars: number;
  recentConversations: number;
}

export interface CollectedText {
  text: string;
  /** The newest modified time of any collected file, in milliseconds. */
  newestMtimeMs: number;
  files: string[];
}

const MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'sfdx-project.json',
  'composer.json',
  'Cargo.toml',
  'go.mod',
  'Gemfile',
];

/** Section budgets, in characters. The total is capped at maxChars. */
const BUDGET = { claudeMd: 7000, readme: 6000, manifest: 2500, prompt: 500, listing: 1500 };

function readHead(file: string, maxBytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function readCapped(file: string, cap: number): { text: string; mtimeMs: number } | null {
  try {
    const st = statSync(file);
    if (!st.isFile()) return null;
    // Read only the head of the file, so a huge file costs no more than a small one.
    const raw = readHead(file, cap * 4 + 4).slice(0, cap + 1);
    const text = raw.length > cap ? `${raw.slice(0, cap)}\n[truncated]` : raw;
    return { text, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** Finds a file in a folder by name, ignoring case. */
function findEntry(dir: string, names: string[]): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const wanted of names) {
    const hit = entries.find((e) => e.toLowerCase() === wanted.toLowerCase());
    if (hit) return path.join(dir, hit);
  }
  return null;
}

/** Keeps the parts of package.json that say what the project is. */
function summarizePackageJson(text: string): string {
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const pick: Record<string, unknown> = {};
    for (const key of ['name', 'description', 'keywords']) if (pkg[key] !== undefined) pick[key] = pkg[key];
    for (const key of ['dependencies', 'devDependencies']) {
      const deps = pkg[key];
      if (deps && typeof deps === 'object') pick[key] = Object.keys(deps);
    }
    if (pkg.scripts && typeof pkg.scripts === 'object') pick.scripts = Object.keys(pkg.scripts);
    return JSON.stringify(pick, null, 1);
  } catch {
    return text;
  }
}

export function collectProjectText(input: CollectInput, opts: CollectOptions): CollectedText {
  const dir = input.containerPath;
  const sections: string[] = [`Folder name: ${input.name}`, `Path in workspace: ${input.relPath}`];
  const files: string[] = [];
  let newest = 0;

  const add = (label: string, file: string | null, cap: number, transform?: (t: string) => string) => {
    if (!file) return;
    const got = readCapped(file, transform ? cap * 4 : cap);
    if (!got || !got.text.trim()) return;
    files.push(file);
    newest = Math.max(newest, got.mtimeMs);
    const body = transform ? transform(got.text).slice(0, cap) : got.text;
    sections.push(`--- ${label} ---\n${body.trim()}`);
  };

  add('CLAUDE.md', findEntry(dir, ['CLAUDE.md']) ?? findEntry(path.join(dir, '.claude'), ['CLAUDE.md']), BUDGET.claudeMd);
  add('README', findEntry(dir, ['README.md', 'README', 'README.txt', 'README.rst']), BUDGET.readme);
  const manifest = findEntry(dir, MANIFESTS);
  if (manifest) {
    const isPkg = path.basename(manifest).toLowerCase() === 'package.json';
    add(path.basename(manifest), manifest, BUDGET.manifest, isPkg ? summarizePackageJson : undefined);
  }

  // The top-level names help when a folder has no README. They don't count
  // toward the modified-time rule, because they are not a collected file.
  try {
    const names = readdirSync(dir)
      .filter((n) => !n.startsWith('.') && n !== 'node_modules')
      .slice(0, 80)
      .join(', ');
    if (names) sections.push(`--- Top-level entries ---\n${names.slice(0, BUDGET.listing)}`);
  } catch {
    // The folder can't be listed.
  }

  const records = input.recordFolders
    .flatMap((folder) => listRecordFiles(folder))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, opts.recentConversations);
  const prompts: string[] = [];
  for (const rec of records) {
    const prompt = readFirstPrompt(rec.path);
    newest = Math.max(newest, rec.mtimeMs);
    files.push(rec.path);
    if (prompt) prompts.push(`- ${prompt.slice(0, BUDGET.prompt)}`);
  }
  if (prompts.length > 0) sections.push(`--- First prompts of recent conversations ---\n${prompts.join('\n')}`);

  let text = sections.join('\n\n');
  if (text.length > opts.maxChars) text = `${text.slice(0, opts.maxChars)}\n[truncated]`;
  return { text, newestMtimeMs: newest, files };
}
