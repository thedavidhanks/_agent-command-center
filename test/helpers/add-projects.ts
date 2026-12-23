// Adds fixture folders as projects, the way Dave adds them since milestone
// M19. ACC never scans the workspace, so every test names its projects.
import path from 'node:path';
import type { Account, Project } from '../../src/shared/types.js';
import { RecordFolderIndex } from '../../src/server/claude-records.js';
import type { Config } from '../../src/server/config.js';
import type { PathTranslator } from '../../src/server/paths.js';
import { inspectProjectFolder } from '../../src/server/project-folder.js';
import { inferAccount, type ProjectsStore } from '../../src/server/projects-store.js';
import type { Settings } from '../../src/server/settings.js';
import type { Indexer } from '../../src/server/indexing/indexer.js';

/**
 * The owner map for the fixture's synthetic remotes (milestone M23: the real
 * `accounts.ownerMap` default is empty, because the repo ships no real
 * owner). `alpha`'s remote in fixture.ts uses `octo-personal`, so tests that
 * add it without an explicit account still infer "personal".
 */
const TEST_OWNER_MAP: Record<string, 'personal' | 'work'> = { 'octo-personal': 'personal', 'octo-work': 'work', octoworks: 'work' };

/** The folders that the standard fixture workspace holds as projects. */
export const STANDARD_PROJECTS = [
  'alpha',
  'claude-convos',
  'claude-convos/meal-planner',
  'claude-convos/travel-assistant',
  '_agent-command-center',
  '_agent-command-center/projects/made',
  'deep/a/b',
];

interface Ctx {
  config: Config;
  store: ProjectsStore;
  translator: PathTranslator;
  settings: Settings;
  indexer: Indexer;
}

/**
 * Registers each folder, parent first. Without an account, the account comes
 * from the git remote's owner, as before milestone M19. Runs the indexer once
 * afterwards unless `index` is false.
 */
export async function addProjects(
  ctx: Ctx,
  relPaths: string[],
  opts: { account?: Account; index?: boolean } = {},
): Promise<Project[]> {
  const records = new RecordFolderIndex(ctx.config.hostClaudeProjectsDir);
  const sorted = [...relPaths].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const added: Project[] = [];
  for (const rel of sorted) {
    const facts = inspectProjectFolder(path.posix.join(ctx.config.workspaceDir, rel), {
      translator: ctx.translator,
      records,
      accRepoDir: ctx.config.accRepoDir,
    });
    const account = opts.account ?? inferAccount(facts.gitRemote, { ...TEST_OWNER_MAP, ...ctx.settings.get('accounts.ownerMap') });
    added.push(ctx.store.addProject(facts, account));
  }
  if (opts.index !== false) await ctx.indexer.run('test');
  return added;
}
