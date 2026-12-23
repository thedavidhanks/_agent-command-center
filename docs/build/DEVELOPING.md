# Developing Agent Command Center

This file lists the real commands for building, testing, and running ACC.
The design spec in `docs/superpowers/specs/2026-12-22-agent-command-center-design.md`
remains the source of truth for what ACC does.

## Node version

ACC needs Node 22 (spec section 9).
The dev container may put a newer Node first on `PATH`.
Run this line in every shell before `node` or `npm`:

```sh
export PATH=/usr/local/share/nvm/versions/node/v22.24.0/bin:$PATH
```

## Commands

1. `npm install` installs the pinned dependencies.
2. `npm run dev` starts the server with `tsx watch` and starts Vite on port 5173.
   Open `http://127.0.0.1:5173`. Vite proxies `/api` and `/ws` to the server.
3. `npm run build` builds the front end into `dist/web` and the server into `dist/node`.
4. `npm start` runs the built server. It serves the API and the built front end on one port.
5. `npm test` runs the Vitest suite once.
6. `npm run typecheck` checks the server, the tests, and the front end with `tsc`.
7. `ACC_LIVE=1 npx vitest run test/live-index.test.ts` runs the live indexing test.
   This test calls Claude Haiku on Vertex once for each discovered project.
   It reads the real workspace and writes only to a temp database.

The first start can take several seconds.
The workspace sits on a bind mount from the host, so loading `node_modules` is slow.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ACC_INSTANCE` | `dev` | `daily` uses port 4317. `dev` uses port 4318 (spec section 6.17). |
| `ACC_PORT` | by instance | Overrides the port. The host is always `127.0.0.1`. |
| `ACC_DATA_DIR` | `/home/vscode/.local/share/agent-command-center` | Folder for the SQLite file `acc-<instance>.db`. |
| `ACC_WORKSPACE_DIR` | `/workspace` | The workspace as the app container sees it. |
| `ACC_REPO_DIR` | `<workspace>/_agent-command-center` | ACC's own repo. Its `projects/` folder holds created projects. |
| `ACC_HOST_CLAUDE_PROJECTS` | `/host/claude-projects` | The host's `~/.claude/projects`, mounted read-only. |
| `HOST_WORKSPACE_DIR` | none | Host path of the workspace. The app normalizes a trailing `/..`. |
| `HOST_USERPROFILE` | none | Host home folder. Later milestones use it. |
| `ANTHROPIC_VERTEX_PROJECT_ID` | none | Vertex project for the indexer. Without it, indexing records an error and search uses names only. |
| `CLOUD_ML_REGION` | `global` | Vertex region. |
| `ACC_WEB_DIST_DIR` | `dist/web` | Folder of the built front end. |

Tests never use the real data folder.
Each test builds its own temp folder under the system temp folder.

## Layout

1. `src/server/` holds the server.
   1. `main.ts` starts the server.
   2. `context.ts` wires the services together. Add a new service here.
   3. `app.ts` builds the Fastify app. Each feature adds a route plugin in `routes/`.
   4. `config.ts` reads the environment.
   5. `paths.ts` translates paths between the container and the host (spec sections 6.5 and 7.4).
   6. `claude-records.ts` reads the host's conversation records (spec section 6.2, item 4).
   7. `discovery.ts` walks the workspace (spec section 6.2).
   8. `indexing/` collects project text, calls Haiku, and runs the indexer (spec section 6.3).
   9. `projects-store.ts` reads and writes projects and the FTS5 index.
   10. `settings.ts` holds settings with defaults, including the model IDs.
   11. `security.ts` rejects requests whose Host or Origin header is not local.
   12. `db/` opens SQLite and runs migrations.
   13. `git/` runs git against the mounted project folders (spec section 6.13).
   14. `tasks/` holds the task service, the task store, branch name proposals,
       the GitHub issue source, and the runtime git probe (spec section 6.13).
2. `src/shared/` holds types that the server and the browser share.
   `events.ts` defines the event bus. A module adds events by augmenting `ServerEventMap`.
   `tasks.ts` defines the task, git, and worktree types and adds the task events.
3. `src/web/` holds the React front end.
   1. `router.tsx` is a minimal History API router. `Routes.tsx` picks the page.
   2. `ProjectPage.tsx` serves `/projects/:id`. `TaskPage.tsx` serves `/tasks/:id`.
4. `test/` holds the Vitest tests. `test/helpers/` builds fake workspaces and a fake describer.
   `test/helpers/git-fixture.ts` builds git repos in the temp folder with a private git config.

## Database migrations

1. Migrations live in `src/server/db/migrations/` and are named `NNN_name.sql`.
2. The runner applies them in numeric order. Each one runs in its own transaction.
3. The `schema_migrations` table records each applied migration.
4. Never edit a migration that has shipped. Add a new one with the next number.
5. `001_core.sql` creates the core tables from spec section 6.18.
   `005_tasks.sql` adds task columns for the work mode, worktree, links, and runtime git version.
   Later milestones add catalog items, permission bundles, warning signs,
   findings, applied changes, agent suggestions, and trials.

## Model IDs on Vertex

These IDs were tried against project `rice-tti-pocs` in region `global` on 2026-12-23.

1. `claude-haiku-4-5` works. It is the indexer's default.
2. `claude-haiku-5-5`, `claude-haiku-5`, `claude-haiku-5-0`, `claude-haiku-4-6`, and `claude-haiku-4-8` return 404.
3. `claude-sonnet-5` works.
4. `claude-opus-5-5` works.

The settings table stores the IDs under `models.haiku`, `models.sonnet`, and `models.opus`.

## API

1. `GET /api/health` returns the instance and version.
2. `GET /api/projects` lists projects that discovery still finds.
3. `GET /api/projects/:id` returns one project.
4. `PATCH /api/projects/:id` edits `description`, `keywords`, `descriptionLocked`, or `account`.
   An edit to the description or keywords locks them against the indexer (spec section 6.3, item 5).
5. `GET /api/search?q=` searches with FTS5 and ranks by bm25.
   Every word must match first. If nothing matches every word, any word may match.
   Each word also matches as a prefix.
6. `GET /api/index` returns the indexer's status.
7. `POST /api/index` starts an index run. Add `?force=1` to describe every unlocked project again.
8. `GET /ws` is a WebSocket. It sends every event from the event bus as JSON.

### Tasks, branches, and files (spec section 6.13)

1. `GET /api/projects/:id/tasks` lists the project's tasks.
2. `POST /api/projects/:id/tasks/preview` returns what the start button will do.
   The body holds `name`, and optionally `description`, `doneCriteria`, `mode`,
   `branch`, `base`, `modelPin`, `asanaUrl`, and `issue`.
3. `POST /api/projects/:id/tasks` starts the task. The body is the preview body plus
   the preview's `planKey`. The server plans again and answers 409 with the new preview
   when the plan differs from the one that Dave saw.
4. `GET /api/projects/:id/branches` returns the default branch, the current branch, and all branches.
5. `GET /api/projects/:id/worktrees` lists every worktree. Each one says whether it is the
   main checkout, an ACC task, or another worktree, such as one that a helper made.
6. `GET /api/projects/:id/issues` lists open GitHub issues. It answers 503 until the
   runtime manager can run `gh` in the project's runtime.
7. `GET /api/tasks/:id` returns the task and its working folder.
8. `PATCH /api/tasks/:id` edits `name`, `description`, `doneCriteria`, `modelPin`,
   `asanaUrl`, or `status` (`active` or `waiting`).
9. `POST /api/tasks/:id/done` marks the task done. It reports commits that no remote holds.
10. `GET /api/tasks/:id/done-report` returns the same report without a change.
11. `POST /api/tasks/:id/worktree/remove` with `{"confirm": true}` removes a done task's
    clean worktree. It never deletes the branch and never pushes.
12. `GET /api/tasks/:id/changes` lists changed files against the base. It compares from the
    merge base and includes uncommitted work in the task's folder.
13. `GET /api/tasks/:id/diff?path=` returns a unified diff for one file, or for all files
    without `path`. A diff over 2 MiB is cut and marked `truncated`.
14. `GET /api/tasks/:id/tree?path=&ref=` lists one folder at the task's branch or at `ref`.
15. `GET /api/tasks/:id/file?path=&ref=` returns a text file. It refuses binary files and
    files over 1 MiB.

The bus carries `task.created`, `task.updated`, and `task.worktree_removed`.

## Git safety

The git service runs in ACC's container, and that container holds the Docker socket.
Agents can write to a project's `.git` folder from their own containers.
The git service therefore follows these rules.

1. It runs git with `execFile`, never through a shell.
2. Every call sets `core.hooksPath=/dev/null`, `core.fsmonitor=false`, and `core.pager=cat`.
3. Diff calls pass `--no-ext-diff` and `--no-textconv`.
4. Calls that read or write a working tree replace every configured filter driver with `cat`.
   A task worktree therefore holds Git LFS pointer files instead of LFS content.
   An agent can run `git lfs pull` in its own container.
5. Each ref must pass `assertRef`, which rejects a leading `-` and revision syntax.
   Each path must pass `normalizeRepoPath`, which rejects `..`, absolute paths, and `.git`.
6. User values follow `--` or `--end-of-options`, or they sit inside a `<commit>:<path>` argument.
7. Only worktree creation, removal, and repair write to a repo.
   The task service calls them only after Dave presses a button that named the change.
8. A new task branch gets `--no-track`, so a plain `git push` can't send it to the base branch.

## Relative worktree paths (spec section 6.13, items 8a to 8c, and section 11, item 12)

1. ACC's own git (2.56) creates every task worktree.
2. The runtime's git decides the path style, because that git must keep working in the repo.
3. ACC uses `--relative-paths` only when the runtime has git 2.48 or later.
4. ACC uses absolute paths when the runtime's git is older or unknown.
   Until the runtime manager (M2) reports versions, every version is unknown.
5. For an absolute-path worktree, ACC runs `git worktree repair` before each of its own
   git operations on the worktree. The session manager must do the same in the runtime.
6. ACC never runs a plain `git worktree repair` on a relative-path worktree.
   Plain repair rewrites relative links as absolute ones.
7. The runtime manager plugs in through the `RuntimeGitProbe` interface in
   `src/server/tasks/runtime-git.ts`. It is passed to `createContext` as `runtimeGit`.
8. The runtime manager also plugs in a `CommandExecutor` as `commandExecutor`.
   The issue list runs `gh issue list` through it, under the project's GitHub account.
