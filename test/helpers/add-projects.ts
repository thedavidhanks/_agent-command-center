// Adds fixture folders as projects, the way Dave adds them since milestone
// M19. ACC never scans the workspace, so every test names its projects.
import path from 'node:path';
import { remoteOwner } from '../../src/server/accounts/remote.js';
import type { NewAccount } from '../../src/server/accounts/store.js';
import type { Project } from '../../src/shared/types.js';
import { RecordFolderIndex } from '../../src/server/claude-records.js';
import type { Config } from '../../src/server/config.js';
import type { PathTranslator } from '../../src/server/paths.js';
import { inspectProjectFolder } from '../../src/server/project-folder.js';
import type { Db } from '../../src/server/db/index.js';
import type { ProjectsStore } from '../../src/server/projects-store.js';
import type { Indexer } from '../../src/server/indexing/indexer.js';
import { PERSONAL, seedAccounts, WORK } from './accounts.js';

/**
 * The owners of the fixture's invented remotes, and the GitHub account from
 * accounts.ts that each one gets. `alpha`'s remote in fixture.ts uses
 * `octo-personal`, so tests that add it get the account "personal".
 */
const TEST_OWNERS: Record<string, NewAccount> = { 'octo-personal': PERSONAL, 'octo-work': WORK, octoworks: WORK };

/** The folders that the standard fixture workspace holds as projects. */
export const STANDARD_PROJECTS = [
  'alpha',
  'sample-notes',
  'sample-notes/chore-planner',
  'sample-notes/trip-assistant',
  '_agent-command-center',
  '_agent-command-center/projects/made',
  'deep/a/b',
];

interface Ctx {
  config: Config;
  store: ProjectsStore;
  translator: PathTranslator;
  db: Db;
  indexer: Indexer;
}

/**
 * Registers each folder, parent first. Without an account, the account comes
 * from the git remote's owner, and it is added when the database lacks it. Runs the indexer once
 * afterwards unless `index` is false.
 */
export async function addProjects(
  ctx: Ctx,
  relPaths: string[],
  opts: { account?: NewAccount | null; index?: boolean } = {},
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
    const account = opts.account === undefined ? (TEST_OWNERS[remoteOwner(facts.gitRemote) ?? ''] ?? null) : opts.account;
    if (account) seedAccounts(ctx, account);
    added.push(ctx.store.addProject(facts, { vcAccountId: account?.id ?? null, asanaAccountId: null }));
  }
  if (opts.index !== false) await ctx.indexer.run('test');
  return added;
}
