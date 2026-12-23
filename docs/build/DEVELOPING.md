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
2. `src/shared/` holds types that the server and the browser share.
   `events.ts` defines the event bus. A module adds events by augmenting `ServerEventMap`.
3. `src/web/` holds the React front end.
4. `test/` holds the Vitest tests. `test/helpers/` builds fake workspaces and a fake describer.

## Database migrations

1. Migrations live in `src/server/db/migrations/` and are named `NNN_name.sql`.
2. The runner applies them in numeric order. Each one runs in its own transaction.
3. The `schema_migrations` table records each applied migration.
4. Never edit a migration that has shipped. Add a new one with the next number.
5. `001_core.sql` creates the core tables from spec section 6.18.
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

## Runtime manager (milestone M2)

The runtime manager lives in `src/server/runtime/`.
It turns a project into a running container that other modules can `docker exec` into (spec sections 6.4 and 6.5).
It drives Docker through the Docker CLI with `execFile`, so no argument passes through a shell (spec section 9, item 6).

### Interface for other modules

`AppContext.runtime` is a `RuntimeManager`.
Import types from `src/shared/runtime.ts` and helpers from `src/server/runtime/index.ts`.

1. `ensureRunning(projectId): Promise<RuntimeHandle>` starts the project's container when needed and returns a handle.
   1. Calls for the same project share one start.
   2. The first start of a repo dev container also runs the capability check and stores the result.
   3. It throws a `RuntimeError`. Its `hint` holds a plain-English next step, such as "open it once in VS Code."
2. `getHandle(projectId)` returns a handle when the container already runs. It starts nothing.
3. `exec(handle, argv, opts)` runs a command in the container.
   1. It runs as the handle's remote user in the handle's project folder unless `opts.user` or `opts.cwd` says otherwise.
   2. `opts.env` values pass as `-e NAME` without a value, so no secret appears on a command line (spike 3).
   3. It resolves with `{ code, stdout, stderr }` and never throws for a non-zero exit.
4. `Docker.execArgs(container, argv, opts)` builds the same `docker exec` argument list for a spawn function that needs a live child process.
5. `conversationActive(projectId, conversationId)` and `conversationIdle(projectId, conversationId)` feed the idle timer.
   Call the first when a conversation starts work and the second when it goes idle or ends.
6. `touch(projectId)` restarts the idle timer without a conversation.
7. `stop(projectId, { force })` stops a container within the safety rules below.
8. `status(projectId)` returns what the project page shows.
9. `checkCapability(projectId)` runs the capability check on the repo's own dev container now.
10. `GITHUB_LOGINS`, `GIT_IDENTITIES`, and `ghVolumeFor()` give each account's GitHub login, commit identity, and login volume.

A `RuntimeHandle` has these fields.

1. `kind` is `devcontainer` or `acc`.
2. `containerId` and `containerName` name the container.
3. `remoteUser` and `remoteHome` give the user that agents run as.
4. `workspaceFolder` is the folder a session opens by default.
5. `projectFolder` is the project folder inside the container. It differs from `workspaceFolder` only when a repo dev container mounts a parent folder.
6. `arch` is `x64` or `arm64`, and `libc` is `glibc` or `musl`. They pick the Claude binary (spec section 6.6, item 3).
7. `gitVersion` and `gitSupportsRelativeWorktrees` serve the worktree rule in spec section 6.13.
8. `startedByAcc` is true when this instance started the container.

### What the manager does

1. A repo dev container is found by its `devcontainer.local_folder` label.
   The comparison ignores case and slash direction for Windows paths, because VS Code writes `c:\Users\...` (spike 1).
2. A stopped repo dev container gets `docker start`.
   A missing one is built with the devcontainer CLI.
   ACC substitutes the host values into a copy of the config, passes it with `--override-config`, and passes both VS Code labels with `--id-label`.
   A config that uses Docker Compose or an `initializeCommand` gets the hint to open it once in VS Code instead.
3. The remote user comes from the `devcontainer.metadata` label.
   The project folder comes from the container's bind mounts.
   When git reports dubious ownership, the manager adds a `safe.directory` entry.
4. An ACC container is named `acc-<slug>` by the daily instance and `acc-dev-<slug>` by the development instance.
   It runs from `acc-runner`, or from a project image when the project has a template or add-ons.
   It mounts only the project folder, the two shared volumes, one GitHub volume for the project's account, and the host's global `CLAUDE.md` and `style-examples.md` read-only.
   It mounts an empty volume over each nested project.
5. The capability check returns seven items with pass, warn, or fail.
   The first five are the items in spec section 6.4.
   The last two are the global `CLAUDE.md` comparison and the warning about exposed project folders.
   ACC recommends the repo's container when no item fails.

### Safety rules in code

1. ACC never starts, stops, or replaces a container that carries the other instance's `acc.instance` label (spec section 6.17, item 4).
2. ACC records a container's `State.StartedAt` when it starts the container.
   A container counts as started by ACC only while that value still matches.
   Any other running container counts as attached to VS Code, so ACC never stops it.
3. The idle timer stops an ACC-started container 30 minutes after its last conversation goes idle.
   It skips any container where VS Code server processes run.
4. A definition file can add only the `sf-config` and `bitbucket-config` volumes.
   The core mounts always come from code.
5. The Salesforce template and the Bitbucket add-on need a work project.

### Container definitions

1. `containers/acc-runner/Dockerfile` defines the base image.
   It uses no architecture-specific downloads.
2. ACC writes `containers/<slug>/Dockerfile` and `containers/<slug>/definition.json` only when Dave confirms a template or add-on choice.
   The route returns a preview first.
3. A project without a definition runs `acc-runner` unchanged.

### Routes

1. `GET /api/projects/:id/runtime` returns the runtime status.
2. `POST /api/projects/:id/runtime/start` starts the container and answers 202 at once.
   Add `?wait=1` to wait for the handle.
3. `POST /api/projects/:id/runtime/stop` stops the container. The body `{ "force": true }` stops it even while a conversation is active.
4. `GET /api/projects/:id/runtime/capability` returns the last capability result.
   `POST` on the same path runs the check now.
5. `PUT /api/projects/:id/runtime/choice` with `{ "choice": "devcontainer" | "acc" }` stores Dave's container choice.
6. `PUT /api/projects/:id/runtime/definition` with `{ "template", "addons", "confirm" }` previews the definition.
   With `"confirm": true` it writes the files.

### Events

The manager publishes `runtime.state`, `runtime.capability`, `runtime.log`, `runtime.idle-stopped`, and `runtime.settings`.
`src/server/runtime/events.ts` declares them by augmenting `ServerEventMap`.

### Environment for the runtime

| Variable | Default | Meaning |
|---|---|---|
| `ACC_RUNNER_IMAGE` | `acc-runner:latest` | The base image tag. |
| `ACC_LOCAL_CLAUDE_DIR` | `/home/vscode/.claude` | ACC's own view of the host's `CLAUDE.md` and `style-examples.md`. |
| `ACC_DEFINITIONS_DIR` | `<ACC repo>/containers` | The folder for per-project definitions. |

### Docker CLI behavior to know

These findings come from Docker client 29.10.2 against Docker Desktop 29.8.1 on 2026-12-23.

1. A `docker exec` without `-i` dropped its output and its exit code after about half a second.
   `Docker.exec` therefore always passes `-i`.
2. The client also returns about half a second after its own stdin closes, and it drops the rest of the output.
   `ExecFileRunner` therefore keeps stdin open until the command exits when no input is given.
   A spawn function must likewise keep stdin open for the life of the process.
3. Docker Desktop reports file bind sources as `/run/desktop/mnt/host/c/...` in `docker inspect`.
   `parseInspect` turns them back into Windows paths.

### Tests

1. `npm test` runs the runtime unit tests with a fake Docker CLI in `test/helpers/fake-docker.ts`.
2. `ACC_DOCKER_TESTS=1 npx vitest run test/runtime-docker.test.ts` runs the tests against real Docker.
   1. They build `acc-runner:test` and start containers for a fixture in this repo's git-ignored `projects/` folder.
   2. They prove the two isolation tests in spec section 8.
   3. They build a repo dev container with the devcontainer CLI.
   4. They label every container and image `acc.test=true` and name every volume `acc-test-*`.
   5. They remove everything they create at the end.
3. Add `ACC_DOCKER_PLAYWRIGHT=1` to also build the Playwright add-on and launch Chromium in the container.
