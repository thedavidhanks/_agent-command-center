import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { RecordFolderIndex } from '../src/server/claude-records.js';
import { PathTranslator } from '../src/server/paths.js';
import {
  inspectProjectFolder,
  isCreatedProjectFolder,
  readOriginRemote,
  resolveWorkspacePath,
  sanitizeRemote,
  type ResolvedPath,
} from '../src/server/project-folder.js';
import { buildStandardWorkspace, HOST_ROOT, makeFixture, type Fixture } from './helpers/fixture.js';

describe('inspectProjectFolder', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
    buildStandardWorkspace(f);
  });
  afterEach(() => f.cleanup());

  const accRepoDir = () => path.join(f.workspace, '_agent-command-center');
  const inspect = (rel: string, hostWorkspaceDir: string | null = f.config.hostWorkspaceDir) =>
    inspectProjectFolder(path.posix.join(f.workspace, rel), {
      translator: new PathTranslator(f.workspace, hostWorkspaceDir),
      records: new RecordFolderIndex(f.records),
      accRepoDir: accRepoDir(),
    });

  it('reads the kind of each folder', () => {
    const kinds = ['alpha', 'claude-convos', 'claude-convos/meal-planner', 'claude-convos/travel-assistant', '_agent-command-center', '_agent-command-center/projects/made', 'deep/a/b'].map(
      (rel) => `${rel}:${inspect(rel).kind}`,
    );
    expect(kinds).toEqual([
      'alpha:repo',
      'claude-convos:repo',
      'claude-convos/meal-planner:repo',
      'claude-convos/travel-assistant:topic',
      '_agent-command-center:repo',
      '_agent-command-center/projects/made:created',
      'deep/a/b:repo',
    ]);
  });

  it('reads the dev container, git, a clean remote, and the host path', () => {
    const alpha = inspect('alpha');
    expect(alpha.relPath).toBe('alpha');
    expect(alpha.name).toBe('alpha');
    expect(alpha.containerPath).toBe(path.posix.join(f.workspace, 'alpha'));
    expect(alpha.hasClaudeFiles).toBe(true);
    expect(alpha.hasDevcontainer).toBe(true);
    expect(alpha.hasGit).toBe(true);
    expect(alpha.gitRemote).toBe('https://github.com/octo-personal/alpha.git');
    expect(alpha.gitRemote).not.toContain('secret');
    expect(alpha.hostPath).toBe(`${HOST_ROOT}\\alpha`);
  });

  it('needs devcontainer.json, not only a .devcontainer folder', () => {
    f.write('bare/CLAUDE.md', '# Bare');
    mkdirSync(path.join(f.workspace, 'bare', '.devcontainer'));
    expect(inspect('bare').hasDevcontainer).toBe(false);
  });

  it('calls a folder with no Claude files and no git a topic, and finds its records', () => {
    const travel = inspect('claude-convos/travel-assistant');
    expect(travel.kind).toBe('topic');
    expect(travel.hasClaudeFiles).toBe(false);
    expect(travel.hasGit).toBe(false);
    expect(travel.gitRemote).toBeNull();
    expect(travel.recordFolders).toHaveLength(1);
    expect(inspect('claude-convos/no-records').kind).toBe('topic');
    expect(inspect('claude-convos/no-records').recordFolders).toEqual([]);
  });

  it('counts a git folder without Claude files as a repo', () => {
    f.write('plain/.git/config', '[core]\n\tbare = false\n');
    const plain = inspect('plain');
    expect(plain.kind).toBe('repo');
    expect(plain.hasGit).toBe(true);
    expect(plain.gitRemote).toBeNull();
  });

  it('calls only a direct child of ACC projects/ folder a created project', () => {
    f.write('_agent-command-center/projects/made/inner/CLAUDE.md', '# inner');
    expect(inspect('_agent-command-center/projects/made').kind).toBe('created');
    expect(inspect('_agent-command-center/projects/made/inner').kind).toBe('repo');
    expect(isCreatedProjectFolder(path.posix.join(accRepoDir(), 'projects', 'x'), accRepoDir())).toBe(true);
    expect(isCreatedProjectFolder(path.posix.join(f.workspace, 'projects', 'x'), accRepoDir())).toBe(false);
  });

  it('has no host path and no records when HOST_WORKSPACE_DIR is unset', () => {
    const travel = inspect('claude-convos/travel-assistant', null);
    expect(travel.hostPath).toBeNull();
    expect(travel.recordFolders).toEqual([]);
  });

  it('ignores records whose cwd names another folder', () => {
    f.write('claude-convos/other_x/notes.md', 'x');
    f.record('c--Users-dave--workspace-claude-convos-other-x', 'b.jsonl', `${HOST_ROOT}\\claude-convos\\other-x`);
    expect(inspect('claude-convos/other_x').recordFolders).toEqual([]);
  });

  it('refuses the workspace root and a folder outside the workspace', () => {
    const opts = { translator: new PathTranslator(f.workspace, null), records: new RecordFolderIndex(f.records), accRepoDir: accRepoDir() };
    expect(() => inspectProjectFolder(f.workspace, opts)).toThrow(/not inside the workspace/);
    expect(() => inspectProjectFolder(f.root, opts)).toThrow(/not inside the workspace/);
  });
});

describe('resolveWorkspacePath', () => {
  let f: Fixture;
  let translator: PathTranslator;
  beforeEach(() => {
    f = makeFixture();
    buildStandardWorkspace(f);
    translator = new PathTranslator(f.workspace, f.config.hostWorkspaceDir);
  });
  afterEach(() => f.cleanup());

  const add = (input: string, t: PathTranslator = translator) => resolveWorkspacePath(input, { translator: t, mustExist: true });
  const cloneTo = (input: string) => resolveWorkspacePath(input, { translator, mustExist: false });
  const ok = (r: ResolvedPath) => {
    if (!r.ok) throw new Error(`Expected success, got: ${r.problem}`);
    return r;
  };
  const problem = (r: ResolvedPath) => {
    if (r.ok) throw new Error(`Expected a refusal, got ${r.containerPath}`);
    return r.problem;
  };
  const alphaPath = () => path.posix.join(f.workspace, 'alpha');

  it('accepts a path under the workspace mount', () => {
    expect(ok(add(alphaPath()))).toEqual({ ok: true, containerPath: alphaPath(), relPath: 'alpha' });
    expect(ok(add(`${alphaPath()}/`)).relPath).toBe('alpha');
  });

  it('accepts a Windows host path under HOST_WORKSPACE_DIR', () => {
    expect(ok(add(`${HOST_ROOT}\\alpha`))).toEqual({ ok: true, containerPath: alphaPath(), relPath: 'alpha' });
    expect(ok(add(`${HOST_ROOT}\\claude-convos\\meal-planner`)).relPath).toBe('claude-convos/meal-planner');
  });

  it('refuses a Windows host path outside HOST_WORKSPACE_DIR', () => {
    expect(problem(add('c:\\Users\\dave_\\Documents\\alpha'))).toMatch(/outside the workspace/);
  });

  it('refuses a Windows host path when HOST_WORKSPACE_DIR is unset', () => {
    expect(problem(add(`${HOST_ROOT}\\alpha`, new PathTranslator(f.workspace, null)))).toMatch(/HOST_WORKSPACE_DIR/);
  });

  it('counts a relative path from the workspace', () => {
    expect(ok(add('alpha'))).toEqual({ ok: true, containerPath: alphaPath(), relPath: 'alpha' });
    expect(ok(add('./claude-convos/meal-planner')).relPath).toBe('claude-convos/meal-planner');
  });

  it('refuses ".." anywhere in the path', () => {
    expect(problem(add('alpha/../claude-convos'))).toMatch(/\.\./);
    expect(problem(add(`${f.workspace}/../workspace/alpha`))).toMatch(/\.\./);
    expect(problem(add(`${HOST_ROOT}\\..\\alpha`))).toMatch(/\.\./);
  });

  it('refuses an absolute path outside the workspace', () => {
    mkdirSync(path.join(f.root, 'outside'));
    expect(problem(add(path.join(f.root, 'outside')))).toMatch(/outside the workspace/);
  });

  it('refuses a link that leads outside the workspace', () => {
    mkdirSync(path.join(f.root, 'outside'));
    symlinkSync(path.join(f.root, 'outside'), path.join(f.workspace, 'escape'));
    expect(problem(add('escape'))).toMatch(/link that leads outside/);
  });

  it('resolves a link inside the workspace to its real folder', () => {
    symlinkSync(alphaPath(), path.join(f.workspace, 'alias'));
    expect(ok(add('alias'))).toEqual({ ok: true, containerPath: alphaPath(), relPath: 'alpha' });
  });

  it('refuses a missing folder and a file', () => {
    expect(problem(add('nope'))).toMatch(/does not exist/);
    expect(problem(add('alpha/CLAUDE.md'))).toMatch(/is a file/);
  });

  it('refuses the workspace root', () => {
    expect(problem(add(f.workspace))).toMatch(/whole workspace/);
    expect(problem(add('.'))).toMatch(/whole workspace/);
    expect(problem(add(HOST_ROOT))).toMatch(/whole workspace/);
  });

  it('refuses a .git folder and a task worktree', () => {
    expect(problem(add('alpha/.git'))).toMatch(/\.git/);
    expect(problem(add('alpha/.claude/worktrees/issue-1'))).toMatch(/worktree/);
  });

  it('refuses empty input and control characters', () => {
    expect(problem(add('   '))).toMatch(/Type the folder path/);
    expect(problem(add('alpha\u0000'))).toMatch(/control character/);
  });

  describe('for a clone target', () => {
    it('accepts a folder that does not exist yet', () => {
      expect(ok(cloneTo('fresh-clone'))).toEqual({ ok: true, containerPath: path.posix.join(f.workspace, 'fresh-clone'), relPath: 'fresh-clone' });
      expect(ok(cloneTo(`${HOST_ROOT}\\group\\fresh-clone`)).relPath).toBe('group/fresh-clone');
    });

    it('refuses an existing path', () => {
      expect(problem(cloneTo('alpha'))).toMatch(/already exists/);
      expect(problem(cloneTo('alpha/CLAUDE.md'))).toMatch(/already exists/);
    });

    it('refuses a new folder under a link that leads outside', () => {
      mkdirSync(path.join(f.root, 'outside'));
      symlinkSync(path.join(f.root, 'outside'), path.join(f.workspace, 'escape'));
      expect(problem(cloneTo('escape/new-one'))).toMatch(/link that leads outside/);
    });

    it('refuses the forbidden folders and ".."', () => {
      expect(problem(cloneTo('alpha/.claude/worktrees/new-one'))).toMatch(/worktree/);
      expect(problem(cloneTo('../new-one'))).toMatch(/\.\./);
    });
  });
});

describe('remotes', () => {
  it('strips credentials from URLs and leaves scp-style remotes alone', () => {
    expect(sanitizeRemote('https://x-access-token:abc@github.com/o/r.git')).toBe('https://github.com/o/r.git');
    expect(sanitizeRemote('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
  });

  it('returns null without a .git/config', () => {
    expect(readOriginRemote('/nonexistent-acc-test')).toBeNull();
  });
});
