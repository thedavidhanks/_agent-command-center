// Builds a fake workspace and a fake host records folder in a temp dir.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../src/server/config.js';
import { loadConfig } from '../../src/server/config.js';

export const HOST_ROOT = 'c:\\Users\\dave_\\workspace';

export interface Fixture {
  root: string;
  workspace: string;
  records: string;
  dataDir: string;
  config: Config;
  write(rel: string, content?: string): string;
  record(folderName: string, file: string, cwd: string | null, firstPrompt?: string): string;
  touch(file: string, when: Date): void;
  cleanup(): void;
}

export function makeFixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
  const workspace = path.join(root, 'workspace');
  const records = path.join(root, 'claude-projects');
  const dataDir = path.join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(records, { recursive: true });

  const write = (rel: string, content = '') => {
    const p = path.join(workspace, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
    return p;
  };

  const record = (folderName: string, file: string, cwd: string | null, firstPrompt = 'hello') => {
    const dir = path.join(records, folderName);
    mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ type: 'queue-operation' }),
      JSON.stringify({ type: 'user', ...(cwd ? { cwd } : {}), message: { role: 'user', content: [{ type: 'text', text: firstPrompt }] } }),
    ];
    const p = path.join(dir, file);
    writeFileSync(p, lines.join('\n') + '\n');
    return p;
  };

  const config = loadConfig({
    ACC_INSTANCE: 'dev',
    ACC_DATA_DIR: dataDir,
    ACC_WORKSPACE_DIR: workspace,
    ACC_HOST_CLAUDE_PROJECTS: records,
    // Tests never read the real claude-code-config volume (milestone M11).
    ACC_CLAUDE_CONFIG_PROJECTS: path.join(root, 'claude-config-projects'),
    HOST_WORKSPACE_DIR: `${HOST_ROOT}\\_agent-command-center/..`,
    ACC_WEB_DIST_DIR: path.join(root, 'no-web'),
  });

  return {
    root,
    workspace,
    records,
    dataDir,
    config,
    write,
    record,
    touch: (file, when) => utimesSync(file, when, when),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * A small workspace that covers the folder rules. Since milestone M19 a test
 * adds the folders that it needs with addProjects() in add-projects.ts.
 *   1. alpha is a repo project with CLAUDE.md and a dev container.
 *   2. claude-convos is a repo project with a nested repo project and a topic project.
 *   3. claude-convos/no-records has no Claude files and no records, so STANDARD_PROJECTS leaves it out.
 *   4. node_modules, .venv, _DEL_ folders, and .claude/worktrees are folders that no test adds.
 *   5. _agent-command-center/projects/made holds a created project.
 *   6. deep/a/b/c sits deeper than any added project.
 */
export function buildStandardWorkspace(f: Fixture): void {
  f.write('alpha/CLAUDE.md', '# Alpha\nA tool that tracks climbing routes.');
  f.write('alpha/.devcontainer/devcontainer.json', '{}');
  f.write('alpha/.git/config', '[remote "origin"]\n\turl = https://user:secret@github.com/octo-personal/alpha.git\n');
  f.write('alpha/.claude/worktrees/issue-1/CLAUDE.md', '# copy');
  f.write('alpha/node_modules/pkg/CLAUDE.md', '# not a project');

  f.write('claude-convos/CLAUDE.md', '# Conversations');
  f.write('claude-convos/meal-planner/.claude/settings.json', '{}');
  f.write('claude-convos/travel-assistant/notes.md', 'Trip notes');
  f.write('claude-convos/no-records/notes.md', 'nothing');
  f.record(
    'c--Users-dave--workspace-claude-convos-travel-assistant',
    'a.jsonl',
    `${HOST_ROOT}\\claude-convos\\travel-assistant`,
    'find me cheap flights to Chicago',
  );

  f.write('_DEL_old/CLAUDE.md', '# deleted');
  f.write('.venv/CLAUDE.md', '# venv');

  f.write('_agent-command-center/CLAUDE.md', '# ACC');
  f.write('_agent-command-center/projects/made/CLAUDE.md', '# Made by ACC');

  f.write('deep/a/b/CLAUDE.md', '# depth three');
  f.write('deep/a/b/c/CLAUDE.md', '# depth four');
}
