import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RecordFolderIndex } from '../src/server/claude-records.js';
import { discoverProjects, readOriginRemote, sanitizeRemote } from '../src/server/discovery.js';
import { PathTranslator } from '../src/server/paths.js';
import { buildStandardWorkspace, makeFixture, type Fixture } from './helpers/fixture.js';
import path from 'node:path';

describe('discoverProjects', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
    buildStandardWorkspace(f);
  });
  afterEach(() => f.cleanup());

  const run = async () =>
    discoverProjects({
      workspaceDir: f.workspace,
      accRepoDir: path.join(f.workspace, '_agent-command-center'),
      translator: new PathTranslator(f.workspace, f.config.hostWorkspaceDir),
      records: new RecordFolderIndex(f.records),
    });

  it('finds the expected projects and skips the rest', async () => {
    const found = await run();
    expect(found.map((p) => `${p.relPath}:${p.kind}`).sort()).toEqual([
      '_agent-command-center/projects/made:created',
      '_agent-command-center:repo',
      'alpha:repo',
      'claude-convos/meal-planner:repo',
      'claude-convos/travel-assistant:topic',
      'claude-convos:repo',
      'deep/a/b:repo',
    ]);
  });

  it('records nesting, dev containers, git, and host paths', async () => {
    const byRel = new Map((await run()).map((p) => [p.relPath, p]));
    const alpha = byRel.get('alpha')!;
    expect(alpha.hasDevcontainer).toBe(true);
    expect(alpha.hasGit).toBe(true);
    expect(alpha.gitRemote).toBe('https://github.com/thedavidhanks/alpha.git');
    expect(alpha.hostPath).toBe('c:\\Users\\dave_\\workspace\\alpha');
    expect(alpha.parentRelPath).toBeNull();

    const travel = byRel.get('claude-convos/travel-assistant')!;
    expect(travel.parentRelPath).toBe('claude-convos');
    expect(travel.recordFolders).toHaveLength(1);
    expect(byRel.get('claude-convos/meal-planner')!.parentRelPath).toBe('claude-convos');
    expect(byRel.get('_agent-command-center/projects/made')!.parentRelPath).toBe('_agent-command-center');
  });

  it('finds no topic projects when HOST_WORKSPACE_DIR is unset', async () => {
    const found = await discoverProjects({
      workspaceDir: f.workspace,
      accRepoDir: path.join(f.workspace, '_agent-command-center'),
      translator: new PathTranslator(f.workspace, null),
      records: new RecordFolderIndex(f.records),
    });
    expect(found.some((p) => p.kind === 'topic')).toBe(false);
  });

  it('ignores records whose cwd names another folder', async () => {
    f.write('claude-convos/other_x/notes.md', 'x');
    f.record('c--Users-dave--workspace-claude-convos-other-x', 'b.jsonl', 'c:\\Users\\dave_\\workspace\\claude-convos\\other-x');
    expect((await run()).some((p) => p.relPath === 'claude-convos/other_x')).toBe(false);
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
