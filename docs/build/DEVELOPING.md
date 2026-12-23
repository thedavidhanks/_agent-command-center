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

## Installing

The project's `.npmrc` sets `ignore-scripts=true`.
As a result, npm runs no install script of any dependency.

1. better-sqlite3 13 ships prebuilt binaries in its `prebuilds/` folder.
   It has binaries for Linux x64 and arm64 (glibc and musl), macOS, and Windows.
   Its loader picks the matching binary at run time.
2. The package also ships a `binding.gyp` file.
   During `npm ci`, npm ignores the package's `"gypfile": false` setting, because the lockfile does not record it.
   npm would therefore run `node-gyp rebuild`.
3. That rebuild needs a full Python.
   The dev container's Python lacks the `shlex` module, so the rebuild fails and `npm ci` fails with it.
4. esbuild and rolldown get their binaries from optional platform packages.
   They work without their install scripts.
5. A plain `npm ci` therefore works on x64 and arm64 without Python or a compiler.

A future dependency might truly need its install script.
In that case, run `npm rebuild <package> --ignore-scripts=false` after `npm ci`, and record the reason here.
The setting does not affect `npm test`, `npm run`, or a global install such as `npm install -g`.

## Commands

1. `npm ci` installs the pinned dependencies from `package-lock.json`.
   Use `npm install` only to add or change a dependency.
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
| `TZ` | none | The container's time zone. The sign-in reminders use it unless the `signin.timeZone` setting names a zone. Without `TZ`, Node uses UTC. |
| `ACC_CLAUDE_BIN_DIR` | `/opt/acc/claude-bin` | Claude binaries for container platforms, laid out as `<platform>/claude` (spec section 6.6, item 3). |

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
   15. `alerts/` holds the alert service, its event wiring, its routes, and the injectable clock (spec sections 6.8 and 6.9).
   16. `auth/` holds the sign-in settings, the auth monitor, the scheduled reminders, and their routes (spec section 6.8).
   17. `sessions/` runs conversations (spec section 6.6). Its parts are listed below.
   18. `prompts/` holds the prompt broker and the baseline deny check (spec section 6.7).
2. `src/shared/` holds types that the server and the browser share.
   `alerts.ts` holds the alert types and the pure ordering functions of the "needs you" list.
   `events.ts` defines the event bus. A module adds events by augmenting `ServerEventMap`.
   `tasks.ts` defines the task, git, and worktree types and adds the task events.
3. `src/web/` holds the React front end.
   1. `router.tsx` is a minimal History API router. `Routes.tsx` picks the page.
   2. `ProjectPage.tsx` serves `/projects/:id`. `TaskPage.tsx` serves `/tasks/:id`.
4. `test/` holds the Vitest tests. `test/helpers/` builds fake workspaces and a fake describer.
   `test/helpers/git-fixture.ts` builds git repos in the temp folder with a private git config.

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
   3. It looks for the binary in `ACC_CLAUDE_BIN_DIR` (default `/opt/acc/claude-bin`) first and then in the SDK's platform package.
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

### Session events

1. Sessions publish main's events from `src/shared/events.ts`, which the alerts module consumes.
   1. `prompt.created` carries the prompt ID, the conversation, the project, the kind, `helpersActive`, and a one-line `summary`.
   2. `prompt.updated` reports a change of `helpersActive` on an open prompt.
   3. `prompt.answered` carries the outcome: allowed, denied, answered, or cancelled.
   4. `conversation.state` carries the state, the error text for error and needs sign-in, `errorCode` for sign-in errors, `runtimeId`, and `activeHelpers`.
      The `runtimeId` is the runtime's container name.
   5. `conversation.helpers` reports a change of the active helper count.
   6. `task.done` reports a finished task. The next section explains when it fires.
2. Sessions also publish events that only the browser needs.
   `src/shared/sessions.ts` defines `conversation.created`, `conversation.message`, `conversation.usage`, `conversation.baseline_blocked`, and `usage.helper`.
3. ACC does not store `stream_event` messages.
   ACC does not turn on partial messages, so Claude Code sends none.
   If one arrives, the session manager skips it, because it repeats text that the full assistant message also holds.

### When a task counts as finished

Spec section 5, item 10.5, lists "a finished task" as an alert.
ACC publishes `task.done` when the agent ends its work in a task.

1. A reply in one of the task's conversations ended without an error.
2. Dave did not stop the reply.
3. No helper of that conversation still works.
4. No conversation of the task runs or waits on a prompt.
5. The task is not already done.

The task's status then becomes "waiting on Dave".
Dave's next message in the task makes it active again.
Marking the task done by hand does not publish `task.done`, because Dave already knows.
The alert repeats after each finished reply, but the alerts module keeps one open alert per task.

### Baseline limits

The PreToolUse hook denies a command when it can't resolve it and the text mentions a push, a merge, or a deploy.
That covers substitutions, variables, `xargs` and similar runners, shells that read a script or input, and inline interpreter code.
These limits remain.

1. A git alias set in a config file, such as `git p` for `git push`, is not resolved.
   An alias set on the command line with `git -c alias.p=push` is denied.
2. `git -C <folder> push` is judged with the branch state of the command's working folder, not of `<folder>`.
   A push to a protected branch name is still denied, because the branch names are checked in the command.
   A plain `git push` in another repo uses the wrong upstream.
3. A script file that an earlier command wrote is not read.
   Running it with `bash file` is denied only when the command text mentions a push, a merge, or a deploy.
4. A deny may hit a harmless command, such as `$EDITOR notes && git push origin feature`.
   The agent then splits the command.

## Database migrations

1. Migrations live in `src/server/db/migrations/` and are named `NNN_name.sql`.
2. The runner applies them in numeric order. Each one runs in its own transaction.
3. The `schema_migrations` table records each applied migration.
4. Never edit a migration that has shipped. Add a new one with the next number.
5. `001_core.sql` creates the core tables from spec section 6.18.
   `005_tasks.sql` adds task columns for the work mode, worktree, links, and runtime git version.
   `004_alerts.sql` adds the runtime, helper state, details, and opened time to the alerts table.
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
9. `GET /api/alerts` returns `{ needYou, later, counts }`. Both lists are in the order of spec section 6.9.
10. `GET /api/alerts/counts` returns `{ needYou, later, openFindings }`. `openFindings` stays 0 until Phase 5.
11. `GET /api/alerts/next` returns `{ alert }`, the first alert in the "needs you" list, or null.
12. `GET /api/alerts/:id` returns one alert.
13. `POST /api/alerts/:id/open` records that Dave opened the alert. Opening a postponed alert moves it out of Later.
14. `POST /api/alerts/:id/later` postpones the alert. It returns `{ alert, nextAlertId, counts }`.
15. `POST /api/alerts/:id/resolve` resolves the alert. It returns `{ alert, nextAlertId, counts }`.
    The browser opens `nextAlertId` next (spec section 6.9, item 7).
    A question or permission alert answers 409, because answering the prompt resolves it.
    Add `?force=1` to dismiss a stale prompt alert anyway.
16. `GET /api/settings/signin` returns the sign-in settings, the effective zone, the last Google sign-in, its end, the open reminder, and the last check results.
17. `PUT /api/settings/signin` changes `lifetimeHours`, `eveningTime`, `morningTime`, `timeZone`, or `checkIntervalMinutes`.
    An empty `timeZone` means the container's zone.
18. `POST /api/settings/signin/signed-in` records a Google sign-in at the current time.
    It stands in for the browser terminal, which will record the time itself (spec section 6.8, item 5).
19. `POST /api/settings/signin/check` runs the auth checks in every running runtime now.

## Alerts

The alert service lives in `src/server/alerts/alert-service.ts`.
`context.ts` exposes it as `ctx.alerts`.
Other modules can call it directly or publish the events in the next section.

1. `raise(input)` adds an alert. Its input names the kind, the title, and optional references.
   An open alert with the same `dedupeKey` is updated instead of duplicated.
   A raise does not end a postponement unless `bump: true` is set.
   Only the hourly reminder repeat sets `bump`.
2. `resolve(id)` and `resolveByKey(key)` resolve an alert. They return the next alert's ID.
3. `postpone(id)` moves an alert to Later. `open(id)` records an open and ends a postponement.
4. `list()`, `next()`, and `counts()` read the list.
5. `setHelpersActive(conversationId, active)` moves that conversation's permission prompts between ranks 3 and 4.
6. Each change publishes `alert.raised`, `alert.updated`, or `alert.resolved`, and then `alerts.counts`.

The kinds are `signin`, `signin_reminder`, `question`, `permission`, `runtime_failed`, `conversation_error`, `container_choice`, and `task_done`.
`sortAlerts` in `src/shared/alerts.ts` orders them by spec section 6.9, item 5.
Within one rank, a reminder that a repeat bumped comes first, and then the longest-waiting alert comes first.

An alert keeps a reference to a project, conversation, task, or prompt only when that row exists.
The dedupe key always carries the ID, so later events still find the alert.

## Events

`src/shared/events.ts` defines every event.
The alert service subscribes to the events below and imports no code from the modules that publish them.

| Event | Payload | Publisher | Effect |
|---|---|---|---|
| `prompt.created` | `{ promptId, conversationId, projectId, kind: 'permission' \| 'question', helpersActive, source?, summary?, toolName? }` | M3 prompt broker | Raises a new alert with key `prompt:<promptId>`. It is never postponed. |
| `prompt.updated` | `{ promptId, helpersActive?, answerInVscode? }` | M3 | Updates the prompt's alert. `answerInVscode` marks an outside prompt whose hook timed out. |
| `prompt.answered` | `{ promptId, outcome? }` | M3 | Resolves the prompt's alert. Publish it for every final outcome, including closed in VS Code. |
| `conversation.state` | `{ conversationId, projectId?, state, error?, errorCode?, runtimeId?, activeHelpers? }` | M3 session manager | `error` raises a conversation error. `needs_signin` joins the shared Google sign-in alert. `running`, `waiting`, `idle`, and `in_vscode` resolve the conversation's error. |
| `conversation.helpers` | `{ conversationId, activeHelpers }` | M3 | Moves the conversation's permission prompts between ranks 3 and 4. |
| `runtime.failed` | `{ runtimeId, projectId?, error, fixCommand? }` | M2 runtime manager | Raises a runtime failure with key `runtime-failed:<runtimeId>`. |
| `runtime.ready` | `{ runtimeId, projectId? }` | M2 | Resolves that failure. The next conversation in the runtime runs the auth checks again. |
| `task.done` | `{ taskId, projectId, title }` | M5 tasks | Raises a finished-task alert. |
| `project.updated`, `index.finished` | as before | M1 | Raises or resolves container-choice alerts from `containerChoicePending`. |

The alert service publishes these events.

1. `alert.raised`, `alert.updated`, and `alert.resolved` carry the alert. `alert.resolved` also carries `nextAlertId`.
2. `alerts.counts` carries `{ needYou, later, openFindings }`.
3. `signin.recorded` carries `{ at, source }` when a Google sign-in time is recorded.

## Sign-in monitor and reminders

`context.ts` exposes the sign-in module as `ctx.auth`.
`main.ts` starts it. Tests never start its timers. They call `runAll()` and `tick()` with a `FakeClock` instead.

1. `ctx.auth.monitor` runs the checks of spec section 6.8, item 2, and section 6.10, item 6.
   It runs them through two interfaces in `src/server/auth/runtime-exec.ts`.
   1. `RuntimeExec.exec(runtime, argv, opts)` runs one command in a runtime.
   2. `RuntimeSource.list()` lists the running runtimes.
   3. M2 passes both as `runtimeExec` and `runtimeSource` to `createContext`, or calls `ctx.auth.monitor.attach()`.
   4. Each runtime should name its shared login volumes in `volumes`. Runtimes that share a volume share one alert.
2. M3 calls `ctx.auth.monitor.beforeFirstConversation(runtime)` before the first conversation in a runtime.
3. Exit code 127 means the tool is missing, so the check is skipped.
   A rejected `exec` means the command could not run, so the check records an error and raises nothing.
4. A change from failing to passing resolves the alert.
   For the Google check, it also records the sign-in time through `ctx.auth.reminders.recordSignIn()`.
   A passing Google check also reads the modification time of the ADC file `application_default_credentials.json`.
   `gcloud auth login --update-adc` rewrites that file, so a newer time counts as a new sign-in.
   That time wins over the time of the change, because it is when Dave actually signed in.
   It also catches a sign-in that Dave makes while the old one still works.
5. `ctx.auth.reminders.tick()` applies the reminder rules of spec section 6.8, items 7 to 10.
   While the sign-in time is unknown, it raises no reminder.
   The scheduler ticks every 30 seconds and saves its state in the settings table, so it catches up after a restart.
6. The browser terminal should call `ctx.auth.reminders.recordSignIn(at, 'terminal')` when a sign-in completes.
7. The settings live in the settings table under keys that start with `signin.`.
