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
8. `ACC_DOCKER_TESTS=1 ACC_LIVE=1 npx vitest run test/live-sessions.test.ts` runs the live session test.
   It starts a throwaway container from `mcr.microsoft.com/devcontainers/base:bookworm`.
   The container carries the label `acc.test=true`, and the test removes it at the end.
   The container mounts the `gcloud-config` volume read-only and nothing else of Dave's.
   The test runs one real conversation on `claude-sonnet-5-6` with at most six turns per message.
   Set `ACC_LIVE_MODEL` to try another model.
   The first run copies the Claude binary into the container, which takes about 20 seconds.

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
| `ACC_CLAUDE_BINARIES_DIR` | `/opt/acc/claude` | Extra Claude binaries for other container platforms, laid out as `<platform>/claude` (spec section 6.6, item 3). |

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
   13. `sessions/` runs conversations (spec section 6.6). Its parts are listed below.
   14. `prompts/` holds the prompt broker and the baseline deny check (spec section 6.7).
2. `src/shared/` holds types that the server and the browser share.
   `events.ts` defines the event bus. A module adds events by augmenting `ServerEventMap`.
3. `src/web/` holds the React front end.
4. `test/` holds the Vitest tests. `test/helpers/` builds fake workspaces and a fake describer.

## Sessions and prompts

Milestone M3 added these modules.

1. `sessions/manager.ts` holds the session manager.
   1. Each conversation is one SDK `query()` in streaming-input mode.
   2. Dave's messages go into an async queue (`message-queue.ts`), so he can add to a reply in progress.
   3. A conversation without a live Claude process starts one on the next message.
      The process resumes the stored SDK session ID when there is one.
   4. An idle process ends after `sessions.idleCloseMinutes` minutes. The default is 30.
   5. At startup, conversations in the running or waiting state become interrupted.
      Open ACC prompts from the earlier run become cancelled.
2. `sessions/runtime-port.ts` defines `RuntimeHandle` and `RuntimeProvider`.
   1. Milestone M2's runtime manager plugs in through `createContext(config, { runtime })`.
   2. `adaptRuntimeManager()` wraps M2's manager, and `adaptRuntimeHandle()` converts M2's handle.
   3. The session manager calls `conversationActive` and `conversationIdle`, so M2's idle timer waits for working conversations.
   4. Until M2 is merged, the default provider refuses to start sessions.
3. `sessions/spawn.ts` runs Claude through `docker exec -i -u <user> -w <dir>`.
   1. Only the variables that ACC set, plus four that the SDK adds, cross into the container.
   2. Each variable goes as `-e NAME` without a value. Docker reads the value from its own environment.
   3. The process writes its PID to `/tmp/acc/pids/<id>`. A forced stop kills that PID inside the container.
4. `sessions/binary.ts` copies the Claude binary to `/tmp/acc/claude-<version>` with `docker cp`.
   1. It copies only when the file is missing.
   2. It checks the copy against the SDK's `manifest.json` checksum when the container has `sha256sum`.
   3. It looks for the binary in `ACC_CLAUDE_BINARIES_DIR` first and then in the SDK's platform package.
5. `sessions/environment.ts` builds the Claude process's environment from scratch.
6. `sessions/helpers.ts` counts active helpers and collects their usage.
7. `sessions/repo-state.ts` reads the branch, the upstream, and the default branch inside the container.
8. `prompts/broker.ts` answers `canUseTool`.
   1. "Allow always" stores a row in `project_permission_rules` and returns a rule with `destination: 'session'`.
   2. Every new session loads the stored rules as allow or deny rules.
9. `prompts/baseline.ts` decides whether a shell command breaks the baseline deny list.
   The session's `PreToolUse` hook calls it for every tool call that has a `command`.

### Docker exec through the socat proxy

ACC's dev container reaches Docker through a socat proxy.
The proxy closes a stream 0.5 seconds after the docker client closes its stdin.
A `docker exec` without `-i` therefore returns early with exit code 0 and no output.
The command keeps running in the container.

1. `sessions/docker.ts` runs every exec with `-i` and keeps stdin open until the command ends.
2. The Claude process keeps its stdin open for its whole life, because the SDK holds it.
3. Closing a session first interrupts a reply in progress, so no output is lost.
4. Short scripts that use `docker exec` without `-i` work only when the command ends within 0.5 seconds.

### Settings that sessions read

1. `models.opus`, `models.sonnet`, and `models.haiku` hold the Vertex model IDs.
2. `sessions.defaultProvider` holds the default provider's variables and model.
3. `sessions.subagentModel` sets `CLAUDE_CODE_SUBAGENT_MODEL`. The alias `sonnet` maps to `models.sonnet`.
4. `sessions.modelGuidance` replaces ACC's default helper-model guidance when it is not empty.
5. `accounts.identities` holds the GitHub login, commit name, and commit email for each account.

### Conversation and prompt API

1. `GET /api/conversations` lists conversations. It accepts `projectId`, `taskId`, `state`, and `limit`.
2. `POST /api/projects/:id/conversations` creates a conversation.
   The body may hold `taskId`, `title`, `model`, and a first `message`.
3. `GET /api/conversations/:id` returns one conversation and its helper usage records.
4. `GET /api/conversations/:id/messages?after=<seq>` returns stored messages in order.
5. `POST /api/conversations/:id/messages` sends Dave's message. The body is `{ "text": "..." }`.
6. `POST /api/conversations/:id/stop` interrupts the reply in progress.
7. `POST /api/conversations/:id/resume` resumes an interrupted or ended conversation.
   The body may hold `text`. Without it, ACC asks the agent to continue.
8. `POST /api/conversations/:id/close` ends the conversation's Claude process.
9. `GET /api/prompts` lists open prompts. Add `status=all` or another status to see others.
10. `POST /api/prompts/:id/answer` answers a prompt. The body takes one of these forms:
    1. `{ "decision": "allow_once" }`.
    2. `{ "decision": "allow_always", "rule": "Bash(npm test:*)" }`. The rule is optional.
    3. `{ "decision": "deny", "message": "reason" }`. The reason is required.
    4. `{ "decision": "answer", "answers": { "<question text>": "Label" } }`.
       A multi-select answer may be a list of labels.
11. `GET /api/projects/:id/permission-rules` lists the project's stored permission rules.

The WebSocket at `/ws` also sends these events:
`conversation.created`, `conversation.state`, `conversation.message`, `conversation.usage`,
`conversation.needs_signin`, `conversation.baseline_blocked`, `prompt.created`, `prompt.answered`, and `usage.helper`.
`src/shared/sessions.ts` defines their data.

## Database migrations

1. Migrations live in `src/server/db/migrations/` and are named `NNN_name.sql`.
2. The runner applies them in numeric order. Each one runs in its own transaction.
3. The `schema_migrations` table records each applied migration.
4. Never edit a migration that has shipped. Add a new one with the next number.
5. `001_core.sql` creates the core tables from spec section 6.18.
   Later milestones add catalog items, permission bundles, warning signs,
   findings, applied changes, agent suggestions, and trials.
6. `003_sessions.sql` adds the columns that sessions and prompts need.

## Model IDs on Vertex

These IDs were tried against project `rice-tti-pocs` in region `global` on 2026-12-23.

1. `claude-haiku-4-5` works. It is the indexer's default.
2. `claude-haiku-5-5`, `claude-haiku-5`, `claude-haiku-5-0`, `claude-haiku-4-6`, and `claude-haiku-4-8` return 404.
3. `claude-sonnet-5` works. The Phase 2 spikes also confirmed `claude-sonnet-5-6`, which is the default.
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
