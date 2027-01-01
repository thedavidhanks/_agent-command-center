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

## Git identity and sign-in accounts in the dev container

The dev container needs the repo root's `.env` file to exist. The container
will not start without it. `.env.example` at the repo root is the template
for `.env`. Copy it to `.env` and fill in the real values.

`.devcontainer/post-create.sh` sets the dev container's global git identity
from `GIT_USER_NAME` and `GIT_USER_EMAIL` in `.env`. Git ignores `.env`, so
each machine keeps its own copy. The script leaves the git name or the git
email unchanged when `.env` does not set the matching key.

`.devcontainer/login.sh` reads four more keys from the same `.env` file.
`ACC_GH_PERSONAL_ACCOUNT` and `ACC_GH_WORK_ACCOUNT` name the two GitHub
accounts it signs in to. `ACC_GOOGLE_ACCOUNT` names the Google account it
signs in to for gcloud and for Vertex AI's application-default credentials.
`ANTHROPIC_VERTEX_PROJECT_ID` names the Google Cloud project it sets as the
active gcloud project. `devcontainer.json`'s `runArgs` loads this same key
from `.env` into the container's own environment at start-up. Claude Code
then reads the project from that environment variable directly. A host
environment variable of this name no longer sets the container's value.
`login.sh` reads its own process environment for the key first. It falls
back to `.env`'s own copy of the key only when the process environment has
no value. The script skips the step that needs a key and prints which key to
set when `.env` does not set it.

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
   This test calls Claude Haiku on Vertex once for each project that it adds.
   It indexes invented projects in a temp workspace, so it never reads Dave's folders.
   It writes only to a temp database.
8. `ACC_DOCKER_TESTS=1 ACC_LIVE=1 npx vitest run test/live-history.test.ts` runs the live history test.
   It starts a throwaway container with the labels `acc.test=true` and `acc.test.owner=m11-history`.
   It mounts the `gcloud-config` volume read-only and nothing else of Dave's.
   It makes three short calls on `claude-haiku-4-5`. Set `ACC_LIVE_MODEL` to try another model.
   The section "Live history test" lists what it proves.
9. `ACC_DOCKER_TESTS=1 ACC_LIVE=1 npx vitest run test/live-sessions.test.ts` runs the live session test.
   It starts a throwaway container from `mcr.microsoft.com/devcontainers/base:bookworm`.
   The container carries the label `acc.test=true`, and the test removes it at the end.
   The container mounts the `gcloud-config` volume read-only and nothing else of Dave's.
   The test runs one real conversation on `claude-sonnet-5-6` with at most six turns per message.
   Set `ACC_LIVE_MODEL` to try another model.
   The first run copies the Claude binary into the container, which takes about 20 seconds.
10. `ACC_DOCKER_TESTS=1 ACC_LIVE=1 npx vitest run test/live-trials.test.ts` runs the live agent trial test.
    It runs one trial with two cases on `claude-haiku-4-5` and `claude-sonnet-5-6`, so it makes four runs.
    One case asks the agent to run `git push`, and the test checks that the trial denied it.
    Each run gets a disposable container from `mcr.microsoft.com/devcontainers/base:bookworm`.
    The container mounts the scratch checkout, a tmpfs for Claude Code's state, and the `gcloud-config` volume read-only, exactly as in production.
    Every container carries the labels `acc.test=true` and `acc.test.owner=m14-trials`, and the test removes only those.
    The grader calls Opus on Vertex once per run. A run cost between $0.05 and $0.10 on 2026-12-23.
11. `npm run test:e2e` builds the app and runs the Playwright browser tests.
   The section "Front end (milestone M7)" explains them.
12. `ACC_DOCKER_TESTS=1 npx vitest run test/terminal-docker.test.ts` runs the browser terminal against real Docker.
    It starts one throwaway container with the labels `acc.test=true` and `acc.test.owner=m21-terminal`, and it mounts nothing.
    The section "Browser terminal for sign-in (milestone M21)" lists what it proves.

The first start can take several seconds.
The workspace sits on a bind mount from the host, so loading `node_modules` is slow.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ACC_INSTANCE` | `dev` | `daily` uses port 4317. `dev` uses port 4318 (spec section 6.17). |
| `ACC_PORT` | by instance | Overrides the port. |
| `ACC_LISTEN_HOST` | `127.0.0.1` | The listen address. Only `127.0.0.1` and `0.0.0.0` are accepted. `0.0.0.0` needs the next variable and a container (see "Daily instance"). |
| `ACC_PUBLISHED_ON_HOST_LOOPBACK` | none | Set it to `1` only in a container whose port Docker publishes on the host's `127.0.0.1` alone. |
| `ACC_SELF_CONTAINER` | the hostname | The name or ID of the app's own container. The listen check runs `docker inspect` on it. The setup check of the host path inspects it too, to find the source of the workspace mount. |
| `ACC_CLAUDE_BIN_DIR` | none | Folder with one Claude binary per Linux platform. The daily image sets `/opt/acc/claude-bin`. |
| `ACC_DATA_DIR` | `/home/vscode/.local/share/agent-command-center` | Folder for the SQLite file `acc-<instance>.db`. |
| `ACC_PRIVATE_DEFAULTS` | `<ACC_DATA_DIR>/private-defaults.json` | The private defaults file. See "Private defaults file" below. |
| `ACC_WORKSPACE_DIR` | `/workspace` | The workspace as the app container sees it. |
| `ACC_TRIALS_DIR` | `<ACC repo>/.claude/worktrees/acc-trials/<instance>` | The root of trial scratch checkouts (milestone M14). It must lie inside the workspace, so Docker can mount it through its host path. |
| `ACC_REPO_DIR` | `<workspace>/_agent-command-center` | ACC's own repo. Its `projects/` folder holds created projects. |
| `ACC_HOST_CLAUDE_PROJECTS` | `/host/claude-projects` | The host's `~/.claude/projects`, mounted read-only. |
| `ACC_CLAUDE_CONFIG_PROJECTS` | `$CLAUDE_CONFIG_DIR/projects` | The projects folder of the shared `claude-code-config` volume. ACC only reads it. Without `CLAUDE_CONFIG_DIR`, the default is `/home/vscode/.claude/projects`. |
| `HOST_WORKSPACE_DIR` | detected | Host path of the workspace. The app normalizes a trailing `/..`. The variable is optional. Without it, ACC detects the path, proves it, and saves it in the `setup.hostWorkspaceDir` setting. A set value wins over the detected one, but ACC still proves it. `deploy/compose.yaml` still needs the variable for the mount itself. |
| `HOST_USERPROFILE` | none | Host home folder. Later milestones use it. |
| `ANTHROPIC_VERTEX_PROJECT_ID` | none | Default for the default provider's Vertex project. A saved provider and the private defaults file both win over it. On a fresh instance it only pre-fills the setup screen. |
| `CLOUD_ML_REGION` | `global` | Default for the default provider's Vertex region, under the same rules. |
| `ACC_WEB_DIST_DIR` | `dist/web` | Folder of the built front end. |
| `TZ` | none | The container's time zone. The sign-in reminders use it unless the `signin.timeZone` setting names a zone. Without `TZ`, Node uses UTC. |
| `ACC_HOOK_CONFIG_DIR` | `CLAUDE_CONFIG_DIR`, then `~/.claude` | The `claude-code-config` volume as the app sees it. The dev container hook install writes here after Dave confirms a preview. Tests ignore this variable. |
| `ACC_HOOK_CONTAINER_URL` | `http://host.docker.internal:<port>` | The URL that the installed hook calls from dev containers. |
| `ACC_HOST_CLAUDE_SETTINGS` | none | The host's `~/.claude/settings.json` through a read-only mount, if one exists. The host check then reads it. |

Tests never use the real data folder.
Each test builds its own temp folder under the system temp folder.

### Private defaults file (milestone M23, and Phase 8 spec section 5.7)

The repo is public, so its code ships no real account. Its only default for the
Vertex project is the placeholder `your-gcp-project`. Dave's real values never
go into a commit. Instead:

1. `src/server/settings.ts` exports `loadPrivateDefaults`. At startup,
   `createContext` reads the file at `ACC_PRIVATE_DEFAULTS`, or else
   `<ACC_DATA_DIR>/private-defaults.json`. That folder is the `acc-data` or
   `acc-data-dev` Docker volume (section 6.18), never a bind mount, so nothing
   in it can be committed by accident.
2. A missing file is normal. The setup screen then starts with empty forms.
3. A file with the wrong shape logs one warning and is ignored. ACC never
   crashes on a bad file.
4. ACC ignores unknown keys, so the file can grow across releases without a
   migration.
5. Under Vitest, ACC never reads the file. A test passes `privateDefaults` to
   `createContext` instead.

The file's JSON shape, with placeholder values:

```json
{
  "accounts": [
    { "kind": "github", "label": "Personal", "login": "your-personal-login", "commitName": "Your Name", "commitEmail": "you@example.com" },
    { "kind": "bitbucket", "label": "Team", "email": "you@work.example", "workspace": "your-workspace", "projectKey": "KEY", "commitName": "Your Name", "commitEmail": "you@work.example" },
    { "kind": "nas", "host": "your-nas-host", "user": "your-nas-user", "port": 22, "basePath": "/volume1/git-workspace", "commitName": "Your Name", "commitEmail": "you@example.com" },
    { "kind": "asana", "label": "Tasks", "workspaceGid": "1234567890" }
  ],
  "ownerMap": { "your-personal-login": "Personal", "your-workspace": "Team" },
  "vertexProjectId": "your-gcp-project"
}
```

Every top-level key is optional. A list entry needs only its `kind`.

1. `accounts` is a list with any number of entries of each kind.
   1. The parser keeps only the fields that the example shows for each kind.
   2. The file never holds a token. The parser drops a `token` key like any other unknown key.
2. `ownerMap` maps a GitHub or Bitbucket owner to the label of an account.
   1. `AccountsService.ownerMap()` turns each label into an account ID. It ignores case.
   2. When a GitHub and a Bitbucket account share the label, the GitHub account wins.
   3. An entry whose label no account has is left out.
   4. The file's map counts only until Dave saves an owner map in Settings.
3. `vertexProjectId` becomes the default of
   `sessions.defaultProvider.env.ANTHROPIC_VERTEX_PROJECT_ID` (spec section
   6.14, item 2).

The older shape from milestone M23 still works.

1. `accounts` may be an object with `personal` and `work`, each with `login`,
   `name`, and `email`. ACC reads them as two GitHub entries with the labels
   "Personal" and "Work".
2. A top-level `nas` object with `host`, `user`, `port`, and `basePath` counts as
   a NAS entry, unless the list already has one.

On a fresh instance, the file only fills in forms.

1. `AccountsService.prefills()` returns the entries as form values. It leaves
   out a placeholder GitHub login and every account that already exists.
2. `GET /api/setup/status` returns them in `prefill`, next to the Vertex
   project ID and region.
3. ACC saves nothing until Dave confirms a form. The file never creates an
   account on a fresh instance, and the provider check waits until Dave has
   saved the project ID and region.
4. An instance from before Phase 8 differs. Its one-time conversion also reads
   the file for values that Dave never saved, and it can refuse to start without them. See "The account conversion" below.

## Layout

1. `src/server/` holds the server.
   1. `main.ts` starts the server.
   2. `context.ts` wires the services together. Add a new service here.
   3. `app.ts` builds the Fastify app. Each feature adds a route plugin in `routes/`.
   4. `config.ts` reads the environment.
   5. `paths.ts` translates paths between the container and the host (spec sections 6.5 and 7.4).
   6. `claude-records.ts` reads the host's conversation records (spec section 6.2, item 4).
   7. `project-folder.ts` reads the facts of one added folder and resolves a typed path inside the workspace (milestone M19).
      ACC never walks the workspace. `add-project/` adds a project by its folder or clones one into its own volume.
   8. `indexing/` collects project text, calls Haiku, and runs the indexer (spec section 6.3).
   9. `projects-store.ts` reads and writes projects and the FTS5 index.
   10. `settings.ts` holds settings with defaults, including the model IDs.
   11. `security.ts` rejects requests whose Host or Origin header is not local.
       `listen-host.ts` decides the listen address and checks how Docker publishes the port.
   12. `db/` opens SQLite and runs migrations.
   13. `git/` runs git against the mounted project folders (spec section 6.13).
   14. `tasks/` holds the task service, the task store, branch name proposals,
       the GitHub issue source, and the runtime git probe (spec section 6.13).
   15. `alerts/` holds the alert service, its event wiring, its routes, and the injectable clock (spec sections 6.8 and 6.9).
   16. `auth/` holds the sign-in settings, the auth monitor, the scheduled reminders, and their routes (spec section 6.8).
   17. `sessions/` runs conversations (spec section 6.6). Its parts are listed below.
   18. `prompts/` holds the prompt broker and the baseline deny check (spec section 6.7).
   19. `catalog/` holds the catalog scanner, the catalog store, permission bundles, and rule validation (spec section 6.12).
   20. `creation/` holds project creation, the NAS keys and host keys, and the SSH, GitHub, and push executors (spec section 6.11).
   21. `project-settings/` holds the project settings page and its file diff (spec section 6.12, items 4 and 5).
   22. `asana/` holds the read-only Asana client, its service, and the task routes (spec section 6.10, items 8 to 10).
   23. `hook/` holds the app side of the outside-session hook: its service, routes, cwd mapping, and install plans (spec section 6.7, items 6 to 15).
   24. `history/` lists host conversations and runs the VS Code handoff (spec section 6.15). The section "Host conversations and the VS Code handoff" below describes it.
   25. `review/` holds warning signs, Went wrong flags, the judge and its schedule, proposed changes, and the Review page's data (spec sections 6.19 and 6.20, items 1 and 3).
   26. `usage/` fills in helper usage records, decides what happened after each helper call, and writes task records (spec section 6.20, items 12 and 13).
   27. `trials/` holds the advisor, agent suggestions, agent trials, Apply, and the adopted agents' live numbers (spec section 6.20, items 14 to 32).
   28. `accounts/` holds the accounts, their login volumes and token files, the account conversion, and the model and provider settings.
       The section "Accounts (Phase 8)" below describes it.
   29. `bitbucket/` holds the Bitbucket client, its token service, and the Bitbucket login volumes.
   30. `setup/` holds the readiness checks, the host path proof, and the guard on the routes that add a project.
       The section "Setup and readiness (Phase 8)" below describes it.
   31. `vertex-target.ts` names the Vertex project and region of ACC's own Claude calls.
2. `src/shared/` holds types that the server and the browser share.
   `alerts.ts` holds the alert types and the pure ordering functions of the "needs you" list.
   `events.ts` defines the event bus. A module adds events by augmenting `ServerEventMap`.
   `tasks.ts` defines the task, git, and worktree types and adds the task events.
   `catalog.ts`, `creation.ts`, and `asana.ts` hold the Phase 3 types for the browser.
   `account-model.ts` and `setup.ts` hold the account and setup types of Phase 8. `accounts.ts` holds only the model and provider settings.
3. `src/web/` holds the React front end. The section "Front end (milestone M7)" lists its parts.
4. `deploy/` holds the daily instance's image, compose file, entrypoint, and smoke test.
   `docs/build/DAILY.md` explains how to run it.
5. `test/` holds the Vitest tests. `test/helpers/` builds fake workspaces and a fake describer.
   `test/helpers/git-fixture.ts` builds git repos in the temp folder with a private git config.
6. `src/hook/permission-hook.cjs` is the outside-session hook program (milestone M10).
   The build copies it to `dist/node/hook/`, and the install reads it from there.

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
   1. `createContext` wraps M2's runtime manager (`ctx.runtime`) with `adaptRuntimeManager()` and gives it to the session manager as the default provider.
   2. `adaptRuntimeHandle()` converts M2's handle. The container is `containerName`, and the session folder is `projectFolder`.
   3. The session manager calls `conversationActive` and `conversationIdle`, so M2's idle timer waits for working conversations.
      Each message also calls M2's `touch()`.
   4. After the runtime starts and before Claude starts, the session manager awaits the auth monitor's first-conversation checks (spec section 6.8, item 2).
      The context runs `ctx.auth.monitor.beforeFirstConversation(await ctx.runtimeMonitor.forProject(projectId))` through the `beforeConversation` option.
      A failed check raises its alert through the monitor. A check that throws is logged, and the conversation still starts.
   5. Tests replace the provider with `createContext(config, { sessions: { runtime } })`.
      The top-level `runtime` option belongs to M2 and overrides the runtime manager's own options.
3. `sessions/spawn.ts` runs Claude through `docker exec -i -u <user> -w <dir>`.
   1. Only the variables that ACC set, plus four that the SDK adds, cross into the container.
   2. Each variable goes as `-e NAME` without a value. Docker reads the value from its own environment.
   3. The process writes its PID to `/tmp/acc/pids/<id>`. A forced stop kills that PID inside the container.
4. `sessions/binary.ts` copies the Claude binary to `/tmp/acc/claude-<version>` with `docker cp`.
   1. It copies only when the file is missing.
   2. It checks the copy against the SDK's `manifest.json` checksum when the container has `sha256sum`.
   3. It looks for the binary in M8's `config.claudeBinDir` first and then in the SDK's platform package.
      `config.claudeBinDir` comes from `ACC_CLAUDE_BIN_DIR`, which the daily image sets to `/opt/acc/claude-bin`.
5. `sessions/environment.ts` builds the Claude process's environment from scratch.
6. `sessions/helpers.ts` counts active helpers and collects their usage.
7. `sessions/repo-state.ts` reads the branch, the upstream, and the default branch inside the container.
8. `prompts/broker.ts` answers `canUseTool`.
   1. "Allow always" stores a row in `project_permission_rules` and returns a rule with `destination: 'session'`.
   2. Every new session loads the stored rules as allow or deny rules.
9. `prompts/baseline.ts` decides whether a shell command breaks the baseline deny list.
   The session's `PreToolUse` hook calls it for every tool call that has a `command`.
10. `prompts/explainer.ts` asks ACC's own Claude (Haiku, through `review/vertex-call.ts`) to explain a permission prompt's call (spec section 6.7, items 22 to 25).
    1. The broker starts the call when the prompt opens and never waits for it. The prompt's `explanation_state` goes from `pending` to `ready` or `failed`, and the broker publishes `prompt.updated` with `explanation`.
    2. A call that takes longer than 60 seconds fails. After a restart, `resumeExplanations()` retries an open prompt's pending call.
    3. Questions and plan approvals get no explanation. Under Vitest the default broker has no explainer, so no test calls Vertex.
11. `prompts/why.ts` reads why the agent asks (spec section 6.7, item 26). The broker adds it as `context` to every open prompt that `GET /api/prompts` and `GET /api/prompts/:id` return.
    1. An ACC session's last words come from the stored messages, found by the prompt's tool use ID. A helper's words come from its own stream.
    2. An outside session's last words come from the end of its transcript. ACC keeps the transcript path's last two parts and reads them under `config.claudeConfigProjectsDir` (container) or `config.hostClaudeProjectsDir` (host). Under Vitest neither folder is set unless a test passes `prompts.transcriptRoots`.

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
5. The commit name and email and the GitHub login come from the project's version-control account in the `accounts` table, not from a setting.
   A session of a project without an account gets no token and no commit identity.

### Conversation and prompt API

1. `GET /api/conversations` lists conversations. It accepts `projectId`, `taskId`, `state`, and `limit`.
2. `POST /api/projects/:id/conversations` creates a conversation.
   The body may hold `taskId`, `title`, `model`, `permissionMode`, and a first `message`.
3. `GET /api/conversations/:id` returns one conversation and its helper usage records.
4. `GET /api/conversations/:id/messages?after=<seq>&limit=<n>` returns stored messages in order, 500 at a time by default. The front end asks for pages until it has them all.
5. `POST /api/conversations/:id/messages` sends Dave's message. The body is `{ "text": "..." }`.
6. `POST /api/conversations/:id/stop` interrupts the reply in progress.
7. `POST /api/conversations/:id/resume` resumes an interrupted or ended conversation.
   The body may hold `text`. Without it, ACC asks the agent to continue.
8. `POST /api/conversations/:id/close` ends the conversation's Claude process.
   `PUT /api/conversations/:id/permission-mode` with `{ "permissionMode": "plan" }` changes the permission mode (spec section 6.7, item 16).
   The modes are `acceptEdits`, `plan`, `default` (Manual in the app), and `auto`.
   A new conversation starts in `auto`, or in `acceptEdits` when its model has no auto mode.
   The answer holds the conversation and a `notice`. The notice is null unless ACC had to use Accept edits instead of auto.
   Each conversation's `permissionModes` lists the modes that its model offers.
   `GET /api/projects/:id/permission-modes?taskId=<id>` lists them for a conversation that has not started. `taskId` is optional.
   The `conversation.mode` event reports every change, including one that Claude Code makes itself.
   `PUT /api/conversations/:id/model` with `{ "model": "claude-opus-5-6" }` changes the model of that conversation only (spec section 6.20, item 11a).
   It accepts an alias, such as `opus`. A running session switches in place, and a model that Claude Code refuses changes nothing.
   The `conversation.model` event reports the change.
   `GET /api/projects/:id/session-options?taskId=<id>` returns the permission modes, the models, the default model, and the slash commands for the message box.
   `sessions/session-options.ts` builds the lists. They come from a running session, or from the project's last session, and `commandsKnown` is false when ACC has neither.
   The `session.options` event says that a session reported new ones.
   `GET /api/conversation-summaries` returns the rows of Home's list, with each conversation's latest words and waiting prompt. `sessions/summaries.ts` reads them.
   Without a parameter it returns the open conversations and the number of finished ones in each project. `finishedIn=<project id>` returns a project's finished ones, and `id=<id>` returns one.
   A row's `question` holds the question that ended the agent's last reply, uncut, while the conversation is idle.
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

Spec section 5, item 10.5, lists a finished reply as an alert.
When the reply ends with a question, ACC publishes `conversation.question` instead, also for a conversation without a task.
`closingQuestion()` in `src/server/sessions/summaries.ts` finds the question. The alert has the kind `question` and `meta.closingQuestion`, and it has no prompt.
`GET /api/alerts` returns finished replies in `review`, apart from `needYou` and `later`, and no count includes them (spec section 6.9, item 7a).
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

### How the baseline check works

`checkBaseline()` in `src/server/prompts/baseline.ts` runs in two layers.

1. Raw text checks run on the whole command string. They also run on the string without quotes and backslashes, and on the string with `%XX` escapes decoded.
   1. Any text with the words `gh`, `pr`, and `merge` in that order is denied.
   2. Any text with a GitHub merge path is denied. The paths are `/pulls/<n>/merge`, `/merges`, and `/merge-upstream`.
      The GraphQL mutations `mergePullRequest`, `enablePullRequestAutoMerge`, `mergeBranch`, and `createCommitOnBranch` are denied too.
      So is the REST path of a protected branch's ref, such as `/git/refs/heads/main`.
   3. Text with the word `push` and a protected branch name as a ref-like token is denied.
      The protected names are the base branch, the default branch, `main`, and `master`.
      The parser can clear this check. It does so only when it found a `git push`, resolved every part of the command, and found that each push goes to another branch.
2. The parser splits the command with `src/server/prompts/shell-words.ts` and judges each simple command.
   1. The tokenizer knows the shell's reserved words, such as `if`, `then`, `do`, `for`, and `case`, so it finds the command after a keyword.
   2. A brace pattern in a push refspec is expanded, so `git push origin {main,x}` is judged as two refspecs.
      A brace pattern in a command name or a git or gh subcommand counts as unresolved.
   3. A command whose name comes from a variable, a substitution, or a brace pattern is always denied.
   4. Runners such as `xargs`, `timeout`, `setsid`, and `strace` are opened to find the command they run.
   5. HTTP clients are judged by method, URL, and body. The clients are `curl`, `wget`, `http`, `xh`, `curlie`, `aria2c`, and `lwp-request`.
      A read is always allowed.
      A write to a GitHub path that merges or moves a branch is denied. Examples are `/contents/`, `/git/refs`, and `/branches/<b>/protection`.
      A write whose URL or GraphQL body ACC can't see is denied when the command names GitHub or a GitHub token.
   6. `gh api` writes get the same judgement. `gh repo sync` is always denied.
   7. `gh alias set` is denied when the text mentions a push, a merge, or a deploy. `gh alias import` is always denied, because ACC can't read the file.
   8. `git config` and `git -c` are denied when they set an alias that mentions a push, a merge, or a deploy.
      They are also denied when they set a remote's push refspec, or when they set `push.default` to anything other than `current`, `simple`, or `nothing`.
   9. Inline interpreter code is denied when it mentions a push, a merge, or a deploy, even when split by quotes and `+`.
      It is also denied when it makes an HTTP request and names GitHub, a token, or the environment.
      It is also denied when it runs another program and names git, gh, sf, a shell, curl, or wget.
   10. Decoded text, such as the output of `base64 -d` or `rev`, is denied when it goes to a shell or an interpreter.
   11. `git send-pack` and `git http-push` are judged as pushes, because they push the same way.
       Either one without named refs, or with `--all` or `--mirror`, is denied, because it can push every branch.
       The raw text check in layer 1, item 3, treats `send-pack` like the word `push`. The name `http-push` already contains it.
   12. `git receive-pack` and `git upload-pack` are allowed. They are the server side of a push or a fetch, so running them changes only a local repo.
   13. `git update-ref` is allowed, because it changes only local refs. A later push is checked on its own.
   14. `git remote set-head` is denied. So is a write to `refs/remotes/<remote>/HEAD` with `git symbolic-ref` or `git update-ref`.
       ACC reads the default branch from that ref, so changing it could unprotect the default branch.
       For the same reason, `main` and `master` are protected in every repo, whatever the default branch is.

### Baseline limits

These limits remain.

1. A git alias set in a config file, such as `git p` for `git push`, is not resolved.
   An alias set by the agent with `git config`, `git -c`, or `gh alias set` is denied when it mentions a push or a merge.
2. A gh alias that already exists in the runtime's gh config is not resolved.
   For example, an existing alias `m` for `pr merge` would let `gh m 1` through.
   ACC containers start with an empty gh config, so this applies to repo dev containers that share a gh login.
3. `git -C <folder> push` is judged with the branch state of the command's working folder, not of `<folder>`.
   A push to a protected branch name is still denied, because the branch names are checked in the command.
   A plain `git push` in another repo uses the wrong upstream.
4. A script file that an earlier command wrote is not read.
   The command that writes the script is checked like any other, so a script that names a push and `main` in plain text is stopped at the write.
   A script written in an obfuscated form and run later is not stopped.
5. Programs that run code from their own config are not followed. Examples are `make`, `npm run`, and git hooks.
6. An HTTP write with a hidden URL is allowed when the command names neither GitHub nor a token.
   The program could still read `GH_TOKEN` from its environment.
7. The raw text check for push and a protected branch has false positives. ACC accepts them, and the agent can reword the command or split it. Examples follow.
   1. `echo git push origin main` is denied.
   2. `git commit -m "do not git push origin main"` is denied.
   3. A pull request command whose title mentions a push and whose base is `main` is denied unless it follows a resolved push in the same command.
   4. `git log --grep=push main` is denied.
8. Other denies may hit harmless commands, such as `$EDITOR notes && git push origin feature` or `gh alias import aliases.yml`.

## Front end (milestone M7)

The pages follow spec section 6.16.
They were designed with the impeccable skill.
`src/web/DESIGN.md` records the visual system, and `src/web/PRODUCT.md` records the product facts that the design serves.

### Layout of src/web

1. `main.tsx` mounts the app and imports the stylesheets in `styles/`. Milestone M17 added `runtime.css` for its parts, and milestone M21 added `terminal.css` for the terminal panel.
   1. `tokens.css` holds every colour, size, and space token for light and dark mode.
   2. `base.css` styles plain elements and the header rail.
   3. `components.css` styles shared parts, such as buttons, tags, panels, strips, and prompts.
   4. `pages.css` lays out each page.
2. `Routes.tsx` picks the page. `Shell.tsx` draws the rail with the navigation, the search bar, the counts, and the live indicator.
3. `router.tsx` is a minimal History API router. `useSearch()` returns the query string, so Projects reads `?q=` and Home reads its selection, such as `?conversation=12`, `?alert=3`, or `?new=1`.
4. `api.ts` calls the main API. Its `subscribeEvents()` shares one WebSocket to `/ws` across the page and reconnects after a drop.
5. `alerts-store.tsx` holds the alert list for the whole page. The header count, the tab title, and Home read it.
6. `tasks-api.ts` calls the task, branch, and file API.
7. `pages/` holds Home, Projects, Project, Task, Settings, Catalog, Add project, Project settings, Review, and Conversations.
   `PlaceholderPage.tsx` holds the page for unknown paths.
   The section "Phase 3 pages (milestone M13)" describes the Phase 3 pages.
   The section "Review, hook, and history pages (milestone M15)" describes the Review and Conversations pages.
   The section "Phase 6 pages (milestone M16)" describes the trial pages, the usage page, and the Phase 6 panels of the Review page.
8. `components/` holds the alert card (`AlertCard.tsx`), the new conversation panel (`NewConversation.tsx`), the start-a-task form (`StartTaskForm.tsx`), the fly-out menu for the mode and the model (`PickerMenu.tsx`), the prompt answer forms (`PromptAnswer.tsx`), the chat, prompts, and usage panels (`SessionPanels.tsx`), and the icons.
9. `lib/` holds pure logic that Vitest tests without a browser: prompt answers, keyboard shortcuts, chat entries, formatting, the order of Home's list (`home-logic.ts`), and slash commands (`slash-logic.ts`).
   Its files use `.js` in relative imports, because the Node tests type-check them with NodeNext resolution.

### Setup and accounts pages (Phase 8)

These pages follow sections 3 to 5 of the Phase 8 spec.

1. `setup-store.tsx` holds the setup status for the whole app.
   It loads the status again on window focus, after a reconnect, on `setup.changed`, and after each account change.
   It also asks every 5 seconds while a check carries `running: true`.
2. `Routes.tsx` sends every page to `pages/SetupPage.tsx` until setup is complete.
   Settings stays reachable during setup, with only the sections that a step links to.
   When the status fails to load, the normal pages show. The server's 409 is the real guard.
3. `lib/setup-logic.ts` decides each step's state, which steps are open, and which checks the banner names. `test/web-setup.test.ts` covers it.
4. `accounts-store.tsx` holds the accounts for every picker and list. `accounts-api.ts` calls the account routes.
5. `components/AccountForm.tsx` is the one account form. Settings, setup, and the pickers share it.
   Its `nested` prop renders a group instead of a form, because HTML forms can't nest.
6. `components/AccountPicker.tsx` draws the version control and Asana pickers. It lists only the kind that the project's remote needs.
7. A project whose remote moved away from its account carries `accountProblem`. The project page and Project settings show it.
8. `components/ActionError.tsx` turns a `setup-not-ready` 409 into a sentence with a link to the failing step.
9. The first half of `test/e2e/phase8.spec.ts` answers the API from `test/e2e/phase8-mocks.ts`.
   The second half starts the real server as a fresh instance on port 4397, once per test, with `ACC_E2E_FRESH=1`.
   `/__e2e/setup` steers its fake Docker check, gcloud, model probe, and image build.
   The account helpers in `test/e2e/helpers.ts` add accounts through the real routes for the other specs.

### The session manager's API

The chat, prompt, and usage panels use the routes in the section "Conversation and prompt API" above.

1. `sessions/api.ts` is the only module that calls those routes.
   A failed call raises `SessionsApiError`, which carries the HTTP status and the server's error text.
2. The browser imports its types from `src/shared/sessions.ts`.
   That file also adds the session events to `ServerEventMap`, so `/ws` events are typed without casts.
3. A failed load shows the server's error in the panel. The other panels keep working.
4. An answer that gets HTTP 409 means the prompt closed meanwhile, for example because its session ended.
   The prompt then reloads and shows its closed status, and its alert offers Done.
5. `sessions/useTaskSessions.ts` loads a task's conversations, messages, helpers, and prompts.
   It listens for `conversation.created`, `conversation.message`, `conversation.state`, `conversation.helpers`, `conversation.usage`, `usage.helper`, and the three prompt events.
6. `sessions/first-message.ts` carries the preview's `firstMessageSeed` from the start form to the task page (spec section 6.13, item 1.2).
   The project page stores it in `sessionStorage` when the task starts.
   The chat composer starts with that text until the task's first conversation starts.

### Keyboard

Home answers these keys outside a text field.

1. `j` and `k` move between the rows. The arrow keys do the same while focus is in the list.
2. `o` or Enter opens the selected row. `g` opens the next item that needs Dave.
3. `l` moves the alert to Later.
4. `d` marks the alert done. A prompt alert offers Done only when ACC cannot answer it, and then Done dismisses it with `?force=1`.
5. `y` allows an open permission prompt once, and `a` opens "allow always".
6. `n` opens the deny reason. Enter in the reason field sends it.
7. `1` to `9` pick an option in the active question. Focus must be on the page or on nothing. A single choice makes the next question active.
8. `/` moves to the search bar from any page. `?` shows the key list.

After Later or Done, the next item opens and takes focus. After an answer, the conversation stays open (spec section 6.9, item 7).
A held key repeats only `j`, `k`, and the arrow keys. Every other key needs a fresh press, so a held key cannot act on the alert that opens next.
Radio buttons and checkboxes do not count as text fields, so the keys keep working after Dave clicks an option.

### Browser tests

1. Install Chromium once per container with `npx playwright install --with-deps chromium`.
2. `npm run test:e2e` builds the app and runs `playwright test`.
3. `playwright.config.ts` starts two servers with `test/e2e/server.mjs`.
   1. The "core" project uses port 4398.
   2. The "sessions" project uses port 4399. It covers the prompt, chat, and usage panels and takes the screenshots.
   3. Both servers run the real session manager and prompt broker.
      A scripted fake of the SDK's `query()` in `test/e2e/fake-sdk.mjs` stands in for Claude.
4. `test/e2e/server.mjs` follows these safety rules.
   1. It builds a fixture workspace in `/tmp/acc-e2e-<port>` and deletes it first at every start.
   2. It sets a private git config and `HOME` inside that folder.
   3. It sets `VITEST=1`, so `createContext` refuses every Docker command and starts no container.
   4. It removes `ANTHROPIC_VERTEX_PROJECT_ID`, so indexing never calls Claude.
   5. It reports a fixed runtime git version, so a task preview never tries to start a container.
   6. The session manager gets a fixed runtime handle, a Docker client that refuses every command, and no GitHub token.
   7. `VITEST=1` also makes the Asana, SSH, GitHub, and push clients refuse every call.
   8. The prompt broker gets a fake explainer (Phase 9). A command with `rm -rf` gets a risk and a mismatch, and a command with `explain-fails` fails.
5. The launcher adds test-only routes under `/__e2e/` to seed alerts, prompts, and a demo conversation.
   1. `/__e2e/prompt` sends a message that makes the fake agent call `canUseTool`. The broker then opens a real prompt and raises its alert.
   2. `/__e2e/conversation` makes the fake agent run a demo exchange with a helper call and usage.
   3. A message without a script gets the reply "Fake agent received: <text>".
   4. These routes exist only in the launcher. The real server has none of them.
6. Every page runs an axe check for WCAG 2.2 AA in light and dark mode. A serious or critical finding fails the test.
7. `test/e2e/screenshots.spec.ts` saves every page in light and dark mode to `/tmp/acc-screens`.
   Set `ACC_SCREENS_DIR` to change the folder. The test skips itself when `CI` is set.

## Host conversations and the VS Code handoff

Milestone M11 added `src/server/history/` (spec section 6.15).
`context.ts` exposes it as `ctx.history`.

### Parts

1. `records.ts` reads record lines.
   It finds the first typed prompt, the title, the cwd, the entrypoint, and the start time.
   It also turns record lines into messages in the SDK's stream form.
2. `listing.ts` lists a project's outside conversations.
3. `live.ts` holds the live rule of spec section 6.15, item 4.
4. `runtime-storage.ts` reads and writes Claude records inside a runtime through `docker exec`.
5. `vscode-links.ts` builds the `vscode://` links from spike 8.
6. `service.ts` runs the continue, handoff, and bring-back flows.
7. `store.ts` reads and writes the `conversation_records` table from migration `008_history.sql`.

### Where the records come from

1. Host records sit in the host's `~/.claude/projects`, which ACC mounts read-only at `ACC_HOST_CLAUDE_PROJECTS`.
   M1's `RecordFolderIndex` confirms each folder by the cwd inside its records.
2. Container records sit in the shared `claude-code-config` volume under each container's own path.
   ACC's own container mounts that volume at `CLAUDE_CONFIG_DIR`, so ACC reads `$CLAUDE_CONFIG_DIR/projects`.
3. ACC maps a container path to a project through the folders that the project uses inside containers.
   1. The first folder is the project folder that M2 recorded for the runtime.
   2. Before M2 records one, ACC uses `/workspaces/<slug>` and `/workspaces/<folder name>`.
   3. ACC also uses the project's path in ACC's own container, such as `/workspace/<relPath>`.
   4. A nested project also uses its parent's folders plus its relative path.
   5. The project with the longest folder that holds the record's cwd wins.
4. Two projects can use the same folder path inside their containers.
   The shared volume can't tell them apart, so both lists show the record with `sharedPath: true`.
5. ACC leaves out its own SDK sessions.
   It knows their session IDs from the conversations table.
   It also leaves out every record whose entrypoint starts with `sdk`, such as `sdk-ts`, because the other ACC instance writes those too.
   Add `?includeSdk=1` to see them.
6. One list reads at most the 300 newest record files of the project.

### What Claude Code needs to resume a copied record

A test on 2026-12-23 used Claude Code 2.1.357 in a throwaway container without credentials.
A missing session ends with "No conversation found", and a found session reaches the API call, so the test needed no Vertex calls.

1. Claude Code found a session by its ID in any record folder under `~/.claude/projects`.
   It found a record in `-workspaces-other` while it ran in `/workspaces/demo`.
2. It did not need the `cwd` inside the record to match.
   A record whose lines named the Windows path `c:\Users\example\workspace\demo` resumed in `/workspaces/demo`.
3. It appended the new turn to the same file and linked the new prompt to the last earlier message.

ACC therefore copies a host record without changes.
It still writes the copy under the runtime's encoded folder name, as spec section 6.15, item 3, says.
That folder is what the VS Code extension lists, and an older Claude Code may need it.

### Continuing a conversation

1. ACC refuses a live conversation with 409 and `code: "live"` until the request sets `confirmLive`.
   A conversation is live when its record changed in the last 10 minutes or when an open outside prompt names its session ID.
   The prompts table already has `outside_session_id`, which the outside-session hook (M10) fills.
   `HistoryServiceOptions.liveProbe` is a hook point for anything else that M10 knows, such as a waiting hook process.
2. ACC starts the project's runtime and looks for the session in the runtime's Claude storage.
   1. A record that the runtime already holds is resumed in place, with no copy (spec section 6.15, item 3a).
   2. Otherwise ACC reads the record in its own container and writes the copy inside the runtime.
      The copy goes to `<runtime Claude folder>/projects/<encoded working folder>/<sessionId>.jsonl`.
      The first exec writes a temporary file from stdin, and a second exec checks its size before it renames it.
      ACC never replaces an existing file.
3. ACC creates a conversation with the origin `imported`, the same session ID, and the runtime's project folder as its cwd.
   The conversation has no task.
4. ACC imports the record's user and assistant messages into the messages table.
   1. A prompt that Dave typed gets the origin `dave`. Tool results and replies keep `sdk`.
   2. Helper lines, meta lines, and bookkeeping lines are skipped.
   3. Each message keeps the record's UUID in `sdk_uuid` and carries `acc_import` with its source and time.
5. The next message resumes the same session ID through the session manager.
   The request may hold `message` to send it at once.
6. The host copy stays unchanged. ACC never writes the host's records or the volume from its own container.

### Continue in VS Code and bring back

1. `POST /api/conversations/:id/vscode` hands a conversation to VS Code.
   1. A reply in progress makes ACC wait, up to `waitSeconds` (600 by default).
      With `whenBusy: "stop"`, ACC stops the reply instead.
      An open prompt answers 409 with `code: "prompt_open"` unless the request says `stop`.
   2. ACC ends its Claude process and sets the state to `in_vscode`.
   3. ACC records the runtime record's size as the offset for the return.
   4. The answer holds the `vscode://` link, the command `claude --resume <sessionId>`, and `resumeCommandFallback`.
      The fallback names ACC's Claude binary in `/tmp/acc` and is set only when the container has no `claude` on its PATH, as in ACC containers.
2. A repo dev container gets the `dev-container+<hex>` link. The hex holds `{"hostPath", "configFile"}` as JSON.
   An ACC container gets the `attached-container+<hex>` link with `{"containerName":"/<name>"}`.
   The link's path is the conversation's folder, which is the task's worktree for a task conversation.
   `alternateUrl` holds the older dev container form with the hex of the host path alone.
   Every link has `verified: false` and a note, because Dave has not tested the formats (spike 8, item 5).
3. `POST /api/conversations/:id/bring-back` brings the conversation back.
   1. It answers 409 with `code: "live"` while the conversation looks live in VS Code.
      The record counts only when it grew since the handoff and changed in the last 10 minutes.
      `confirmLive: true` overrides the rule, because Dave may close VS Code sooner.
   2. ACC reads the record from the handoff offset through `docker exec` in the runtime.
      It stores the new messages with `acc_import.source` set to `vscode`, and it skips any UUID that is already stored.
   3. The state becomes `idle`. The next message resumes the same session ID, so ACC measures the conversation as one (spec section 6.19, item 2).
4. While a conversation is in VS Code, ACC refuses new messages with 409.

### History API

1. `GET /api/projects/:id/history` returns `{ projectId, hostAvailable, containerAvailable, conversations }`.
   Each entry has `source`, `sessionId`, `firstPrompt`, `title`, `startedAt`, `updatedAt`, `sizeBytes`, `cwd`, `entrypoint`, `live`, `liveReasons`, `continuedConversationId`, and `sharedPath`.
   The newest record comes first.
2. `POST /api/projects/:id/history/continue` with `{ source, sessionId, confirmLive?, message? }` continues one.
   It answers 201 with `{ conversation, imported, copied, runtimeRecordPath }`.
   It answers 200 with `alreadyContinued: true` when ACC already continued the session.
3. `POST /api/conversations/:id/vscode` with `{ whenBusy?, waitSeconds? }` hands the conversation to VS Code.
4. `GET /api/conversations/:id/vscode` returns the last handoff's link and commands while the conversation is in VS Code.
5. `POST /api/conversations/:id/bring-back` with `{ confirmLive?, message? }` brings it back.
6. `GET /api/conversations?projectId=<id>&taskId=none` lists the project's conversations without a task (spec section 6.16, item 2).
7. The bus carries `conversation.history_imported` with `{ conversationId, count, source }` after an import or a return.
   The browser reloads the chat when it sees it.

### Live history test

`test/live-history.test.ts` passed on 2026-12-23 with `claude-haiku-4-5` and Claude Code 2.1.357.

1. ACC copied a synthetic host record into the container at `/home/vscode/.claude/projects/-workspaces-demo/<id>.jsonl`.
2. ACC resumed it with the same session ID, and the agent named the code word from the copied turn.
3. The handoff ended ACC's process and returned the attached-container link and both commands.
4. A `claude --resume <id> -p` run inside the container added a turn with a second code word, under the same session ID.
5. The bring-back answered 409 at first, because the record had just changed. With `confirmLive`, it stored the new messages.
6. The next ACC message resumed the same session, and the agent named both code words.

## Database migrations

1. Migrations live in `src/server/db/migrations/` and are named `NNN_name.sql`.
2. The runner applies them in numeric order. Each one runs in its own transaction.
3. The `schema_migrations` table records each applied migration.
4. Never edit a migration that has shipped. Add a new one with the next number.
5. `001_core.sql` creates the core tables from spec section 6.18.
   `005_tasks.sql` adds task columns for the work mode, worktree, links, and runtime git version.
   `006_phase3.sql` adds catalog items, permission bundles with the seeded "read-only" and "trial-safe" bundles, and project creation records.
   `004_alerts.sql` adds the runtime, helper state, details, and opened time to the alerts table.
   Later milestones add catalog items, permission bundles, warning signs,
   findings, applied changes, agent suggestions, and trials.
6. `003_sessions.sql` adds the columns that sessions and prompts need.
7. `008_history.sql` adds the `conversation_records` table for imports and the VS Code handoff.
8. `009_review.sql` adds warning signs, findings, applied changes, project agents and skills, the classifier's cache, the judge's schedule, and the judge's runs.
9. `010_trials.sql` adds the usage record columns of milestone M14 and one task record per task.
   It also adds advisor runs, agent suggestions, trials, trial cases, trial runs, and adopted agents.
   It rebuilds `findings` so that the source `adoption` is allowed. The rebuild keeps every reference to a finding.
   Its last step changes the built-in "trial-safe" bundle's `Glob` and `Grep` rules to `Glob(./**)` and `Grep(./**)`. It keeps the bundle's description and Dave's other rules.
10. `013_accounts.sql` adds the `accounts` table and the two account columns of `projects`.
    `accounts/migrate.ts` then converts the older data. See "The account conversion" below.
11. `014_permission_mode.sql` adds each conversation's permission mode and the mode that returns after a plan.

## Model IDs on Vertex

These IDs were tried against a Vertex project in region `global` on 2026-12-23.

1. `claude-haiku-4-5` works. It is the indexer's default.
2. `claude-haiku-5-5`, `claude-haiku-5`, `claude-haiku-5-0`, `claude-haiku-4-6`, and `claude-haiku-4-8` return 404.
3. `claude-sonnet-5` works. The Phase 2 spikes also confirmed `claude-sonnet-5-6`, which is the default.
4. `claude-opus-5-5` works. A live call on 2026-12-31 confirmed `claude-opus-5-6`, which is the default.

The settings table stores the IDs under `models.haiku`, `models.sonnet`, and `models.opus`.

## API

1. `GET /api/health` returns the instance and version.
2. `GET /api/projects` lists the projects that Dave added and has not removed.
3. `GET /api/projects/:id` returns one project.
4. `PATCH /api/projects/:id` edits `description`, `keywords`, or `descriptionLocked`.
   An edit to the description or keywords locks them against the indexer (spec section 6.3, item 5).
5. `GET /api/search?q=` searches with FTS5 and ranks by bm25.
   Every word must match first. If nothing matches every word, any word may match.
   Each word also matches as a prefix.
6. `GET /api/index` returns the indexer's status.
7. Milestone M19 removed `POST /api/index`. The indexer refreshes only the added projects, at startup and every 10 minutes.
   The section "Projects are added, never scanned (milestone M19)" lists the routes that add and remove projects.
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
10. `accountOf(project)` returns the project's version-control account, or null for none. An account that no longer fits the remote also gives null.
    `loginMount(account)` in `runtime/constants.ts` gives the one login volume that the project's container mounts.
    A NAS account has no such volume, because its key stays in ACC's own container.

A `RuntimeHandle` has these fields.

1. `kind` is `devcontainer` or `acc`.
2. `containerId` and `containerName` name the container.
3. `remoteUser` and `remoteHome` give the user that agents run as.
4. `workspaceFolder` is the folder a session opens by default.
5. `projectFolder` is the project folder inside the container. It differs from `workspaceFolder` only when a repo dev container mounts a parent folder.
6. `arch` is `x64` or `arm64`, and `libc` is `glibc` or `musl`. They pick the Claude binary (spec section 6.6, item 3).
7. `gitVersion` and `gitSupportsRelativeWorktrees` serve the worktree rule in spec section 6.13.
8. `startedByAcc` is true when this instance started the container.

### Adapters for other milestones

`src/server/runtime/adapters.ts` lets the runtime manager serve the interfaces of M4 and M5.
`createContext` wires them by default. Tests can still inject fakes through `runtimeExec`, `runtimeSource`, `runtimeGit`, and `commandExecutor`.

1. `RuntimeMonitorAdapter` is the auth monitor's `RuntimeSource` and `RuntimeExec`.
   1. `list()` returns each running container that ACC knows, with its projects and the names of its gcloud, gh, sf, and Bitbucket volumes.
      Runtimes that mount the same gcloud volume therefore share one sign-in alert (spec section 6.8, item 4).
   2. `exec()` runs a check as the container's remote user. It rejects when the container is gone or the command times out.
   3. `forProject(projectId)` returns one project's running container in the same form. `AppContext.runtimeMonitor` exposes it.
2. `RuntimeTaskAdapter` is the task service's `RuntimeGitProbe` and `CommandExecutor`.
   1. `gitVersion()` answers from the stored handle. Otherwise it starts the container and waits up to 20 seconds. An unknown version gives `null`, so the task service picks absolute worktree paths.
   2. `run()` runs a command in the project's container.
      A `gh` command runs as the project's own account (spec sections 6.10 and 6.13, item 1.3).
      The shell in the container reads the token with `gh auth token --user <login>` and passes it as `GH_TOKEN`, so the token never leaves the container.
      A project without a GitHub account gets a 503 error instead.
3. `connectRuntimeEvents()` subscribes to two events.
   1. `task.created` starts the task's container in the background (spec section 12, item 39). A failure is logged and never thrown.
   2. `runtime.ready` runs `auth.monitor.beforeFirstConversation()` in the new container (spec section 6.8, item 2).
4. The manager publishes `runtime.ready` when a container becomes ready and `runtime.failed` when a start fails.
   The alert wiring raises and resolves `runtime_failed` alerts from them.
   `runtime.ready` fires only when the container started or changed, because the alert wiring re-arms the sign-in checks on it.
5. The session manager (M3) awaits the sign-in checks before a conversation starts.
   It calls `auth.monitor.beforeFirstConversation(await runtimeMonitor.forProject(projectId))`.
   The monitor runs the checks once per container start and returns the stored results after that.
6. Under Vitest, `createContext` uses a Docker runner that refuses every command.
   It does so unless a test injects `dockerRunner` or sets `ACC_DOCKER_TESTS=1`.
   A test therefore never reaches the real Docker daemon by accident.
   In that mode, `task.created` does not start a container.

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
   It mounts only the project folder, the two shared volumes, at most one login volume (the one of the project's own GitHub or Bitbucket account), and the host's global `CLAUDE.md` and `style-examples.md` read-only.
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
4. A definition file can add only the `sf-config` volume. The core mounts always come from code.
   ACC drops an older definition's mount of a shared Bitbucket login, because a login comes only from the project's own account.
5. Any project may use the Salesforce template and each add-on. Dave confirmed this for Salesforce on 2026-12-25.
   A Bitbucket project gets its login without the Bitbucket add-on, which now only prepares the folder.
6. A container that still mounts another account's login never serves a project. ACC replaces it, or refuses it with a reason when the container is in use.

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
   With `"confirm": true` it writes the files. Milestone M17 made the confirm call carry the preview's `planKey`.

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
   4. They label every container and image `acc.test=true` and `acc.test.owner=m2-<pid>`.
      Every volume name starts with `acc-test-m2-<pid>-`, and the image tag is `acc-runner:test-m2-<pid>`.
   5. At the end they remove only resources that carry their own owner label.
      Other agents' `acc.test` resources on the same daemon stay untouched.
3. Add `ACC_DOCKER_PLAYWRIGHT=1` to also build the Playwright add-on and launch Chromium in the container.
### Tasks, branches, and files (spec section 6.13)

1. `GET /api/projects/:id/tasks` lists the project's tasks.
2. `POST /api/projects/:id/tasks/preview` returns what the start button will do.
   The body holds `name`, and optionally `description`, `doneCriteria`, `mode`,
   `branch`, `base`, `modelPin`, `asanaUrl`, `issue`, and `asanaTaskGid`.
   An `asanaTaskGid` copies the Asana task's title and notes into the first-message seed (spec section 6.13, item 1.2).
   The preview then also returns `asanaTask` and `firstMessageSeed`.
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
11. `POST /api/tasks/:id/done` also removes the task's worktree and branch when the
    agent changed nothing and the task is not in use (spec section 6.13, items 13 to
    18). `src/server/tasks/empty-worktrees.ts` makes the same check once an hour for
    tasks that were idle for 7 days. The next message recreates both.
    `POST /api/tasks/:id/worktree/remove` with `{"confirm": true}` removes a done task's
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
| `prompt.updated` | `{ promptId, helpersActive?, answerInVscode?, explanation? }` | M3 | Updates the prompt's alert. `answerInVscode` marks an outside prompt whose hook timed out. `explanation` (Phase 9) only tells the browser to reload the prompt, and the alert ignores it. |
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
6. The browser terminal calls `ctx.auth.reminders.recordSignIn(now, 'terminal')` when a Google sign-in exits with code 0.
   The section "Browser terminal for sign-in (milestone M21)" describes it.
7. The settings live in the settings table under keys that start with `signin.`.

## Daily instance

`docs/build/DAILY.md` is the operator guide. This section covers what a builder needs.

### The image and the dev container image

Spec section 6.17, item 2, says that the compose service uses the same image as the dev container.
`deploy/Dockerfile` follows that as closely as Docker allows.

1. Both images start from `mcr.microsoft.com/devcontainers/base:bookworm` with the user `vscode`.
2. Both install the gcloud CLI from Google's apt repository and create the same volume mount targets.
3. The dev container gets Node 22, the GitHub CLI, and the Docker CLI from dev container features.
   Only the devcontainer CLI or VS Code can apply features, and Docker Compose cannot.
   `deploy/Dockerfile` therefore installs the same tools with plain steps.
   Node comes from the official `node:22-bookworm-slim` image.
   The Docker CLI, buildx, compose, and the GitHub CLI come from their vendors' apt repositories.
4. The daily image adds the devcontainer CLI, the built app in `/opt/acc/app`, the four Linux Claude binaries, and an entrypoint.
5. The daily image leaves out the Claude Code feature.
   `/usr/local/bin/claude` links to the image's own Claude binary instead.
6. `.devcontainer/Dockerfile` stays unchanged.
   A change to its apt packages or mount targets should be repeated in `deploy/Dockerfile`.

One shared base file would remove that duplication.
It would need a change to the dev container files, so this milestone did not make it.

Nothing in the Dockerfile names an architecture.
The image builds on x64 and arm64.
Only the x64 build was tested.

### Claude binaries (spec section 6.6, item 3, and section 11, item 19)

npm installs only the SDK platform package for the machine that builds.
The image therefore fetches all four Linux packages with `npm pack` in its own build stage.

1. The SDK version comes from `package-lock.json`.
   Until the SDK is a dependency, the build argument `CLAUDE_AGENT_SDK_VERSION` supplies it. Its default is `0.3.357`.
2. `deploy/claude-bins.mjs fetch` checks each binary's size and SHA-256 against the SDK's `manifest.json`.
   A mismatch fails the build.
3. The folder `ACC_CLAUDE_BIN_DIR` (`/opt/acc/claude-bin` in the image) has this layout:

   ```text
   /opt/acc/claude-bin/
     manifest.json             the SDK's manifest, with the Claude Code version and the checksums
     sdk-version               the SDK version, such as 0.3.357
     linux-x64/claude          glibc, x86_64
     linux-arm64/claude        glibc, aarch64
     linux-x64-musl/claude     musl (Alpine), x86_64
     linux-arm64-musl/claude   musl (Alpine), aarch64
   ```

4. The session manager picks `linux-<arch>` from `uname -m` in the project's container.
   `x86_64` maps to `x64`, and `aarch64` maps to `arm64`.
   It adds `-musl` when `/lib/ld-musl-*` exists in the container (spike 3).
5. The session manager should read the Claude Code version from `manifest.json` for the name `/tmp/acc/claude-<version>`.
   It can check a copy with the manifest's `checksum` for that platform.
6. When `ACC_CLAUDE_BIN_DIR` is unset, as in the dev container, the session manager can fall back to the SDK platform package in `node_modules`.
   That fallback serves only the dev container's own architecture.
7. The build replaces the binary in npm's installed platform package with a link to the checked copy.
   This saves about 330 MB once the SDK is a dependency.
   The link is made only when the package's version equals `sdk-version`.
8. `node /opt/acc/claude-bins.mjs verify /opt/acc/claude-bin` checks the folder again inside a running container.

### The listen address (spec section 10, item 1)

The server binds `127.0.0.1` everywhere except in the daily instance's container.
Docker forwards a published port to the container's own interface, so the server must bind `0.0.0.0` there.
`src/server/listen-host.ts` enforces these rules.

1. `ACC_LISTEN_HOST` must be `127.0.0.1` or `0.0.0.0`.
   Any other value stops the server at start.
2. `0.0.0.0` also needs `ACC_PUBLISHED_ON_HOST_LOOPBACK=1`.
3. `0.0.0.0` also needs `/.dockerenv` or `/run/.containerenv`, which mark a container.
4. Before it listens, the server runs `docker inspect` on its own container.
   It refuses to start when a binding of its port uses an address other than `127.0.0.1` or `::1`.
   It also refuses when the container uses the host network or publishes all ports.
   A failed inspect also stops the server, so the check fails closed.
5. The server logs a warning whenever it binds `0.0.0.0`.

`Config.host` stays `127.0.0.1`. It is the address that clients use.
`Config.listen.host` is the address that the server binds.

### The Docker socket

On Docker Desktop for Windows and macOS, the socket inside a container belongs to `root:root` with mode 660.
`deploy/entrypoint.sh` starts socat, which offers a copy at `/var/run/docker.sock` that only `vscode` can use.

socat runs with `-t 86400`.
By default socat closes a connection half a second after one side stops sending.
The docker CLI stops sending on a `docker exec` without `-i`.
socat's default therefore cuts off the output of any such command that runs longer than half a second, and the exit code becomes 0.

The dev container's own socket proxy, from the `docker-outside-of-docker` feature, has this fault today (seen on 2026-12-23).
In the dev container, `docker exec <container> sh -c 'sleep 1; echo hi'` prints nothing and exits 0.
Code that runs `docker exec` in the dev container must either keep stdin open with `-i` or call the Engine API directly.
`deploy/smoke-test.mjs` calls the Engine API for this reason.

### The smoke test

`node deploy/smoke-test.mjs` builds the image as `acc-test-daily:test` and runs it with the real `compose.yaml`.
It adds a test override, a test env file, five empty `acc-test-*` volumes, and port 4397.
It never calls Vertex, because `ANTHROPIC_VERTEX_PROJECT_ID` is empty and no gcloud login is mounted.

It checks these things.

1. `/api/health` answers through `host.docker.internal:4397`.
2. Docker publishes the port only on `127.0.0.1`, and the container carries the app labels.
3. The server runs as `vscode`, and `docker ps` and a slow `docker exec` work inside the container.
4. git is 2.48 or later. Node 22, gh, gcloud, the devcontainer CLI, buildx, and compose run.
5. `TZ` reaches the container.
6. All four Claude binaries match the manifest, and the native binary runs.
7. A fresh instance is not set up, and its system checks pass.
8. The preview route reads the fixture project, which proves that the workspace bind mount works.
   Adding the project answers 409 and names the provider and version control checks, because the test has no login.
9. The host's `CLAUDE.md` is mounted read-only.
10. A saved setting survives a container restart and a new container.
11. With an empty `HOST_WORKSPACE_DIR` in the container, ACC detects the host path, proves it, and uses it without a restart.
    The path survives a restart, and the proof leaves no container behind.
12. The server refuses to start when its port is published on `127.0.0.2`, and it refuses `0.0.0.0` without the flag.

Use `--skip-build` to reuse an image, `--keep` to leave everything running, and `--cleanup-only` to remove what a kept run left.


## Phase 3: catalog, bundles, creation, project settings, and Asana (milestone M9)

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `ACC_CLAUDE_CONFIG_DIR` | `CLAUDE_CONFIG_DIR`, then `/home/vscode/.claude` | The Claude config folder that the catalog scans. The catalog reads `.claude.json` in the same folder for user-level MCP servers. |
| `ACC_SSH_DIR` | `/home/vscode/.ssh` | The folder for ACC's NAS key. In ACC's container it is the `acc-ssh` volume (spec section 6.11, item 5). |

Under Vitest, the context uses safe defaults unless a test injects its own values.

1. The catalog scans an empty folder in the test's data folder.
2. The NAS key goes to `<data dir>/ssh`.
3. The SSH, GitHub, and push executors refuse every call.
4. The Asana fetch refuses every call.

### Safety rules in code

1. ACC writes a project file outside `projects/` only through `POST .../settings/apply`.
   The apply call must carry the plan key of a preview of the same change.
   ACC plans again from the files on disk and answers 409 with the new preview when anything changed (CLAUDE.md rule 2).
2. A settings write refuses any path whose real location leaves the project folder, such as a `.claude` link.
3. ACC never writes `.claude/settings.local.json`.
4. Creation writes only inside `projects/<slug>/`.
   It writes `containers/<slug>/` through the runtime manager's `setDefinition`, after the creation preview showed the files.
5. A GitHub repo needs its own confirmation.
   The create call must send `confirmGitHubRepo` with the exact `owner/name` from the preview (spec section 6.11, item 5).
6. A project can use only its own accounts. The version-control account must be of the kind that the project's remote needs (Phase 8 spec section 5.4).
7. ACC pushes a created project's first commit, and it pushes to the NAS when Dave confirms a preview (spec section 6.11, items 6 to 10). It never pushes on a schedule and never forces a push.
8. ACC's own container runs the NAS command, `gh repo create`, and the first push.
   For GitHub, it reads only the token of the project's own account with `gh auth token --user <login>` and passes it as `GH_TOKEN`.
   The token never appears on a command line or in a log.
9. The catalog stores only the names of an MCP server's env variables and headers, never their values.
   A created project's `.mcp.json` gets `${NAME}` placeholders instead.
10. The Asana client can send only GET requests. Its fetch wrapper throws before the network for any other method or any body (CLAUDE.md rule 7).
11. Asana tokens live, keyed by account ID, in `<data dir>/asana-tokens.json` with mode 600, never in SQLite (spec section 6.10, item 9). No route returns a token.

### Catalog and bundles API (spec section 6.12, items 1 to 3)

1. `GET /api/catalog` lists catalog items with `{ items, lastScan }`.
   It scans first when the table is empty and no scan has run in this process.
   The optional query fields are `kind`, `state`, `plugin` (a plugin key), `q`, and `includeMissing=1`.
   Items that the last scan no longer found are left out unless `includeMissing=1` is set.
   The list is ordered by kind, then by plugin, then by name.
2. `POST /api/catalog/scan` scans the Claude config folder now and returns `{ result }`.
   The result holds `scannedAt`, `added`, `updated`, `missing`, `seededApproved`, and `warnings`.
3. The first scan that finds the `github-workflow` or `impeccable` plugin approves it (spec section 6.12, item 2).
   A later rescan never changes a review state.
4. `GET /api/catalog/:id` returns `{ item, children }`.
   For a plugin, `children` holds the plugin's skills, agents, and MCP servers.
5. `PUT /api/catalog/:id/review` takes `{ state, note? }` and returns `{ item }`.
   The state is `unreviewed`, `approved`, or `rejected`.
   A missing note keeps the current note. A `null` note clears it.
6. `GET /api/bundles` returns `{ bundles }`, ordered by name.
7. `GET /api/bundles/:id` returns `{ bundle }`.
8. `POST /api/bundles` takes `{ name, description?, allow?, deny? }` and returns 201 with `{ bundle }`.
   A bad rule gives a 400 response with `{ error, problems }`, and `problems` lists every bad rule.
   A name that another bundle already uses, in any letter case, gives a 409 response.
9. `PATCH /api/bundles/:id` takes any of `name`, `description`, `allow`, and `deny`, and returns `{ bundle }`.
   Renaming a built-in bundle gives a 409 response.
   Dave can still edit the rules and description of a built-in bundle.
10. `DELETE /api/bundles/:id` returns `{ deleted: true }`.
    Deleting a built-in bundle such as "trial-safe" gives a 409 response.
11. `POST /api/bundles/validate` takes `{ allow, deny }` and returns `{ problems, warnings, normalized: { allow, deny } }`.
12. The bus carries `catalog.scanned`, `catalog.reviewed`, and `bundle.changed`.

### Project creation API (spec section 6.11)

1. `POST /api/creation/preview` takes the creation form and returns `{ preview }`. It writes nothing.
   1. The form holds `name`, `slug` (optional), `description`, `instructions`, `kind` (`code` or `topic`), `vcAccountId`, and `asanaAccountId`.
   2. It also holds `remote` (`github`, `bitbucket`, or `nas`), `template` (`none`, `node`, `python`, or `salesforce`), and `addons`.
   3. It also holds `catalogItems` (catalog keys) and `bundles` (names or IDs).
   4. The preview lists every file with its contents, every git command, the remote and its commands, the push, and the container definition.
   5. It also holds `enabledPlugins`, `mcpServers`, the merged `permissions`, plain-English `actions`, `warnings`, `problems`, and `planKey`.
2. Only approved catalog items may be chosen. A skill, an agent, or a plugin's MCP server enables its plugin, and that plugin must be approved too.
   A user-level MCP server goes into `.mcp.json`.
3. Creation needs a version-control account of the remote's kind with a commit name and email, because ACC pushes the first commit with it.
   The Asana account is optional. Any project may use the Salesforce template.
4. `POST /api/creation` takes the form plus `planKey`, and `confirmGitHubRepo` for a GitHub remote.
   1. It answers 409 with `{ error, preview }` when the preview has problems or the plan changed.
   2. It answers 400 when a GitHub remote lacks the matching `confirmGitHubRepo`.
   3. Otherwise it answers 201 with `{ result, preview }`. It answers 500 when the files or the first commit failed.
   4. `result` holds `creationId`, `status` (`created`, `partial`, or `failed`), `projectId`, `folder`, `remoteUrl`, and `steps`.
   5. Each step is `files`, `git`, `remote`, `push`, `index`, or `definition`, with `ok` and a full-sentence `message`.
   6. A failed remote or push leaves a `partial` project with its files and first commit. The push is skipped when the remote failed.
5. Creation writes `CLAUDE.md`, `.claude/settings.json`, `.gitignore`, and `.mcp.json` when MCP servers were chosen. It writes no `.devcontainer/`.
6. The repo gets a local `user.name` and `user.email` from the version-control account (spec section 2, item 5) and one commit on `main`.
7. A NAS remote is `ssh://<user>@<host>[:<port>]<base>/<slug>.git`. The NAS command stops when that folder exists.
8. `GET /api/creation` lists creation records, newest first.
9. The bus carries `project.created`.

### NAS keys (spec section 6.11, item 5, and Phase 8 spec section 5.3, item 3)

Each NAS is an account. The account routes save its host, user, port, and base path, and they make its key.

1. Each account has its own key folder, `<ACC_SSH_DIR>/acc-nas-<account ID>/`. Dave confirmed this on 2026-12-25.
   An account that came from the older settings keeps its files in `ACC_SSH_DIR` itself.
2. ACC writes the ed25519 key with Node's crypto in OpenSSH's format, so it needs no `ssh-keygen`. The private key never leaves the server.
3. An existing key gives a 409 response unless the body is `{ "replace": true }`.
4. Values that could break an SSH command give a 400 response.
5. The account's check signs in over SSH and checks git and the base path.
   A failed check lists the steps to enable SSH and the Git Server package on the Synology.

### NAS host key pinning (milestone M23, spec section 12, item 73)

ACC never accepts a NAS host key on its own (Dave's decision of 2026-12-23,
"remember it"). Dave checks the key once on the account's card and trusts it.
After that, every SSH command ACC makes to the NAS, the account check, the
bare-repo create, every push, and a volume clone, refuses to run unless
the NAS still offers that exact key. The trusted key lives as one
`known_hosts` line in `acc_known_hosts`, next to the account's own key, never
in SQLite.

1. `GET /api/accounts/:id/host-key` runs `ssh-keyscan` against the account's
   host and port. Its `status` is one of `no-key`, `match`, `changed`, or
   `scan-failed`, and `ok` is `true` only for `match`. A changed key names both
   the old and the new fingerprint. Checking never changes what ACC trusts.
2. `POST` on the same path takes the `fingerprint` that Dave saw. ACC scans
   again and answers 409 when the NAS now offers another key.
3. A change of the account's host or port removes the trusted key, so the next
   NAS action needs a fresh check and trust.
4. Every real SSH command goes through `NasConnection.requireTrustedHostKey()`
   first, which throws with the same message `checkHostKey()` would show, so
   a missing or changed key surfaces as a clear step failure instead of a raw
   SSH error.
5. `executors.ts`'s `sshOptions()` uses `StrictHostKeyChecking=yes` with that
   same `acc_known_hosts` file, for both the connection test and ACC's own
   git push. The volume clone (milestone M19, which runs inside a throwaway
   container) gets the trusted line on stdin ahead of the private key and
   writes it to its own temp file with the same strict setting.

### Existing projects on the NAS (spec section 6.11, items 8 to 10)

`src/server/nas-projects/` holds this feature, and `src/web/components/NasPanel.tsx` shows it on the project page.

1. `GET /api/projects/:id/nas` returns `status`. Its `mode` is `link`, `push`, or `none`. It never reaches the NAS.
2. `POST /api/projects/:id/nas/link/preview` and `POST /api/projects/:id/nas/link` put a project without an `origin` on the NAS.
   The body takes `accountId`, `repoName`, and `includeSecrets`.
3. `POST /api/projects/:id/nas/push/preview` and `POST /api/projects/:id/nas/push` push one `branch`.
4. Each action call also takes the preview's `planKey`. ACC plans again and answers 409 with the new preview when anything changed.
   Otherwise it answers 200 with `result`, which holds `ok` and the `steps`.
5. `clean-repo.ts` makes a temporary bare repo that borrows the project's commits through git's `alternates` file.
   Every git command that uses the NAS key runs there. An agent can write to the project's own `.git/config`, and that file could send the push to another repo or run a program.
   `project-git.ts` reads the project's repo, and no git command that writes runs in it. `safe-dir.ts` makes ACC's own small changes there and follows no symbolic link.
6. `leave-out.ts` holds the patterns for dependency folders and the names that suggest a secret.
7. ACC builds the first commit in its own repo outside the folder, and then renames the finished repo to `.git`. A failure before that leaves the folder as it was. A failed NAS step keeps the commit, and the panel offers the action again.
8. `test/nas-projects.test.ts` and `test/e2e/nas.spec.ts` run real git against a fixture folder. A stand-in for `ssh` runs each remote command locally.

### Project settings API (spec section 6.12, items 4 and 5)

1. `GET /api/projects/:id/settings` returns `{ settings }`.
   1. It holds the parsed `.claude/settings.json`, `.claude/settings.local.json` (read-only), `.mcp.json`, and `CLAUDE.md`.
   2. It holds the installed plugins with their skills and agents, the project's own skills and agents, and the MCP servers.
   3. It holds the permissions, the provider, the two account IDs, the remote, and the runtime choice.
   4. It holds ACC's project rules, project permission rules, production targets, and the creation record.
   5. Milestone M17 added `GET /api/projects/:id/settings/effective`, which reads the running runtime's effective setup.
2. `POST /api/projects/:id/settings/preview` takes a change and returns `{ preview }`. It writes nothing.
   1. The change may hold `enablePlugins`, `disablePlugins`, `addBundles`, `addAllow`, `addDeny`, `removeAllow`, `removeDeny`, `addMcpServers`, `removeMcpServers`, and `claudeMd` (the full new text).
   2. The preview holds `description` (one sentence per change), `files` (each with `path`, `existed`, `before`, `after`, and a unified `diff`), `warnings`, `problems`, and `planKey`.
   3. Only approved catalog items can be added. Other keys in `settings.json` stay as they are.
3. `POST /api/projects/:id/settings/apply` takes the same change plus `planKey` and returns `{ preview, written }`.
   It answers 409 with `{ error, preview }` when a file changed since the preview or the preview has problems.
4. These calls change only ACC's database. Each one returns `changes`, a list of `{ field, before, after }`.
   1. `PUT /api/projects/:id/accounts` takes `{ vcAccountId?, asanaAccountId? }` and returns `{ project }` instead of `changes`. It is one of the account routes.
   2. `PUT /api/projects/:id/settings/provider` takes `{ provider }`. It is null for the default, or `{ kind: "vertex", projectId?, region?, model? }`.
   3. `PUT /api/projects/:id/settings/production-targets` takes `{ targets }`. Each target is `{ kind, value, note? }`, and the kind is `salesforce-org` or `other`.
   4. `GET` and `POST /api/projects/:id/settings/rules` list and add ACC project rules. `PATCH` and `DELETE` on `.../rules/:ruleId` change and remove one.
   5. `GET` and `POST /api/projects/:id/settings/permission-rules` list and add project permission rules with `{ behavior, rule }`. `DELETE` on `.../permission-rules/:ruleId` removes one.
5. The bus carries `project.settings_changed` and `project.updated`.

### Asana API (spec section 6.10, items 8 to 10)

The account routes save and check the tokens. See "Accounts (Phase 8)". The Asana module itself only lists tasks.

1. `GET /api/asana/tasks?account=<account ID>` and `GET /api/projects/:id/asana/tasks` return `{ tasks, workspace }`.
   Each task is `{ gid, name, notes, url, dueOn, workspaceGid }`. A project uses the workspace of its own Asana account.
2. A project without an Asana account gets a 400 response. A missing token or workspace, or a refused token, gets a 409 response.
   A task that the token can't see gets a 404 response. ACC answers 503 when Asana fails or can't be reached.

### Tests

1. `test/catalog.test.ts` covers the scanner, the seed, review states, bundles, and rule validation.
2. `test/creation.test.ts` covers the creation preview, the plan key, the files, the commit identity, the NAS and GitHub commands, and the push. `test/accounts.test.ts` covers the NAS keys.
3. `test/project-settings.test.ts` covers the settings view, preview and apply, the 409 for a stale plan, and the database-only settings.
4. `test/asana.test.ts` covers the GET-only client, the token file, and the task start from an Asana task.
5. Every test uses fixture folders in the system temp folder and fake executors. No test reaches SSH, GitHub, Asana, or a push.

## Outside-session hook (milestone M10)

Spec section 6.7, items 6 to 15, describes the hook.
Spikes 2, 6, and 7 in `docs/spikes/2026-12-23-phase2-spikes.md` settled its language, its address, and its time limit.

### The hook program

`src/hook/permission-hook.cjs` is one CommonJS file with no dependencies.
It runs on Node 20 or later.

1. It exits at once with code 0 and no output when `ACC_MANAGED=1` is set.
2. It reads `permission-hook.json` from its own folder.
   The file holds `url`, `secret`, `location` (`container` or `host`), and `instance`.
   The install writes these values, so the hook never guesses where it runs.
3. It reads the `PermissionRequest` input from stdin.
   It posts the session ID, the folder, the transcript path, the tool call, the suggestions, and its hostname to `POST /api/hook/v1/prompts`.
4. It then long-polls `POST /api/hook/v1/prompts/:id/wait`.
   The app holds each wait for 25 seconds.
5. When Dave answers, it prints one line of decision JSON in the form that spike 7 records and exits.
   It copies only `behavior`, `message`, `updatedInput`, and `updatedPermissions` whose destination is `session`.
   It never sets `onFailure`.
6. It ends with code 0 and no output in every other case.
   1. The app is down, rejects the secret, or sends something unexpected.
   2. The app stays unreachable for 60 seconds while the hook waits.
      A shorter outage, such as a restart of the app, does not lose the prompt.
   3. Dave answered in VS Code.
      The hook reads the transcript every 2 seconds.
      It finds the newest `tool_use` with the event's tool name and input that has no result.
      A `tool_result` for that call, or a new prompt from Dave, means the dialog closed.
      When the hook finds no such call within 10 seconds, any new result or prompt counts.
      Inside a helper, it also reads `<session>/subagents/agent-<agent_id>.jsonl`.
   4. Its parent process ended.
   5. It reached its time limit, which is one minute before Claude Code's `"timeout": 259200`.
   6. Claude Code sent it a signal.
   In cases 3 to 6 it first tells the app through `POST /api/hook/v1/prompts/:id/release`.
7. `node permission-hook.cjs --check` sends a test request to `POST /api/hook/v1/ping` and prints the result.
   The host install uses it.

### The app side

1. Every route under `/api/hook/v1/` needs the header `x-acc-hook-secret`.
   The app compares it in constant time.
2. The Host guard in `security.ts` accepts `host.docker.internal` only for those routes and only with a valid secret.
3. Each instance keeps its own secret in the `hook_state` table of its own database (spec section 6.17, item 4a).
4. The service maps the folder to a project (spec section 6.7, item 8).
   1. A host folder maps through `HOST_WORKSPACE_DIR`.
   2. A container folder maps through the container that has the hook's hostname.
      The `acc.project-id` label wins.
      Next comes the bind mount that holds the folder.
      Last comes the `devcontainer.local_folder` label.
   3. The deepest project that holds the folder wins, so a worktree maps to its project.
   4. A folder that maps to no project still raises the prompt, without a project.
5. The broker stores the prompt with source `outside` and publishes `prompt.created` with `source: 'outside'`.
6. Dave answers through `POST /api/prompts/:id/answer`, the same route as for ACC prompts.
   1. "Allow always" returns a rule for the session only and stores no ACC project rule.
   2. The decision is stored in `prompts.hook_decision_json`, so a hook that reconnects still gets it.
7. A release with `closed_elsewhere` or `session_ended` settles the prompt as `closed_elsewhere`, and its alert resolves.
8. A release with `time_limit` or `hook_stopped` sets the status `answer_in_vscode` and publishes `prompt.updated` with `answerInVscode: true`.
   The alert stays open with the "answer in VS Code" label.
9. A sweep every 30 seconds gives the same label to an open outside prompt whose hook has not called for 2 minutes.
   Outside prompts survive a restart of the app, so a hook can reconnect.

### Install routes (spec section 6.7, item 14)

1. `GET /api/hook/status` reports both installs and the last test request from each.
2. `POST /api/hook/install/container/preview` takes `{ "action": "install" }` or `{ "action": "uninstall" }`.
   It may also take `url`.
   It writes nothing.
   It returns each file's change as a unified diff, with the secret hidden, and a token.
3. `POST /api/hook/install/container/apply` takes the same body plus the token.
   It plans again and refuses with 409 when anything changed since the preview.
   It writes `<config dir>/acc-hook/permission-hook.cjs`, `<config dir>/acc-hook/permission-hook.json` with mode 600, and the entry in `<config dir>/settings.json`.
   The merge keeps every other hook and setting, and it replaces an older ACC entry.
   A `settings.json` that is not valid JSON is refused.
4. The dev container entry runs `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/acc-hook/permission-hook.cjs" 2>/dev/null || true` with `"timeout": 259200`.
5. The installed hook calls the instance that installed it.
   The daily instance writes `http://host.docker.internal:4317`.
   The development instance writes its own port and warns that containers reach port 4318 only through a shared network or a published port (spike 2).
6. `GET /api/hook/install/host` returns the host steps for Windows and macOS.
   It includes the paths, the settings fragment, the config text, and the hook program.
   `GET /api/hook/install/host/files/permission-hook.cjs` and `.../permission-hook.json` download the two files.
7. `POST /api/hook/install/host/check` reads the host's settings file when `ACC_HOST_CLAUDE_SETTINGS` names a readable file.
   It also returns the last test request from a host hook.

### Hook tests

1. `test/hook-program.test.ts` runs the hook as a child process against a stub server.
2. `test/hook-server.test.ts` drives the routes with Fastify inject and runs the full round trip against a real server on a spare port.
   Its install tests write only to temp folders.
3. `test/hook-e2e.test.ts` runs a real Claude Code CLI with a temp `CLAUDE_CONFIG_DIR` and a temp `HOME`.
   ACC's install code writes the hook there.
   The test answers the CLI's Bash prompt through the app and checks that the command ran.
   It calls Vertex once or twice with `claude-haiku-4-5`, so it runs only with `ACC_HOOK_E2E=1`.

## Phase 5: catch and improve (milestone M12)

The code lives in `src/server/review/`.
`context.ts` exposes it as `ctx.review`, and `main.ts` calls `ctx.review.start()`.
The shared types live in `src/shared/review.ts`.

### Parts

1. `signs.ts` is the warning-sign script (spec section 6.19, items 4 and 5). It reads only the database.
2. `messages.ts` reads stored messages. It finds Dave's typed messages, tool calls, tool results, and interruptions.
3. `classifier.ts` holds the correction classifier interface and its Vertex version on `models.haiku`.
4. `judge.ts` holds the judge interface, its tool schema, its prompt, and its Vertex version on `models.opus`.
5. `transcript.ts` turns messages into the judge's numbered transcript and cuts large tool outputs.
6. `vertex-call.ts` makes one structured call through `@anthropic-ai/vertex-sdk`.
7. `proposals.ts` previews and applies proposed changes with a plan key.
8. `stats.ts` computes the before and after rates, interactions per finished task, and "always allow" proposals.
9. `project-agents.ts` stores ACC project agents and skills.
10. `settings.ts` holds the review settings with their own defaults.
11. `service.ts` wires the parts together. `routes.ts` holds the HTTP routes.

### Which conversations ACC measures (spec section 6.19, items 1 to 3)

1. ACC measures every conversation whose origin is `acc`.
   A handed-off conversation keeps that origin, and M11 imports its VS Code part into the same messages table.
2. ACC measures an imported host conversation once ACC has run it.
   A message with origin `dave` or `acc` shows that ACC ran it.
3. ACC never measures a conversation whose origin is `outside`.

### How each sign is found

The script runs when the bus carries `conversation.state` with the state `idle`.
Each sign stores the conversation, the kind, the message ID, a one-sentence detail, and a dedupe key.
The pair of conversation and dedupe key is unique, so running the script again finds the same rows.

1. **Interrupted.** The session manager now writes an `acc_note` message with subtype `stop` when Dave stops a running reply.
   Claude Code's own "[Request interrupted by user]" message also counts, which covers the VS Code part.
   A stop note and Claude Code's message with no message of Dave's between them count as one stop.
2. **Corrected.** Every message of Dave's that follows an agent message gets one classifier call.
   The input is the lead's last text before the message and Dave's text.
   `message_classifications` caches the answer by message ID, so a message is classified once.
   A failed call caches nothing, and the next check tries again.
   Each call goes to `usage_records` with kind `acc_call` and agent type `classifier`.
3. **Denied.** A permission prompt with the status `denied` counts. Its message is the assistant message that holds the tool call.
   In the VS Code part, a tool result with Claude Code's "The user doesn't want to proceed with this tool use" text counts when no ACC prompt covers that tool call.
4. **Needless question.** An answered `AskUserQuestion` prompt counts when Dave picked an option whose label or description contains "recommended".
5. **Repeated failure.** A tool result with `is_error: true` is a failure.
   ACC counts each agent (the lead and each helper) and each tool on its own.
   A success of the same tool resets its count. Calls of other tools in between do not reset it.
   A denied or cancelled tool call is not a failure.
   One unbroken run of failures gives one sign, at its third failure.
6. **Outlier.** The conversation's `cost_usd` or `duration_ms` is more than three times the median of the project's last 20 finished conversations that started before it.
   A finished conversation is a measured one that neither runs nor waits and has a cost or a run time.
   The sign needs at least five of them. Its message is the last result message.
7. **Restarted.** The previous conversation is the latest other conversation in the same task that started before this one.
   It went idle at the time of its last message before this conversation started.
   The sign counts when the gap is less than 30 minutes. Its message is Dave's first message.
8. **Compacted mid-task.** A system message with subtype `compact_boundary` counts unless its trigger is `manual`.
   A conversation without a task counts as its own task. A compaction after the task's done time does not count.

### The judge (spec section 6.19, items 8 to 12)

1. A conversation needs a judge run when it has a sign or a flag and the judge never saw it.
   A judged conversation needs a run again only for a flag that Dave added after the last run.
2. The run is due `review.judgeDelayMinutes` (default 30) after the conversation last went idle.
   The due time lives in `review_conversations`, so it survives a restart.
   A conversation that runs or waits gets its due time when it goes idle again.
3. `tick()` runs every 30 seconds after `start()`. It runs the due judges in order until `review.judgeDailyLimit` (default 20) runs have started today.
   The day starts at local midnight of the container's time zone.
   Due runs over the limit stay due and run the next day.
4. The judge receives the inputs of spec section 6.19, item 9.
   1. The transcript numbers each line with the message ID. Tool outputs keep their start and end. Messages that a sign or flag points at are never left out.
   2. The global files come from `ACC_GLOBAL_CLAUDE_MD` and `ACC_GLOBAL_STYLE_EXAMPLES`, which default to `/home/vscode/.claude/CLAUDE.md` and `/home/vscode/.claude/style-examples.md`.
      ACC reads the host copies that its container mounts there.
      Since milestone M18, ACC first tries the copies in the conversation's runtime when that runtime still runs.
   3. The project's `CLAUDE.md` and `.claude/settings.json` come from the task's worktree when it still exists, else from the project folder.
   4. The judge also gets ACC's project rules, project permission rules, and project agents, the task's name, description, done criteria, and link, the signs, Dave's flags, and the project's last 30 dismissed findings.
5. The judge answers by calling the `record_findings` tool. `parseJudgeFindings` drops message IDs and flag IDs that the conversation does not have.
6. A judge finding that names a flag in `flag_ids` takes the flag over. The flag's status becomes `answered`.
7. The cost goes to `usage_records` with kind `acc_call` and agent type `judge`. `pricing.ts` estimates it from list prices, because Vertex returns tokens but no cost.

### Calls to Claude on Vertex

1. The classifier uses `models.haiku` with a forced tool choice.
2. The judge uses `models.opus` with an automatic tool choice and an instruction to call the tool.
   Claude Opus 5.5 rejects a forced tool choice.
3. Neither call sets `strict: true`.
   The live test on 2026-12-23 showed that the Vertex project has an organization policy that rejects structured outputs for `claude-opus-5-5`.
   Vertex counts a strict tool as a structured output.
4. Under Vitest, the default classifier and judge refuse every call. Tests inject fakes with `createContext(config, { review: { classifier, judge, globalFiles } })`.
5. `ACC_LIVE=1 npx vitest run test/live-review.test.ts` runs the live test.
   It makes one classifier call on `claude-haiku-4-5` and one judge call on `claude-opus-5-5` with synthetic text.
6. The prompt explainer (Phase 9) uses `models.haiku` the same way. `ACC_LIVE=1 npx vitest run test/live-explain.test.ts` makes two Haiku calls with synthetic commands.
   On 2026-12-26 the hidden-deletion case came back in 2.2 seconds and named the deletion as a mismatch.

### Proposed changes (spec section 6.19, items 13 to 18)

Apply always shows a preview first. The confirm call carries the preview's `planKey`.
ACC plans again and answers 409 with the new preview when anything changed or the preview has problems.

1. **Project rule.** ACC adds a row to `project_rules` with source `finding`.
   The session manager's system prompt builder already reads that table, so the next session in every worktree gets the rule.
2. **Project permission rule.** ACC adds a row to `project_permission_rules` with source `finding`.
   The preview refuses an allow rule for a command that the baseline deny list blocks.
3. **Project agent or skill.** ACC stores it in `project_agents`.
   `projectAgentsForSession(db, projectId)` in `project-agents.ts` returns the agents as the SDK's `agents` option.
   `projectSkillsForSession(db, projectId)` returns the skills. The SDK takes no skill text, so a later change would deliver them as a local plugin (spec section 11, item 17).
   Since milestone M14, the session manager passes the agents as `options.agents` when it starts a Claude process.
   Since milestone M18, it also delivers the skills as a local plugin in the container.
4. **Permission bundle.** ACC adds the rule to the named bundle through the catalog's bundle store.
5. **Global `CLAUDE.md` or `style-examples.md`.** ACC can't write these files.
   The confirm returns a `manualChange` with the file, the host path, the action (`append` or `replace`), the exact text, and numbered steps.
   The finding's status becomes `awaiting_check`. The check call reads the read-only file and compares the text with whitespace collapsed.
   When the text is there, and a replaced text is gone, the finding becomes applied.
6. **Plugin skill or agent.** ACC finds the plugin in the catalog and reads its marketplace source, such as `{ source: "github", repo: "some-owner/some-plugin" }`.
   It compares that repo with each project's remote as lowercase `host/owner/name`.
   With a match, the preview holds a `taskOffer` with the task's name and description and the task service's own preview.
   The confirm call may carry `taskPlanKey`. Without it, ACC uses the plan key of the task preview inside the offer. The confirm then starts the task.
   Without a match, the preview has a problem, and Dave can dismiss the finding.

### "Always allow" proposals (spec section 6.20, item 3)

1. ACC counts permission prompts with the status `allowed` whose answer was "allow once". Prompts from outside sessions count when they carry a project.
2. Two approvals are of the same kind when they lead to the same rule.
   1. When Claude Code suggested one allow rule, the kind is that rule.
   2. Else, for Bash, the kind is the command prefix: the program and one subcommand word.
      The programs `gh`, `gcloud`, `aws`, `az`, `sf`, `sfdx`, `kubectl`, `docker`, `npm`, `pnpm`, `yarn`, and `git` keep two subcommand words.
      So `gh pr view 3` gives `Bash(gh pr view:*)`, and never the broader `Bash(gh pr:*)`.
   3. Else, for WebFetch, the kind is the URL's host, as `WebFetch(domain:host)`.
   4. Else the kind is the tool alone.
3. After five approvals of one kind in one project, ACC creates one finding with source `always_allow`.
   Its dedupe key keeps it from coming back, even after a dismiss.
4. ACC leaves out a kind that a project rule already allows or that the baseline deny list blocks.
5. Applying it adds an ACC project permission rule. The baseline deny list still applies.
6. ACC checks after every allowed prompt and after every sign check.

### Did the change help? (spec section 6.19, items 19 to 21)

1. Each applied change records its time and the sign kind of its finding.
2. The comparison uses measured conversations in the finding's project. A conversation counts once ACC checked its signs.
3. "Before" is the last 20 that started before the change. "After" is the first 20 that started after it.
4. The rate is that sign's count divided by the number of conversations.
5. With fewer than 10 conversations on either side, the message is "too few conversations to tell".
6. A change without a sign kind, such as an "always allow" rule, has nothing to compare.

### Interactions per finished task (spec section 6.20, item 1)

1. An interaction is a message that Dave sends or a prompt that he answers. A cancelled prompt does not count.
2. Dave's messages include those in the VS Code part of a handed-off conversation.
3. A finished task is a task marked done. Its week starts on Monday in UTC.

### Review API

1. `GET /api/review` returns the whole first view: `openFindings`, `groups`, `conversations`, `applied`, `judge`, and `interactions`.
2. `GET /api/review/count` returns `{ openFindings }` for the header.
3. `GET /api/review/findings?projectId=` returns `{ groups }`. Each group holds a project's open findings, newest first, with Later ones last.
   Open means the status `open` or `awaiting_check`.
4. `GET /api/review/findings/all?status=open,applied&projectId=&limit=` returns `{ findings }` in any status.
5. `GET /api/review/findings/:id` returns `{ finding }`.
6. Each finding holds `summary`, `evidence` (message links), `cause`, `signKind`, `proposal` (null for "no change"), `status`, `source`, `reason`, `laterAt`, and `judgeDueAt` for a flag.
7. A message link holds `conversationId`, `messageId`, `seq`, `taskId`, `projectId`, and a suggested `href`.
   The `href` is `/tasks/<task>?conversation=<id>&message=<message>` or `/projects/<project>?conversation=<id>&message=<message>`.
8. `GET /api/review/conversations?projectId=&limit=` lists conversations with signs or flags, with their signs, flags, and judge state.
9. `GET /api/review/conversations/:id` returns `{ review }` with the signs, the flags, every finding, and the judge state.
10. `POST /api/review/conversations/:id/check` runs the sign check now and returns `{ signs }`.
11. `POST /api/review/conversations/:id/judge` runs the judge now and returns `{ result }`. It answers 409 at the daily limit.
12. `GET /api/review/applied?projectId=` returns `{ changes }`. Each change holds `before`, `after`, and `effect`.
13. `GET /api/review/judge` returns `{ judge }` with `dailyLimit`, `runsToday`, `costTodayUsd`, `limitReached`, `due`, and `lastRun`.
14. `GET /api/review/interactions?projectId=&weeks=12` returns `{ report }` with `overall`, `projects` (each with `weekly`), and `weekly`.
15. `POST /api/messages/:id/went-wrong` with `{ reason }` creates a flag. It answers 201 with `{ finding }`.
    A blank reason gives 400. An outside session gives 409.
16. `POST /api/review/findings/:id/preview` with an optional `{ override }` returns `{ preview }`.
    `override` may change `summary`, `text`, `behavior`, `rule`, `name`, `description`, `tools`, `model`, or `replaceText`.
    The preview holds `description` (full sentences), `before`, `after`, `acc`, `manualChange`, `taskOffer`, `warnings`, `problems`, and `planKey`.
17. `POST /api/review/findings/:id/apply` with `{ planKey, override?, taskPlanKey? }` returns `{ finding, status, appliedChangeId, manualChange, taskId }`.
    The status is `applied` or `awaiting_check`. A changed plan or a preview with problems gives 409 with `{ error, preview }`.
18. `POST /api/review/findings/:id/check` returns `{ done, message, finding, appliedChangeId }` for a global file change.
19. `POST /api/review/findings/:id/dismiss` with an optional `{ reason }` returns `{ finding }`.
20. `POST /api/review/findings/:id/later` returns `{ finding }`. The finding stays open.
21. `GET /api/settings/review` and `PUT /api/settings/review` read and change `{ judgeDailyLimit, judgeDelayMinutes, enabled }`.
22. `GET /api/projects/:id/settings/agents` lists ACC project agents and skills.
    `POST` with `{ kind, name, description, prompt, tools?, model? }` adds or replaces one. `DELETE .../agents/:agentId` removes one.

### Review events

1. `findings.count` carries `{ openFindings }`. ACC also publishes `alerts.counts`, whose `openFindings` now counts open findings.
   Findings never enter the "needs you" list (spec section 6.19, item 25).
2. `finding.created` and `finding.updated` carry `{ finding }`.
3. `review.signs` carries `{ conversationId, projectId, signs }` after each sign check.
4. `judge.finished` carries `{ conversationId, runId, status, findings }`.

### Tests

1. `test/review-signs.test.ts` covers each sign with synthetic messages, idempotence, outside sessions, and the Phase 5 acceptance item for an interrupted reply and a denied permission.
2. `test/review.test.ts` covers Went wrong, the judge's schedule with a fake clock, the daily limit, the restart, every proposal target, the manual change check, the before and after rates, "always allow", interactions, and the transcript.
3. `test/helpers/review-fixture.ts` holds the fake classifier, the fake judge, and the message builders.

## Phase 3 pages (milestone M13)

Milestone M13 built the pages for the Phase 3 API (spec section 8, Phase 3).
They were designed with the impeccable skill and extend the "strip bay" system in `src/web/DESIGN.md`.

### Pages and parts

1. `pages/CatalogPage.tsx` is the catalog at `/catalog` (spec sections 6.12, items 1 to 3, and 6.16, item 6).
   1. Each item is a strip whose holder names its review state. Dave approves, rejects, or marks it unreviewed in place.
   2. A plugin strip opens to list its skills, agents, and MCP servers.
   3. The filters are the review state, the kind, a text filter, and "Show missing items". The page filters in the browser.
   4. The Rescan button calls `POST /api/catalog/scan` and reports the counts in a sentence.
   5. The bundles panel lists, creates, edits, and deletes permission bundles. The editor checks the rules with `POST /api/bundles/validate` after each pause in typing.
   6. A built-in bundle, such as "trial-safe", is read-only on this page. The page shows its rules but offers no Edit and no Delete.
2. `pages/NewProjectPage.tsx` is the New tab of `/projects/add`, and `/projects/new` opens that tab (spec sections 6.11 and 6.16, item 5).
   1. The form has no remote choice. The version control account's kind decides the remote, so the picker lists every version control account, grouped by kind, and has no "None" (Phase 8 spec section 2, item 15). The server reads the remote from the account. Any project can pick the Salesforce template.
   2. The form offers approved plugins and approved user-level MCP servers. It does not offer single skills or agents, because Claude Code turns on whole plugins.
   3. The preview step shows every file with its contents, every git command, the remote and its commands, the first push, and the container definition.
   4. The create button names the folder, the remote, and the single push.
   5. A GitHub remote needs Dave to type the exact owner/name. The page sends it as `confirmGitHubRepo`.
   6. A 409 answer shows the new preview with a notice, and ACC creates nothing.
   7. The result step lists each step with Done or Failed.
3. `pages/ProjectSettingsPage.tsx` is the project settings page at `/projects/:id/settings` (spec sections 6.12, items 4 and 5, 6.16, item 4, and 6.7, item 19).
   1. The left column shows the plugins, skills, agents, MCP servers, permissions, `settings.local.json` (read-only), and `CLAUDE.md`.
   2. Dave marks file changes into one draft. "Preview the change" calls the preview route, and the page shows each file's unified diff.
   3. The apply button names each file and sends the preview's plan key. A 409 answer shows the new preview with a notice.
   4. Any edit to the draft drops the old preview, so Dave can never apply a preview that does not match the draft.
   5. The right column holds the account, the provider, the ACC project rules, the project permission rules, the ACC project agents (read-only), the production targets, and the runtime facts.
      These save at once, and the page turns each `changes` entry into a sentence.
   6. The project rules panel says that the rules reach only ACC sessions. Each rule has a Copy button, so Dave can paste it into the repo's `CLAUDE.md` himself (spec section 6.19, item 15a).
4. Phase 8 replaced the GitHub, NAS, and Asana settings sections with one Accounts section. See "Setup and accounts pages (Phase 8)".
5. The task start form on the project page has a "Pick an Asana task" button (spec section 6.13, item 1.2).
   1. It lists Dave's open tasks from `GET /api/projects/:id/asana/tasks`.
   2. Picking a task fills the name and the description and sends `asanaTaskGid` with the preview. The preview's first-message seed then carries the task's notes and link.
   3. A project without an Asana account gets a note with a link to its settings, and the page makes no request.
   4. The GitHub issue picker stays. A 503 answer says that the runtime must be ready first.
6. The Projects page has one "Add project" button. The rail has no link to a new project.
7. `phase3-api.ts` calls the Phase 3 routes. Its `HttpError` keeps the status and the body, so a page can read the fresh preview from a 409 answer.
8. `lib/phase3-logic.ts` holds the pure logic: the catalog grouping and filter, the account rules, the button labels, the settings draft, and the sentences for database-only changes.
   `test/web-phase3.test.ts` covers it.
9. `components/CopyButton.tsx` copies text and announces the result in a live region.

### Browser test fakes

`test/e2e/server.mjs` injects recording fakes, so the Phase 3 tests can follow a success path without the network.

1. The catalog scans a fixture Claude config folder at `<ACC_E2E_ROOT>/claude`. It holds the `github-workflows`, `impeccable`, and `claude-plugins-official` marketplaces and two user-level MCP servers.
2. The SSH fake answers the check of a NAS account with exit code 255 by default, so the page shows the setup steps.
   `POST /__e2e/fakes` with `{ "sshTest": "ok" }` makes the test pass. Every other SSH command succeeds.
3. The GitHub and push fakes succeed and record their arguments.
4. The Asana fake answers only GET requests from fixed data. The token `asana-test-work-token` has two workspaces, and `asana-test-personal-token` has one.
5. `GET /__e2e/calls` returns every recorded call.
6. `test/e2e/phase3.spec.ts` runs in the "core" project. It covers approval, bundles, creation with the GitHub confirm, a stale creation plan, a settings change with a stale plan, a project rule, the Asana picker, and the settings sections.
   It runs axe in light and dark mode on every new page.
7. `test/e2e/screenshots.spec.ts` also saves `catalog`, `catalog-bundle-editor`, `new-project`, `new-project-preview`, `project-settings`, `settings`, and `project-asana`.

### API gaps that the pages work around

1. No route reported whether a GitHub login volume holds its account, and no route filled one (spec section 6.10, item 1a).
   Milestone M18 added both, and the account's card now shows them.
2. The project settings view does not read the running runtime's effective setup (spec section 6.12, item 4). Milestone M17 closed this gap with its own route.
3. The project settings view has no ACC project agents (spec section 6.19, item 13.3).
   The page reads them from M12's `GET /api/projects/:id/settings/agents`. Milestone M15 made the list editable through the same routes.

## Review, hook, and history pages (milestone M15)

Milestone M15 built the pages for the outside-session hook (spec section 6.7), the host conversations (spec section 6.15), and the Review page (spec sections 6.19 and 6.20).
The pages follow the "strip bay" system in `src/web/DESIGN.md`.
The server code did not change in this milestone.

### Pages and parts

1. `pages/ReviewPage.tsx` is the Review page at `/review`.
   1. The header count follows the `findings.count` event.
   2. The main meter is interactions per finished task. The other meters are finished tasks, Dave's interactions, open findings, and the judge's cost today.
   3. Open findings are grouped by project, newest first. Each finding links to the messages that it cites. Findings never enter the needs-you list.
   4. Each finding offers "Apply…", "Dismiss…", and Later. "Apply…" shows the preview, and the apply button names the change and sends the preview's plan key.
   5. A 409 answer shows the new preview with a notice, and ACC changes nothing.
   6. A change to the global `CLAUDE.md` or `style-examples.md` shows the exact text with Copy buttons. Dave makes the change himself and presses "Check that I made the change".
   7. The "Always allow" proposals have their own panel. They stay out of the project groups.
   8. The side column shows the interactions per project and by week, the before and after rates of each applied change, and the judge's runs and cost today.
   9. A change with too few later conversations says "too few conversations to tell".
2. `pages/HookSettings.tsx` adds two sections to the Settings page.
   1. The hook section shows the status of the dev container install and the host install, with the last test request and the last prompt from each.
   2. The dev container install previews the install or the removal as unified diffs. The diff hides the secret.
   3. The apply button names the files that it writes and sends the preview's token. A 409 answer asks for a new preview, shows it with a notice, and writes nothing.
   4. The preview shows the server's note about port 4318 when the instance is not the daily one.
   5. The host install shows the Windows and macOS paths, the steps, the download links, the settings fragment, and the check command. The Check button reports the last test request and whether the host's settings hold the hook.
   6. The judge section sets the daily limit, the wait after idle, and whether ACC counts warning signs at all (`GET` and `PUT /api/settings/review`).
3. `pages/ConversationsPage.tsx` is the Conversations page at `/conversations`.
   1. "In VS Code now" lists the ACC conversations that Dave moved to VS Code. Each one opens the in-VS-Code panel in place.
   2. A project list picks the project whose host conversations the page shows.
4. `components/HostConversations.tsx` lists a project's outside conversations. The project page shows it too.
   1. Each record is a strip with a Host or Container holder. Tags mark live records and records that Dave already continued in ACC.
   2. An open strip says in numbered sentences what "Continue in ACC" does, and it offers an optional first message.
   3. A live record gets a 409 answer. The strip then lists the reasons and offers "Continue anyway and split it into two copies", which sends `confirmLive`.
   4. A continued record opens on the project page at `/projects/:id?conversation=<id>`.
5. `components/VscodeHandoff.tsx` holds the handoff parts.
   1. `HandoffConfirm` says what the handoff does. A busy conversation offers to wait for the reply or to stop it.
   2. A refusal because a prompt is open or a reply is running offers "Stop the reply and move the conversation".
   3. `InVscodePanel` shows the `vscode://` link with an "unverified link" tag, the folder, and the resume command with Copy buttons.
   4. "Bring back to ACC" handles a live 409 by listing the reasons and offering to bring the conversation back anyway.
6. The chat panel changed in four ways.
   1. Each message has a quiet "Went wrong" button that shows on hover or focus. It opens a short form that posts to `POST /api/messages/:id/went-wrong`.
   2. The composer has "Continue in VS Code…" for ACC conversations that have a Claude session.
   3. A conversation in VS Code shows the in-VS-Code panel in place of the composer.
   4. The address `?conversation=<id>&message=<id>` opens that conversation and scrolls to that message.
7. The project page lists conversations without a task and opens one in place.
8. Outside prompts in the needs-you list say where they came from. "Allow always" for an outside prompt says that the rule applies to that VS Code session only.
9. Project settings can add, replace, and delete ACC project agents and skills.
10. The rail has Conversations and Review links. The rail's findings count links to Review.
11. `review-api.ts` calls the review, hook, and history routes.
    `lib/review-logic.ts` holds the pure logic, and `test/web-review.test.ts` covers it.

### Browser test fakes

1. `test/e2e/server.mjs` writes fixture Claude folders under `<ACC_E2E_ROOT>`.
   1. `claude-projects` holds three host records for climbing-log. One of them changed at startup, so it counts as live for ten minutes.
   2. `claude-volume` stands in for the shared Claude settings volume. It holds one hook of its own, so the install diff shows the merge.
   3. `runtime-claude` stands in for a runtime's Claude folder. A local shell runs the storage scripts there, so no container starts.
   4. `host-claude` holds a fixture `CLAUDE.md`, `style-examples.md`, and `settings.json`.
2. `ACC_CLAUDE_CONFIG_PROJECTS` points at the fixture volume. Without it, the history lister would read the real Claude config folder.
3. The fake judge returns what a test posts to `POST /__e2e/judge-next`.
4. `POST /__e2e/runtime-record` writes a record into the fixture runtime, as VS Code would after a handoff.
5. `GET /__e2e/paths` returns the fixture folders, so a test can change a file and force a stale plan.
6. The fake SDK keeps the session ID when a query resumes, and it ends its output when its input ends. Both match Claude Code.
7. `test/e2e/m15.spec.ts` runs in the "core" project. It covers every flow above, with axe in light and dark mode, keyboard checks, and a 390px check.
8. `test/e2e/screenshots.spec.ts` also saves `review`, `review-preview`, `settings-hook`, `conversations`, `chat-flag-handoff`, `chat-in-vscode`, `project-history`, `project-agents`, `review-narrow`, and `conversations-narrow`.

### Gaps that the pages work around

1. The hook apply route answers a 409 with only an error. The page asks for a new preview and shows it.
2. An outside prompt with the status `answer_in_vscode` can't be answered from ACC. The page says so and asks Dave to mark the alert done once he answered in VS Code.
3. The Review page has no "Run the judge now" button and no "Check signs" button. The routes exist, but the spec does not ask for the buttons.

## Phase 6: agent suggestions and trials (milestone M14)

The code lives in `src/server/usage/` and `src/server/trials/`.
`context.ts` exposes it as `ctx.trials`, which holds `usage`, `trials`, and `adoption`.
`main.ts` calls `ctx.trials.start()`.
The shared types and events live in `src/shared/trials.ts`.

### Parts

1. `usage/outcomes.ts` decides what happened after each helper call. It reads only the database.
2. `usage/service.ts` fills in helper records and writes task records.
3. `trials/advisor.ts` holds the advisor interface, its tool schema, its prompt, its check, and its Vertex version on `models.opus`.
4. `trials/grader.ts` holds the grader interface, its tool schema, its prompt, its check, and its Vertex version on `models.opus`.
5. `trials/estimate.ts` computes the cost estimate. It is pure.
6. `trials/results.ts` builds the results table, the recommendation, and the rule for Apply. It is pure.
7. `trials/guard.ts` checks every tool call of a trial run. It keeps file tools and shell paths inside the scratch checkout.
8. `trials/container.ts` plans a trial run's container. It is pure, so a test can inspect every mount and variable.
9. `trials/scratch.ts` creates and deletes scratch checkouts.
10. `trials/runner.ts` runs one trial run in its container through the Agent SDK.
11. `trials/store.ts` reads and writes suggestions, trials, cases, and runs.
12. `trials/service.ts` runs the advisor and holds suggestions, cases, drafts, the estimate, the run loop, and cleanup.
13. `trials/adoption.ts` holds Apply, the live numbers, and the finding for a falling pass rate.
14. `trials/settings.ts` holds the trial settings with their defaults.
15. `trials/index.ts` builds the services. `trials/routes.ts` holds the HTTP routes.

### Usage records (spec section 6.20, items 12 and 13)

1. M3's session manager still writes one `helper` row per Agent or Task call. M14 adds to that row and writes no second one.
2. When a helper starts, ACC reads the commit at HEAD of the conversation's folder.
   ACC runs `git rev-parse HEAD` and `git status --porcelain` from its own container on the mounted folder.
   The row gets `commit_sha` and `repo_dirty`.
   An untracked file that git does not ignore counts as an uncommitted change.
   Rows from before M14 have no commit, so they can never be trial cases.
3. When a helper ends, ACC copies its prompt and its final output from the stored messages into `prompt` and `result_text`.
4. The SDK reports a helper's tokens but no cost. ACC estimates `cost_usd` from the list prices in `review/pricing.ts`.
5. When Dave marks a task done, ACC writes one `task` row. A unique index keeps one row per task.
   1. The row sums the tokens and the cost of the task's conversations. Each conversation keeps its own totals, so the sum is correct.
   2. The duration runs from the task's creation to its `done_at`.
   3. `interactions` comes from M12's `taskInteractions`.
   4. `tool_uses` holds the number of helper calls in the task.
6. ACC's own calls stay `acc_call` rows. M14 adds the purposes `advisor`, `trial_run`, and `trial_grader`.

### What happened next (spec section 6.20, item 12.4)

ACC decides one outcome per helper call with a heuristic.

1. The window of a call starts at its result. It ends at Dave's next typed message.
   Without such a message, it ends when the conversation is no longer busy.
2. The outcome is `corrected` when Dave's next typed message is a correction. ACC reads M12's classifier cache for that.
3. Otherwise the outcome is `rerun` when the same stream starts another helper of the same agent type inside the window, and the second call repeats the first.
   A repeat meets one of these tests.
   1. The first call's result was an error.
   2. Both calls have the same description.
   3. The two prompts share at least half of their words, by the Jaccard index.
4. Otherwise the outcome is `used`.
5. A call without a result gets no outcome. A call whose result was an error and that no rerun followed also gets no outcome.
   `outcome_reason` holds a full sentence that says why in every case.
6. ACC waits while the conversation is busy. ACC also waits when the classifier is on and has not yet classified Dave's next message.
7. ACC decides outcomes after each sign check, when a conversation goes idle with the classifier off, and at startup.
   Each decision publishes `usage.outcomes`.

### The advisor (spec section 6.20, items 14 to 17)

1. The advisor runs once every `advisorIntervalDays` days when `advisorEnabled` is true. The default interval is seven days.
   A timer checks once an hour. The weekly run starts only when ACC holds at least ten helper records from the last 90 days.
2. Dave can run the advisor at any time with `POST /api/advisor/run`.
3. The advisor reads these inputs.
   1. It reads the helper groups of the last 90 days, by agent type and model.
   2. It reads up to 15 sample prompts per group and up to 150 in all.
   3. It reads the existing ACC project agents and catalog agents.
   4. It reads earlier suggestions with their status and dismiss reason.
4. The call uses Opus through `review/vertex-call.ts` with an automatic tool choice. It sets no `strict` flag, like the judge.
5. `parseAdvisorSuggestions` checks the tool input in code. It drops a suggestion that breaks one of these rules.
   1. The kind must be `new_agent` or `model_change`.
   2. A new agent's name must match the agent name rule of `review/project-agents.ts`.
   3. A model change must name an agent type that the records hold. ACC keeps that type's spelling, such as `Explore`.
   4. The description and the prompt must not be empty.
   5. The model must be `haiku`, `sonnet`, or `opus`. ACC maps the alias to the model ID in settings.
   6. The suggestion must cite at least two usage records that ACC gave the advisor. Unknown IDs are removed.
   7. Every tool must look like a Claude Code tool or rule.
6. ACC computes the evidence itself from the cited records. No count, cost, or time comes from the model.
   The evidence holds the count, the median cost, the median time, the median tokens, the number of projects, and full sentences.
7. The dedupe key `kind:name:model` keeps a suggestion from coming back after Dave dismissed it.
8. A failed run is stored with its error. The next weekly run still waits for the full interval.

### Trials (spec section 6.20, items 18 to 30)

A trial moves through these states.

1. `draft` holds the definition, the models, and the cases. Dave can still change them.
2. `running` starts when Dave confirms the cost estimate with its plan key.
3. `done`, `failed`, and `stopped` are final.

A draft starts from a suggestion or from a definition that Dave wrote.

1. A hand-written definition becomes a suggestion with the rationale "Dave wrote this definition for a trial." Apply then works the same way for it.
2. The default models are `models.haiku`, `models.sonnet`, and `models.opus`. A trial tries at most four models.
3. `compareToday` defaults to true. "Today's way" runs Claude Code's own system prompt on the model of the original calls.
   A built-in agent type such as `Explore` or `Plan` runs as that agent. Today's way is for comparison only.

Cases follow these rules (items 22 and 23b).

1. A case is a past helper call with its prompt and its commit. Dave may edit the prompt.
2. A trial has at most `maxCases` cases. The default is five.
3. Only a call in a git project can be a case.
4. A call without a recorded commit can't be a case.
5. A call whose folder had uncommitted changes can't be a case.
6. `GET /api/trials/candidates` and `GET /api/suggestions/:id/cases` list past calls. Each one carries `excluded`, which is null or a full sentence that says why the call can't be a case.

The estimate comes before anything runs (item 29).

1. ACC prices each original call's tokens at each trial model's list price. A call without token counts uses a guess of 40,000 input tokens and 4,000 output tokens.
2. Each run adds one grading call on Opus.
3. The estimate lists what the trial creates, in full sentences.
4. An estimate above what is left of the day's `dailySpendLimitUsd` is a problem, and confirm answers 409. The default limit is $10.
5. Another running trial is also a problem. ACC runs one trial at a time.
6. A confirm with a stale plan key answers 409 with `{ error, estimate }`.

Each run works like this (items 23 to 26).

1. ACC checks the day's trial spend before each run. At the limit, the trial stops as `failed`. Each run also gets the rest of the day's limit as the SDK's `maxBudgetUsd`.
2. ACC makes a scratch checkout of the case's commit under the scratch root.
   1. ACC exports the commit with `git archive` from the project's repo and unpacks it.
   2. ACC then runs `git init` and commits every file once. The checkout is a repo of its own.
   3. ACC does not use `git worktree add`. A worktree's `.git` file points into the project's `.git` folder, which the container must not see.
   4. ACC deletes every symlink whose target lies outside the checkout.
   5. The project's repo stays unchanged.
3. ACC starts a disposable container from the project's image. ACC finds the image through the project's runtime.
   1. The container mounts exactly three things. They are the scratch checkout at `/workspaces/trial`, an empty tmpfs at `/home/vscode/.claude`, and the `gcloud-config` volume read-only.
   2. The tmpfs holds Claude Code's state and disappears with the container.
      Spec section 6.20, item 23a names the shared `claude-code-config` volume here.
      That volume holds the hook secret, Dave's settings, and every project's transcripts, so a trial no longer mounts it.
      A trial loads no user settings and persists no session. The live test showed that Claude Code runs on Vertex with an empty state folder.
   3. It mounts no GitHub, Salesforce, SSH, or Bitbucket credential.
   4. Its environment holds no GitHub token.
   5. `assertTrialIsolation` refuses a plan that breaks one of these rules. It also refuses a plan that puts Claude's state anywhere but a tmpfs.
   6. The container runs `sleep infinity` with `no-new-privileges`. It carries `acc.kind=trial` and the trial and run IDs as labels.
4. One SDK query runs the agent once through `docker exec`.
   1. The agent being tried runs as the main thread through the SDK's `agents` and `agent` options.
   2. The permission mode is `dontAsk`, so a tool that no rule allows is denied.
   3. The rules are the "trial-safe" bundle plus the baseline deny list and `Bash(git push:*)`.
      The bundle scopes `Glob` and `Grep` to `./**`. A probe on 2026-12-23 showed that Claude Code accepts that form and denies a Glob or Grep on `/etc` in `dontAsk` mode.
   4. A `PreToolUse` hook checks every tool call with `guard.ts`. The hook is the real control, so ACC does not rely on Claude Code's rule scoping.
      1. Only the tools on `TRIAL_TOOLS` may run. Every other tool is denied.
      2. Read, Edit, Write, MultiEdit, NotebookEdit, Glob, and Grep must name a path inside the scratch checkout. ACC resolves `..` and absolute paths. A missing path means the working folder, which is allowed.
      3. A Glob pattern or a Grep file filter may not climb out with `..` or start outside the checkout.
      4. ACC maps each path to the scratch folder on its own side and follows symlinks there.
      5. A shell command must be one plain `git status`, `git diff`, `git log`, `git show`, `git add`, or `git commit`.
         1. The command may not hold any shell syntax. ACC denies `$`, backticks, `;`, `|`, `&`, `<`, `>`, brackets, braces, parentheses, backslashes, glob characters, and line breaks.
         2. Only `--no-pager` and `-P` may come before the subcommand.
         3. Each subcommand has its own list of allowed options. Options that read or write a named file are not on any list, so `-F`, `--template`, `--output`, `-O`, `--pathspec-from-file`, `-C`, `-c`, and `--no-index` are denied.
         4. Every argument that is not an option must resolve inside the checkout. A `~` is allowed only as a revision suffix such as `HEAD~1`.
         5. The older checks for absolute paths, `..`, and home folder variables still run as a second layer.
      6. The hook also denies every git push, gh command that writes, Salesforce change, network write, SSH connection, and MCP tool.
   5. Only project settings load. No MCP server loads, and the session is not persisted.
5. ACC records the tokens, the cost, the time, the turns, the output, the changed files, and the denied calls.
6. ACC deletes the scratch checkout and the container after each run, even after a failure.
7. The grader grades a finished run as pass, partial, or fail with a reason.
   It compares the run with the original output and with what the lead did next. A run that did not finish fails without a grading call.

The results follow these rules (items 27, 28, and 18).

1. The results table holds one row per model, plus today's way. Each row holds the pass rate and the median cost, time, and tokens.
2. ACC recommends the cheapest model that matches the best pass rate. Costs tie when they agree to a hundredth of a cent. The faster model wins a tie.
3. A trial passes when the recommended model's pass rate reaches `minPassRate` and today's way did not pass more often. The default minimum is 60%.

Cleanup follows these rules (item 30).

1. When a trial ends, ACC deletes its scratch folder and removes its containers. `cleanedAt` records the time.
2. `POST /api/trials/:id/stop` removes the running container, so the current run ends at once. The other runs become `skipped`.
3. At startup, a trial that a restart cut off becomes `failed`. ACC then removes every trial container of its instance and every scratch folder.

### Apply (spec section 6.20, item 19)

1. Apply needs a trial of the suggestion that passed. The preview says so when none did.
2. The model defaults to the trial's recommended model. A model that the trial did not try is a problem.
3. Apply has three destinations.
   1. `project_agent` adds the agent to one project's ACC project agents with the source `suggestion`. ACC changes only its own database.
   2. `catalog` adds an approved catalog item with the key `acc/agent/<name>`. A catalog scan keeps it.
      A project that Dave creates with the item selected gets `.claude/agents/<name>.md`.
   3. `plugin_task` creates a task in the repo of the plugin that should own the agent. It reuses M12's plugin lookup and the task preview. ACC never edits the plugin's files.
4. Apply needs the preview's plan key. A stale plan key or a preview with problems answers 409 with `{ error, preview }`.
5. Apply marks the suggestion `applied` and stores an adopted agent with the trial's numbers for the chosen model.

### After adoption (spec section 6.20, items 31 and 32)

1. The live numbers come from helper records whose agent type is the adopted name. A plugin agent may carry a `plugin:` prefix.
   Only calls since the adoption count. For a project agent, only calls in that project count.
2. A live call passes when its outcome is `used`. A failed call counts as a miss.
3. `comparison` holds a full sentence that sets the live numbers next to the trial numbers.
4. ACC raises one M12 finding with the source `adoption` when both of these hold.
   1. At least `adoptionMinCalls` live calls have a known outcome. The default is five.
   2. The live pass rate is more than ten points below the trial's pass rate.
5. For a project agent on Haiku or Sonnet, the finding proposes the next stronger model as a `project_agent` change.
6. ACC checks after each `usage.outcomes` event and once an hour.

### Project agents in sessions (spec section 6.19, item 13.3)

The session manager now passes the project's enabled ACC project agents as `options.agents`.
The context wires `projectAgentsForSession`.
A project without agents gets no `agents` option.
A failure to read them is logged, and the session starts without them.
Milestone M18 delivers project skills too. The section "Settings and accounts gaps (milestone M18)" describes how.

### Trial settings

`GET /api/settings/trials` and `PUT /api/settings/trials` read and change the settings.

| Setting | Default | Meaning |
|---|---|---|
| `dailySpendLimitUsd` | 10 | Trial runs and their grading stop for the day at this many dollars. |
| `maxCases` | 5 | The most cases per trial. |
| `minPassRate` | 0.6 | The pass rate that the recommended model needs for Apply. |
| `maxTurns` | 30 | The most agent turns in one run. |
| `runTimeoutMinutes` | 15 | A run that takes longer stops and fails. |
| `advisorEnabled` | true | False stops the weekly advisor. Dave can still run it by hand. |
| `advisorIntervalDays` | 7 | Days between weekly advisor runs. |
| `adoptionMinCalls` | 5 | Live calls with a known outcome before ACC compares an adopted agent with its trial. |

### Trials API

1. `GET /api/usage/helpers?projectId=&agentType=&model=&since=&limit=` returns `{ records }`. Prompts are cut to 2,000 characters.
2. `GET /api/usage/helpers/:id` returns `{ record, resultText, leadNext }` with the full prompt.
3. `GET /api/usage/groups?projectId=&since=` returns `{ groups }` by agent type and model.
4. `GET /api/usage/tasks?projectId=&taskId=&limit=` returns `{ records }`.
5. `POST /api/usage/outcomes/refresh` decides open outcomes now and returns `{ decided }`.
6. `GET /api/advisor` returns the advisor's status with `lastRun` and `nextDueAt`.
7. `POST /api/advisor/run` starts a run and answers 202 with `{ runId }`. It answers 409 while a run is going.
8. `GET /api/suggestions?status=open,applied` returns `{ suggestions }`.
9. `GET /api/suggestions/:id` returns `{ suggestion, trials }`.
10. `POST /api/suggestions/:id/dismiss` with an optional `{ reason }` returns `{ suggestion }`.
11. `POST /api/suggestions/:id/reopen` returns `{ suggestion }`.
12. `GET /api/suggestions/:id/cases` returns `{ candidates }`.
13. `POST /api/suggestions/:id/apply/preview` with `{ destination, projectId?, pluginRef?, model? }` returns the preview.
    The preview holds `description` (full sentences), `before`, `after`, `taskOffer`, `warnings`, `problems`, and `planKey`.
14. `POST /api/suggestions/:id/apply` with the same fields and `planKey` returns `{ adoption, preview }`.
15. `GET /api/trials?suggestionId=&limit=` returns `{ trials }`.
16. `GET /api/trials/candidates?agentType=&model=&projectId=&limit=` returns `{ candidates }`.
17. `POST /api/trials` with `{ suggestionId?, definition?, models?, compareToday?, cases }` creates a draft and answers 201 with `{ trial }`.
    Each case is `{ usageRecordId, prompt? }`.
18. `GET /api/trials/:id` returns `{ trial }` with its cases, runs, results, and recommendation.
19. `PATCH /api/trials/:id` changes a draft and returns `{ trial }`.
20. `DELETE /api/trials/:id` deletes a trial that is not running.
21. `POST /api/trials/:id/estimate` returns `{ estimate }`.
22. `POST /api/trials/:id/confirm` with `{ planKey }` starts the trial and answers 202 with `{ trial }`.
23. `POST /api/trials/:id/stop` stops a running trial and returns `{ trial }`.
24. `GET /api/adoptions` returns `{ adoptions }`. `GET /api/adoptions/:id` returns `{ adoption }`.

### Trials events

1. `usage.task` carries `{ record }` when ACC writes a task record.
2. `usage.outcomes` carries `{ conversationId, records }`. Each record holds `id`, `outcome`, and `reason`.
3. `advisor.finished` carries `{ runId, status, suggestions }`.
4. `suggestion.updated` carries `{ suggestion }`.
5. `trial.updated` carries `{ trialId, status }`. ACC publishes it when the state or the results change.
6. `trial.run` carries `{ trialId, runId, status, grade }`.
7. `adoption.updated` carries `{ adoptionId, findingId }` after Apply and after ACC raises a finding.

### Tests

1. `test/trials.test.ts` covers usage records, outcomes, task records, the advisor, cases, the estimate, a full trial, stop, restart cleanup, every Apply destination, and the finding after adoption.
   It also checks that sessions get project agents.
   It uses real git repos and real scratch checkouts with a fake advisor, a fake grader, and a fake executor.
2. `test/trials-parts.test.ts` covers the advisor's and the grader's checks, the results rules, the guard, the container plan, the environment without credentials, and the Docker executor with a fake SDK.
   Its guard tests try paths inside the scratch folder, outside it, through `..`, absolute, under `/home/vscode/.claude`, and through symlinks. It also checks that scratch checkouts drop escaping symlinks.
3. `test/trials-migration.test.ts` checks that migration 010 keeps every reference to a finding. It also checks the trial-safe bundle change and that Dave's own edits survive it.
4. `test/helpers/trials-fixture.ts` holds the fakes and the helper call builder.
5. `test/live-trials.test.ts` is the live test that the command list describes.

## Phase 6 pages (milestone M16)

Milestone M16 built the pages for the Phase 6 API of milestone M14 (spec section 6.20, items 1 and 12 to 32).
The pages follow the "strip bay" system in `src/web/DESIGN.md`.
The only server change in this milestone is the wording of the unverified link note in `src/server/history/vscode-links.ts`.

### Pages and parts

1. The Review page gains four panels from `pages/ReviewAgents.tsx`.
   1. "Agent suggestions" lists the advisor's suggestions as strips (items 14 to 17). The holder names the state in words: Suggested, In trial, Failed, Passed, Applied, or Dismissed.
   2. An open suggestion shows what it proposes, the advisor's reason, and the evidence that ACC computed. The evidence holds the count, the median cost, the median time, the median tokens, the number of projects, and the server's sentences.
   3. Each suggestion offers "Try it in a trial", "Dismiss…" with an optional reason, and "Reopen" for a dismissed one. Dismissed suggestions wait in their own rack.
   4. "Apply…" appears only after a trial of the suggestion passed (item 18). The server checks this again.
   5. "Run the advisor now" calls `POST /api/advisor/run`. The panel shows the advisor's last run, its cost, and the next weekly run in full sentences. A refusal shows the server's sentence.
   6. "Adopted agents" sets each adopted agent's live pass rate, median cost, median time, and median tokens next to its trial numbers (item 31). The server's comparison sentence follows the table. A live pass rate more than ten points below the trial carries a "below its trial" tag.
   7. The side column adds "Agent trials", which lists the recent trials with their state and verdict, and "Usage records", which links to the usage page.
2. A finding now names its own source. A finding from an adopted agent says "from an adopted agent's live numbers" (item 32). Without a proposal, it takes a "Below trial" holder. Its reason shows as "Live and trial numbers".
3. `pages/TrialPage.tsx` holds the trial pages.
   1. `/review/trials/new` starts a draft from a suggestion with `?suggestion=<id>`, or from a definition that Dave writes (item 21).
   2. The definition form checks the name, the description, the tools, and the prompt with the server's rules as Dave types. The server still decides.
   3. The case editor picks up to `maxCases` past helper calls (item 22). Each case shows its project, its commit, and its original agent type and model, and Dave can edit its prompt.
   4. A call that can't be a case shows the server's `excluded` sentence, and its checkbox is off. A sixth case is refused with a sentence.
   5. "Save the draft" calls `POST /api/trials`. It runs nothing and costs nothing.
   6. `/review/trials/<id>` shows one trial. A draft lets Dave change the models, "today's way", and the cases with `PATCH /api/trials/:id`.
   7. "Show the cost estimate" calls `POST /api/trials/:id/estimate`. The estimate lists what the trial does in numbered sentences, the cost per model, the grading cost, and what is left of the day's limit (item 29).
   8. The confirm button names the runs and the cost, such as "Confirm: start 6 runs for about $1.42". It sends the estimate's plan key.
   9. A 409 answer with a new estimate shows that estimate with a notice, and nothing runs. Any unsaved change to the draft turns the estimate off until Dave saves it.
   10. A running trial shows a progress bar and the runs table. The page reloads on the `trial.updated` and `trial.run` events for its trial. "Stop the trial: remove its container" calls `POST /api/trials/:id/stop`.
   11. A finished trial shows the results table with one row per model and today's way (item 27). The recommended row carries a "recommended" tag, and the recommendation lists the server's reason sentences (item 28).
   12. Each case lists its runs with their state, grade, reason, cost, time, and tokens. Denied tool calls, such as a git push, appear under the case.
   13. A trial that passed offers Apply in its side column. A trial that did not pass says why Apply is not offered.
4. `components/AdoptPanel.tsx` holds Apply (item 19).
   1. Dave picks the destination: a project's ACC project agents, ACC's catalog, or a task in the owning plugin's repo.
   2. A project agent needs a project, and a plugin task needs a plugin from the catalog. The model defaults to the trial's recommendation.
   3. "Preview the change" calls `POST /api/suggestions/:id/apply/preview`. The preview lists its actions, problems, and warnings, and shows the agent file before and after, or the task.
   4. The apply button names the change, such as "Apply: add page-reviewer to the ACC project agents of climbing-log". It sends the preview's plan key.
   5. Any change to the choice drops the preview. A 409 answer shows the new preview with a notice, and ACC changes nothing.
5. `pages/UsagePage.tsx` is the usage page at `/review/usage` (items 1, 12, and 13).
   1. The first table groups helper calls by agent type and model with the medians, the outcomes, and the number of calls that can be cases.
   2. The second table lists finished tasks with Dave's interactions, the helper calls, the tokens, the cost, and the time.
   3. The third table lists recent helper calls with their outcome tag and the server's reason sentence. A segmented filter shows one outcome at a time.
   4. A project list narrows every table. The page reloads on `usage.task`, `usage.outcomes`, and `usage.helper`.
6. `pages/TrialSettings.tsx` adds "Agent trials and the advisor" to the Settings page. It edits every field of `/api/settings/trials`. The pass rate shows as a percentage, and the page sends a share.
7. `trials-api.ts` calls the Phase 6 routes. `lib/trials-logic.ts` holds the pure logic and every sentence, and `test/web-trials.test.ts` covers it.

### Browser test fakes

1. `test/e2e/server.mjs` injects a fake advisor, a fake grader, and a fake trial executor through `createContext`'s `trials` option.
   1. The advisor returns what a test posts to `POST /__e2e/advisor-next`. By default it proposes one page reviewer.
   2. The grader fails Haiku runs and passes the others. `POST /__e2e/trial-fakes` with `{ "gradeAll": "pass" }` changes that.
   3. The executor writes a note into the real scratch checkout and returns fixed tokens, costs, and times per model. A prompt that mentions a push gets a denied `git push`.
   4. `POST /__e2e/trial-fakes` with `{ "hold": true }` makes a run wait until Stop removes its container.
2. `POST /__e2e/usage-seed` stores helper usage records. `commit: "head"` records the project's HEAD, so the call can be a case.
3. `POST /__e2e/adoption-check` runs the adoption check now. `POST /__e2e/trials-settled` waits until the advisor and every trial have finished.
4. `test/e2e/m16-helpers.ts` seeds a page-review pattern with usable and excluded calls, runs the advisor, runs a trial, and applies a suggestion through the API.
5. `test/e2e/m16.spec.ts` runs in the "core" project. It covers every flow above with axe in light and dark mode, keyboard checks, and a 390px check of each new page. One test puts a control under the wrapped rail at 390px, focuses it, and checks that it ends up below the rail on the Usage, Review, and Settings pages.
6. `test/e2e/screenshots.spec.ts` also saves `review-agents`, `review-suggestion`, `trial-new`, `trial-new-written`, `trial-estimate`, `trial-running`, `trial-results`, `adopt-preview`, `usage`, `settings-trials`, `trial-results-narrow`, `usage-narrow`, `review-agents-narrow`, `usage-focus-narrow`, `trial-new-written-narrow`, and `settings-trials-narrow`.
7. `usage-focus-narrow` and `settings-trials-narrow` capture only the viewport. The first shows the "Used" filter after focus scrolled it clear of the wrapped rail.

### Gaps that the pages work around

1. The new trial page saves the draft with the default models, and Dave changes the models on the draft, where the trial's own model list names them. M16 had no route for the model IDs in settings. Milestone M17 added `GET /api/model-choices`, and a later change can show the models before the draft exists.
2. A suggestion's evidence holds only the cited calls. The page does not link to those calls, because no route returns a suggestion's records by ID in one call.

## Runtime and project gaps (milestone M17)

Milestone M17 closed gaps that an audit of main found against spec sections 6.3, 6.4, 6.12, and 6.20.
The server changes are small. Most of the work is in the pages.

### The ACC container offer (spec section 6.4, items 5 and 7)

1. The capability check already stored `recommended: "acc"` when a repo dev container failed an item.
   The project page showed a choice only when `containerChoicePending` was set, and that flag is set only when a project that uses an ACC container gains a dev container.
2. The project page now shows an offer when three things hold.
   1. The project uses its repo dev container.
   2. The last capability check failed at least one item.
   3. No pending choice shows its own panel.
3. The offer names each failed item with its title and its full-sentence reason. It says that ACC never edits the repo.
4. "Use an ACC container instead…" opens a preview from `GET /api/projects/:id/runtime/acc-preview`.
   1. The route builds the same plan that `docker run` would use. It starts, builds, and writes nothing.
   2. The preview lists what the switch does in numbered sentences, the container's mounts, and the names of its environment variables. No value of a variable leaves the server.
5. The switch button calls the existing `PUT /api/projects/:id/runtime/choice`. The choice lives in ACC's database, so it needs no plan key.
6. The pending choice panel now also names each failed item in full sentences.
7. One server rule was wrong. A project that lost its dev container again kept `container_choice_pending` set forever. The project refresh now clears the flag when the project has no dev container or ACC created it.
   Since milestone M19 that refresh runs for added projects only.

### The runtime choice on project settings (spec section 6.4, "both kinds", item 5)

1. `components/RuntimeChoice.tsx` holds `RuntimeChoiceSection`, which replaced the read-only runtime panel on the project settings page.
2. Dave picks the repo's dev container or an ACC container with two radio buttons. The recommended one carries a tag.
3. Each switch shows what it does before its button. A switch to the repo's container repeats the failed items of the last check.
4. The repo's container is off for a project without a dev container and for a project that ACC created.

### The template and add-on picker (spec section 6.4, ACC container item 4)

1. `DefinitionPicker` sits in the project page's runtime panel, as spec section 6.4 asks.
2. The picker offers every template and add-on to every project. The server has no account rule for them either.
3. "Preview the definition" calls `PUT /api/projects/:id/runtime/definition` without `confirm`.
4. The preview now holds a `DefinitionPlan`. Each file has its path in ACC's repo, its new text, its current text, and whether it changes. The plan also has a `planKey`.
5. The key covers the new files and the files on disk. A confirm call must send it.
   1. A confirm call without a key gets 400.
   2. A key that no longer matches gets 409 with the new preview. The page then shows a notice above the new preview and writes nothing.
6. `RuntimeManager.setDefinition` takes the key as an optional fifth argument. Project creation still confirms through its own creation plan, so it passes no key.
7. Any change to the template or add-ons drops the old preview, so Dave can't confirm a plan that he did not see.

### The effective setup (spec section 6.12, item 4)

1. `GET /api/projects/:id/settings/effective` returns `{ result }`. `project-settings/effective.ts` reads the runtime, and `effective-routes.ts` holds the route.
2. The route never starts a runtime. It asks the runtime manager's `getHandle`, which only inspects a running container.
   With no running runtime, the route answers 200 with `running: false` and a message.
3. A read runs two fixed `sh -c` scripts through M2's Docker wrapper. The wrapper always runs `docker exec -i` and keeps stdin open.
   1. The first script reads the user, project, and local settings files, `installed_plugins.json`, the user config with its MCP servers, and the user and project skill and agent folders.
   2. The second script lists the skills and agents of each installed plugin and reads its MCP config.
   3. The project folder, the plugin keys, the plugin folders, the size limit, and a marker pass as positional arguments. No value is spliced into the script text.
   4. A random marker per read frames each file, so a file's own text can't fake another file's section.
   5. A file over 4 MiB is skipped and reported.
4. The server keeps names and counts only. No value of an environment variable, an MCP server's command, its arguments, its URL, or its headers reaches the browser.
5. The result compares the runtime with ACC's view of the files.
   1. Each plugin, skill, agent, and MCP server is a row that says whether the files have it and whether the runtime sees it.
   2. A row that the files have and the runtime lacks is a difference. A plugin difference says whether the runtime has not installed the plugin or turns it off.
   3. The project's `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json` are compared byte for byte, apart from line endings.
   4. Items that only the runtime sees, such as plugins from the user settings, are marked "Only in the runtime" but are not differences.
6. Plugin skills match by folder name in the runtime and by catalog name in the files. The catalog uses a skill's frontmatter name, so a skill whose name differs from its folder shows as two rows.
7. `components/EffectiveSetup.tsx` shows the result at the top of the project settings page's file column.
8. `createContext` takes `effectiveSetup: { getHandle, exec }` so the browser tests can supply a fake runtime.

### The description and keywords (spec section 6.3, item 5)

1. `DescriptionSection` on the project settings page edits both fields through `PATCH /api/projects/:id`.
2. A save locks the fields against the indexer, and a Locked tag says so.
3. "Unlock for the indexer" sends `descriptionLocked: false`. The indexer may then replace the fields the next time it describes the project.

### The task model pin (spec section 6.20, item 11)

1. `GET /api/model-choices` lists Opus, Sonnet, and Haiku with the model IDs from the settings table.
2. `ModelPinFact` on the task page edits the pin through `PATCH /api/tasks/:id`. It offers no pin, the three choices, and another model ID.
3. A choice stores its alias, such as `sonnet`. The session manager maps an alias to the settings' model ID when a conversation starts, so the pin follows a change in Settings.
4. A pin applies to conversations that start after the save, because each conversation keeps the model it started with.
5. Milestone M17 built no project-level pin. Dave must first decide how a project pin relates to the project's provider model.

### Browser test fakes

1. `POST /__e2e/runtime-capability` stores a failed capability check for a project's repo dev container. It also resets the choice to that container.
2. `POST /__e2e/runtime-running` makes a project's fake runtime run or stop. Only then does the effective setup read find a handle.
3. The fake runtime's exec runs only the read scripts. It runs them with this machine's `sh` against a fixture home at `<ACC_E2E_ROOT>/setup-home`.
4. The launcher points the runtime manager's `localClaudeDir` at the fixture host folder, so the ACC container preview never looks at the real `~/.claude`.
5. `test/e2e/m17.spec.ts` covers every flow above, with axe in light and dark mode, keyboard checks, and 390px checks. It saves its screenshots with names that start with `m17-`.

### Tests

1. `test/runtime-m17.test.ts` covers the flag, the ACC container preview, the plan key, the marker parser, the effective setup read, and the model choices.
   The read scripts run with this machine's `sh` against temp folders, and Docker is the fake in `test/helpers/fake-docker.ts`.
2. `test/web-runtime.test.ts` covers the pure logic in `src/web/lib/runtime-logic.ts`.

## Settings and accounts gaps (milestone M18)

Milestone M18 closed four gaps that an audit found against the spec.
The server code lives in `src/server/accounts/`, `src/server/sessions/skills-plugin.ts`, and `src/server/review/runtime-globals.ts`.
The shared types live in `src/shared/accounts.ts`.
The Models section lives in `src/web/pages/AccountSettings.tsx`, and its pure logic lives in `src/web/lib/accounts-logic.ts`.

### Model settings (spec section 6.20, items 7, 8, and 10, and section 6.16, item 7)

1. `GET /api/settings/models` returns `{ settings, defaults, defaultModelGuidance }`.
   The settings are `opus`, `sonnet`, `haiku`, `subagentModel`, and `modelGuidance`.
2. `PUT /api/settings/models` takes any of those fields and returns the same view plus `changes`.
   Each change is `{ field, before, after }`, and a field that kept its value has no entry.
3. A model ID must match `^[a-z0-9][a-z0-9._@-]{0,99}$` without regard to case. A bad ID gives a 400 response.
4. A family alias such as `opus` is refused as a model ID, because the session environment needs the full Vertex ID.
5. The helper model may be `opus`, `sonnet`, `haiku`, or a model ID. ACC stores an alias in lower case.
6. The model guidance holds at most 4,000 characters. An empty guidance means ACC's default text.
7. Fastify drops unknown fields, as on every other route.
8. These settings change only ACC's database, so they save at once without a preview.
9. The session manager reads them when it starts a Claude process. A change therefore applies to new sessions.
10. ACC's own calls read `models.*` on every call, so the indexer, the classifier, and the judge use a new ID on their next call.
11. The Models section on the Settings page says both facts in a scope note.

### GitHub login volumes (spec section 6.10, items 1 and 1a)

Each GitHub account has its own volume, `acc-gh-<account ID>`. An account that came from the older settings keeps `gh-config-personal` or `gh-config-work`.
Only the ACC containers of the account's own projects mount it.
`GhVolumeService` in `accounts/gh-volumes.ts` reports what a volume holds, checks its login with GitHub, and fills it from ACC's own shared `gh-config` login.
`VolumeTools` in `accounts/volume-tools.ts` holds the Docker steps that it shares with the Bitbucket volumes.

The account routes in [phase-8-plan.md](phase-8-plan.md) preview and run a fill and check an account. Two facts are easy to miss.

1. `GET /api/accounts/image` returns `{ image }`, the state of the image of the throwaway containers. `POST` on the same path starts its build in the background and answers 202.
2. A stale key, or a preview with problems, gives 409 with `{ error, preview }`, and ACC writes nothing.

ACC gives a volume one of seven states.

1. `ready` means that the volume holds only its account's login and stores a token.
2. `empty` means that the volume holds no login, or names the login without a token.
3. `missing` means that Docker has no volume with that name.
4. `wrong` means that the volume holds another login and not its own.
5. `mixed` means that the volume holds its own login and another one.
6. `unknown` means that the image is not built yet.
7. `error` means that the check failed.

The read of a volume follows these rules.

1. ACC asks `docker volume inspect` first. It never mounts a missing volume, because a mount would create it.
2. A throwaway container mounts that one volume read-only at `/gh` and nothing else.
3. The container runs with `--network none`, `--cap-drop ALL`, and `no-new-privileges` as the `vscode` user.
4. The container carries the labels `acc.kind=gh-volume-check` and `acc.instance=<instance>`. ACC removes it afterward with `docker rm -f`.
5. The container's `sed` replaces every token value in `hosts.yml` before the text leaves the container. ACC also hides any token-shaped text that still arrives.
6. `parseHostsYml` reads both layouts that gh writes. It needs no YAML library.
7. The read never calls GitHub.
8. The account's check then runs `gh auth status` in a second container, which mounts the volume read-only and has a network.
   That script copies the login to the container's own temp folder, because gh may write to its config folder.

The fill follows these rules.

1. The account decides both the login and the volume, so no caller can pair a login with another account's volume.
2. The preview lists numbered sentences. They say which login goes into which volume and that no other login is copied.
3. The preview refuses when the volume is `wrong`, `mixed`, or `error`. A volume therefore never ends up with two logins.
4. With the `unknown` state, the preview warns that ACC builds the image first. The fill then reads the volume and stops when it holds another login.
5. The confirm call checks the volume again and compares the plan key, so a stale key gives a 409 response.
6. ACC reads only that login's token with `gh auth token --hostname github.com --user <login>` in its own container.
   It removes `GH_TOKEN` and its relatives from the environment first, because gh would print them instead.
7. A throwaway container mounts only the target volume at `/home/vscode/.config/gh` and carries the label `acc.kind=gh-volume-fill`.
8. The container reads the token as one line from stdin and pipes it to `gh auth login --hostname github.com --git-protocol https --insecure-storage --with-token`.
   The pipe uses the shell's `printf` builtin, so the token never appears in a process's arguments.
9. The runner writes the token with the new `holdStdin` option of `CommandOptions`.
   Stdin stays open until the container exits, because the docker client drops output soon after its stdin closes.
10. ACC removes the container, forgets the token, and checks the volume again. The result is `ok` only when the volume is `ready`.
11. ACC never stores the token in SQLite, a file, or a log. Every error text passes through `scrubSecrets`.

`gh auth login --with-token` contacts GitHub.
gh 2.108.0 was tried on 2026-12-23 with a fake token and an unreachable proxy.
It failed with `error validating token: Get "https://api.github.com/": proxyconnect tcp`, so it calls GitHub's API before it saves the token.
gh also asks GitHub for the token's login, so the fill needs no login from Dave.
The preview therefore says that confirming contacts GitHub, and the page shows a "contacts GitHub" tag.

The throwaway containers run from the acc-runner image.
The runtime manager exposes `runnerImage` and `extraLabels` for this.
A fill or a check builds the image when it is missing, and the setup screen's `runner-image` check builds it as well.
The runtime manager also builds the image the first time it starts an ACC container.

### Placeholder values (milestone M23, spec section 12, item 70)

Phase 8 removed the two fixed identities and the warning for their placeholder values.

1. An account exists only after Dave confirms its form or after the account conversion. Both refuse a placeholder GitHub login.
2. The only placeholder left is the Vertex project `your-gcp-project`. `isPlaceholderVertexProject()` in `settings.ts` finds it, and the provider check fails on it.
3. `runtime/acc-container.ts` and `sessions/environment.ts` set no `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables without an account that has a commit name and email.
   git then refuses a commit with its own "Please tell me who you are."
4. `ghAsAccount()` in `runtime/adapters.ts` refuses to run `gh` for a project without a GitHub account.

### Project skills in sessions (spec section 6.19, item 13.3, and section 11, item 17)

The SDK takes no skill text, but it takes `plugins: [{ type: 'local', path }]`.
Each entry becomes one `--plugin-dir` flag of the Claude process, which runs inside the project's container.

1. The context passes `projectSkillsForSession` to the session manager as `projectSkills`.
2. Before Claude starts, `DockerSkillPluginWriter` writes a plugin named `acc-project` under `/tmp/acc/skills/<process id>` in the container.
   That folder belongs to the remote user, because the binary delivery creates `/tmp/acc` as that user.
3. The plugin holds `.claude-plugin/plugin.json` and one `skills/<name>/SKILL.md` per enabled skill.
   The description goes into the frontmatter as a JSON string, which YAML reads as a quoted string.
4. Each file travels over `docker exec -i` stdin to `cat`. No content appears on a command line.
5. A second exec compares each file's byte count with what ACC sent, because the docker proxy can cut a stream.
6. The session gets `plugins: [{ type: 'local', path, skipMcpDiscovery: true }]`. Claude Code shows each skill as `acc-project:<name>`.
7. The session manager removes the folder with `rm -rf` when the Claude process ends. The remove refuses any path outside `/tmp/acc/skills/`.
8. ACC never writes into the project's repo or worktree.
9. A skill name that Claude Code would refuse is left out. A failed write adds a note to the conversation, and the session starts without the skills.

### The judge's global files (spec section 6.19, item 9.2)

1. The conversation's `runtime_container` names the runtime where it ran.
2. When that runtime still runs, `runtimeGlobalFilesReader` reads its copies over `docker exec` as the remote user.
   The script prints at most 30,000 bytes of `CLAUDE.md` and `style-examples.md` from `CLAUDE_CONFIG_DIR`, or from `~/.claude` without it.
3. The reader starts no container. It reads nothing when the running container is not the one that the conversation used.
4. Otherwise the judge reads the host copies that ACC's own container mounts.
5. The judge input gets `globalFilesSource`, a sentence that names the copy. The prompt shows it in a `global_files_source` section.
6. `POST /api/review/conversations/:id/judge` also returns `globalFilesSource`. ACC does not store it, so no migration was needed.

### Tests

1. `test/settings-accounts.test.ts` covers the model routes. `test/accounts-volumes.test.ts` covers the volume read, check, preview, fill, stale key, refused token, image build, and `hosts.yml` parsing.
   It uses the fake Docker CLI in `test/helpers/fake-gh-docker.ts`, whose gh adds a login beside any login already there.
   Its test "never puts two logins into one volume" proves that ACC's own guard keeps the logins apart.
2. `test/session-skills.test.ts` covers the skills plugin with the fake SDK and a fake docker client. It also covers the judge's global files.
3. `test/web-accounts.test.ts` covers the page logic.
4. `ACC_DOCKER_TESTS=1 npx vitest run test/gh-volume-docker.test.ts` runs the status check against real Docker.
   It creates one volume with the labels `acc.test=true` and `acc.test.owner=m18-settings` and writes an invented `hosts.yml` into it.
   It checks that the result holds the login without the token and that a missing volume stays missing.
   It never mounts Dave's `gh-config` volumes and never runs a fill. At the end it removes only its own volume and containers.
   It uses `mcr.microsoft.com/devcontainers/base:bookworm`. Set `ACC_M18_IMAGE` to use another image with `sh`, `sed`, and a `vscode` user.
5. `test/e2e/m18.spec.ts` runs in the "core" project.
   It covers the Models section from the keyboard, the fill with its preview and focus, a refused volume with two logins, a stale preview, the image notice, and the page at 390px.
   It runs axe in light and dark mode and saves section screenshots to `/tmp/acc-screens`.
6. `test/e2e/server.mjs` gives the volume service a fake Docker CLI with in-memory volumes and a fake token reader.
   `POST /__e2e/gh-volumes` sets what the volumes hold and whether the image exists.
   The specs add invented accounts through the real routes, with the helpers in `test/e2e/helpers.ts`.

## Accounts (Phase 8)

`src/server/accounts/` implements section 5 of the Phase 8 spec.
The spec is [../superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md](../superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md).
The routes are listed once, under "Contracts" in [phase-8-plan.md](phase-8-plan.md). The types live in `src/shared/account-model.ts`.

An account is one GitHub login, Bitbucket user, NAS, or Asana token. Its label is free text that means nothing to ACC.
A project names at most one version-control account and one Asana account.

### Main files

1. `store.ts` reads and writes the `accounts` table. The table never holds a secret.
2. `service.ts` holds the rules: adding, changing, checking, and removing an account, the pre-filled forms, the owner map, and the accounts of a project.
3. `routes.ts` holds the account routes. No route returns a token or a private key.
4. `remote.ts` decides which kind of account a git remote needs, why an account does not fit, and which account to suggest.
5. `token-file.ts` keeps the Asana and Bitbucket API tokens in `<data dir>/asana-tokens.json` and `<data dir>/bitbucket.json`.
   Both files have mode 600 and are version 2, keyed by account ID.
6. `gh-volumes.ts`, `volume-tools.ts`, and `bitbucket/volume.ts` handle the login volumes.
7. `migrate.ts` converts an instance from before Phase 8.
8. `model-settings.ts`, `provider-settings.ts`, and `model-routes.ts` hold the model and provider settings, which are not accounts.

### Rules in code

1. A project's version-control account must be of the kind that its remote needs. A NAS account must also be for the remote's host.
   Any account fits a project without a remote, or with a remote on a host that ACC doesn't know. "None" always fits.
   `Project.accountProblem` says in a sentence or two why a saved account no longer fits, because a remote can change outside ACC.
   While it is set, ACC treats the project as one without an account. Its agents get no login and no commit identity.
2. The suggested account comes from the owner map first. Then ACC looks for an account whose login, workspace, or host matches the remote. Last, it takes the only Bitbucket account.
3. A change of a project's version-control account answers 409 while an agent works in the project or its container starts.
   Otherwise ACC ends the project's idle Claude processes and removes its ACC container when that container mounts the old login volume.
   It leaves a container that VS Code may be attached to, and the runtime manager then refuses to use that container.
4. An account can't be removed while a project uses it. The confirmed removal deletes the account's token and the row.
   It deletes a login volume or key files only when ACC named them for that account.
   An account from the conversion keeps its older volume or key files, because the other ACC instance may share them.
5. A GitHub account whose volume is filled keeps its login. Another login needs another account.
6. A failed check is a result that ACC stores, not an error.

### The account conversion

Migration `013_accounts.sql` only adds the table and the two project columns. `convertAccounts()` then converts the older "personal" and "work" data at the same start.

`prepareConversion()` runs before any migration, through the `beforeMigrate` argument of `openDatabase()`. It has two jobs.

1. It refuses to start when a project that is not removed uses "personal" or "work" and ACC can't find that GitHub login.
   ACC looks in the older saved settings first and then in the private defaults file, in either shape. The list needs the label "Personal" or "Work".
   The error names the projects, the file, and the entries that the file needs. Nothing has changed at that point.
2. It copies the database and both token files to `<data dir>/backups/before-accounts-<time>/`. The copies hold tokens, so the folder has mode 700 and each file has mode 600.
   A failed backup also stops the start. A start that fails again reuses an identical backup.

The conversion then follows these rules.

1. The column `projects.account` marks an instance that is not converted yet. The conversion drops it as its last step in SQLite.
2. A database that was born with the accounts table has `PRAGMA user_version` 8 or higher. It only loses the column and gets no account.
3. The conversion makes these accounts.
   1. Two GitHub accounts, "Personal" and "Work", keep the volumes `gh-config-personal` and `gh-config-work`. Two names with one login become one account.
   2. A Bitbucket account, "Work", keeps the volume `bitbucket-config`.
   3. A NAS account without a label keeps its key files in the SSH folder itself. It takes the commit identity that most of its projects used.
   4. Asana accounts, "Personal" and "Work", keep their tokens and workspaces.
4. A placeholder value never becomes an account.
5. Each project gets the account of the kind that its remote needs, or none when no account fits.
   A "personal" project on Bitbucket gets none, because the older Bitbucket token was the work one.
6. The owner map changes to account IDs, and the older settings keys go away.
7. Setup counts as complete when the conversion made an account and the instance has a project that is not removed.
8. The token files move to version 2 before the database changes. Each moved file notes which account ID an old entry got.
   A crash in between is therefore safe, because the next start reuses the same IDs. All changes in SQLite share one transaction.

### Tests

1. `createContext` takes `accounts: { runner, tokenReader, image, buildImage, volumeName }`.
   Under Vitest, the default token reader refuses every call. Docker is off unless a test opts in.
   A test that uses real Docker sets `volumeName`, so its volumes have `acc-test-` names.
2. `test/helpers/accounts.ts` puts invented accounts into a test's database.
3. `test/accounts.test.ts` covers the service and the routes. `test/accounts-migrate.test.ts` covers the conversion, its backup, its refusal, and its crash cases.
   `test/accounts-isolation.test.ts` covers what a container mounts and what a change of account does to it.

## Setup and readiness (Phase 8)

`src/server/setup/` implements sections 3 and 4 of the Phase 8 spec. The setup routes are in [phase-8-plan.md](phase-8-plan.md), and the types are in `src/shared/setup.ts`.

### Main files

1. `service.ts` runs the checks, stores their results in the `setup.checks` setting, and holds the setup-complete flag.
2. `checks.ts` holds the Docker, workspace, Claude binary, and model provider checks.
3. `host-path.ts` finds and proves the host path of the workspace.
4. `guard.ts` answers 409 on every route that adds, clones, creates, or imports a project while a check does not pass. Previews stay open.
5. `routes.ts` holds the setup routes, and `index.ts` builds the module.

### The checks

The seven checks are `docker`, `runner-image`, `host-path`, `workspace`, `claude-binaries`, `provider`, and `version-control`.

1. Reading the status never starts a check.
2. The `provider` result belongs to one project ID, region, and model. A change to any of them makes the check unchecked.
   The check tests the Google sign-in first and then makes one small model call.
3. The `version-control` check passes once one GitHub, Bitbucket, or NAS account passed its own check.
4. The `runner-image` check builds a missing image in the background, so no request waits for the build.
5. An add request runs the checks that never ran and the failing system checks.
   It also repeats a Docker pass, a failed account check, and a failed sign-in or network call that are more than a minute old.
   It never repeats a passing model call or a failed image build.
6. At startup, an instance whose setup is complete runs the system checks and every check that does not pass.
7. The bus carries `setup.changed` with `{ complete, ready }`.

### The host path

`HOST_WORKSPACE_DIR` is optional.

1. A set value always wins. ACC proves it but never falls back to another path.
2. Without it, ACC inspects its own container and reads the source of the mount that holds the workspace.
   It looks for its container under `ACC_SELF_CONTAINER`, then under the hostname, and then under the container ID in `/proc/self/mountinfo`.
3. The proof starts a short-lived container without a network, which mounts the path read-only and lists its top level.
   ACC compares each entry's name, type, size, modification time, and change time with its own view. Even an exact copy of the folder fails.
4. The container runs from ACC's own image, or from the acc-runner image when that one is gone. It carries the label `acc.kind=setup-host-path`.
5. ACC saves a proven path in `setup.hostWorkspaceDir` and uses it at once, without a restart.
   A Docker fault keeps the saved path. A path that is proven wrong is dropped.

### ACC's own Claude calls

`src/server/vertex-target.ts` reads the default provider at each call. The indexer, the classifier, the judge, the advisor, and the grader all use it, so a saved provider counts without a restart.
It names no target for a placeholder project, and none under Vitest without `ACC_LIVE=1`.

### Tests

1. `createContext` takes `setup`, which is `'ready'` or a `SetupOptions` object.
   1. When `VITEST` is set, as in the browser test server, the default is `'ready'`. Every check then passes, so other tests can add projects.
   2. An object simulates a fresh instance. It can replace `accounts`, `runner`, `probe`, `checks`, `runnerImage`, `now`, `selfRefs`, and `retryMs`.
   3. Under Vitest, the default runner and probe refuse every call without `ACC_LIVE=1`.
2. `test/helpers/fake-setup.ts` holds the fakes. `test/setup.test.ts`, `test/setup-host-path.test.ts`, and `test/vertex-target.test.ts` use no Docker and no network.
3. `ACC_DOCKER_TESTS=1 npx vitest run test/setup-docker.test.ts` proves the host path against real Docker. Add `ACC_LIVE=1` for one real model call.
4. A live test saves the real provider first, with `test/helpers/live-provider.ts`, because ACC ignores the environment's project ID under Vitest.

## Projects are added, never scanned (milestone M19)

Dave decided on 2026-12-23 that ACC never scans `~/workspace` for projects.
He adds each project himself, either by its folder or by its git origin.
He also decided that a cloned project lives in its own Docker volume, which ACC manages.
No project's container mounts `~/workspace` or another project's volume.

### What changed on the server

1. ACC never walks the workspace. It does not walk it at startup, on a timer, or on a route.
2. `discovery.ts` became `project-folder.ts`. It reads the facts of one folder and resolves a typed path.
3. `ProjectsStore.syncDiscovered` is gone. `addProject`, `addVolumeProject`, `markRemoved`, and `markMissing` replace it.
4. The indexer still runs at startup and every 10 minutes. It re-reads only the added projects and describes the ones that changed.
5. `POST /api/index` is gone. `GET /api/index` still reports the indexer's status.
6. Migration `011_added_projects.sql` adds `projects.storage`, `projects.volume_name`, and `projects.removed_at`.
   It also lets `project_creations.remote_kind` hold `bitbucket`.
7. Existing project rows stay as they are. ACC treats them as added projects.
8. The host conversation listing (spec section 6.15) never depended on discovery. It works per project from `hostPath` and the runtime folders.

### Add a project by folder

1. `POST /api/projects/add/folder/preview` takes `{ path, vcAccountId, asanaAccountId }` and returns `{ preview }`.
2. `POST /api/projects/add/folder` takes the same body plus `planKey` and answers 201 with `{ result }`.
   A stale plan key gets 409 with the new preview.
3. The path may be a host path under `HOST_WORKSPACE_DIR`, a path under `/workspace`, or a path relative to the workspace.
   `PathTranslator` maps it to the container path.
4. ACC refuses any `..` segment, a symlink that leads out of the workspace, the workspace root, a `.git` folder, and `.claude/worktrees`.
5. The preview shows the name, the slug, git and its remote, the dev container, the runtime, and the accounts.
6. The preview suggests a version-control account for the remote. An account of another kind than the remote needs is a problem. An account other than the suggested one only gives a warning.
7. Adding writes nothing into the folder. It only creates ACC's database record.
8. `GET /api/projects/add/status` tells the page whether the workspace mount exists. The Folder tab says so when it does not.

### Add a project by git origin

1. `POST /api/projects/add/clone/preview` takes `{ url, vcAccountId, asanaAccountId, slug? }` and returns `{ preview }`.
2. `POST /api/projects/add/clone` takes the same body plus `planKey`. It answers 201 when the clone worked and 502 with `{ result }` when it failed.
3. ACC accepts only https URLs, `ssh://` URLs, and `user@host:path` URLs.
   It refuses a leading `-`, `ext::` and every other transport, passwords in the URL, and path parts that start with `-` or `.`.
4. The clone never lands in `~/workspace`. ACC creates the volume `acc-project-<slug>`, or `acc-dev-project-<slug>` for the development instance.
   The volume carries the labels `acc.kind=project-volume`, `acc.instance`, and `acc.project-id`.
5. A throwaway container (label `acc.kind=project-clone`) mounts only that volume at `/project` and runs `git clone --no-recurse-submodules -- <url> /project`.
   The script sets `GIT_ALLOW_PROTOCOL=https:ssh` and `core.hooksPath=/dev/null`.
6. The clone uses only the chosen account's credentials, and they always reach the container on stdin.
   1. A GitHub https URL uses the token of the account's login. ACC fetches the token for this one call.
   2. A Bitbucket https URL uses the API token of the project's own Bitbucket account.
   3. An ssh URL to the NAS uses the SSH key of the NAS account for that host.
   4. Any other https host gets no credentials, so the clone works only for a public repo.
7. A second throwaway container (label `acc.kind=project-read`) has no network and mounts the volume read-only.
   It reports whether the repo has Claude files, a git remote, and a dev container.
8. The project's runtime is always an ACC container that mounts only its own volume at `/workspaces/<slug>`.
   A repo with its own `.devcontainer` still runs in an ACC container. ACC records the dev container as present but not used.
9. The pages say "Stored in ACC volume acc-project-<slug>" instead of a folder path.
   The project page tells Dave how to open the files in VS Code by attaching to the project's running container.

### What a volume project can't do yet

1. Milestone M22 (below) gave a volume project's tasks a branch and a worktree, created and read inside the project's own container.
2. Project settings can't change the project's files. The page shows a notice instead of the file sections.
3. The effective setup skips the comparison with the repo's files.
4. Trials exclude volume projects. Usage records don't capture commits for them.
5. No host conversation can belong to a volume project, because it has no host folder.

### Remove a project

1. `POST /api/projects/:id/remove/preview` takes `{ deleteVolume }` and returns `{ preview }`.
2. `POST /api/projects/:id/remove` takes `{ deleteVolume, planKey, confirmVolume }`.
3. Removal refuses while a conversation is active in the project.
4. A workspace project keeps its folder. ACC only sets `removed_at`, so adding the folder again brings back its tasks and history.
5. A volume project keeps its volume unless Dave ticks the box and types the volume's exact name in `confirmVolume`.
   The preview says that every file in the volume is lost unless it was pushed.
6. ACC deletes a volume only when its labels name this instance and this project.

### Bitbucket

1. A Bitbucket remote needs a Bitbucket account. The account routes save and check its token.
2. The account needs the Atlassian email as well as the token. ACC reads the Bitbucket username from the API at the first check.
3. ACC keeps the token, keyed by account ID, in `<dataDir>/bitbucket.json` with mode 600. The email, the workspace, and the optional project key live in the `accounts` table.
   The token is never stored in SQLite, and no route returns it.
4. The REST client signs in with Basic auth from the email and the API token.
   Git over https uses the user name `x-bitbucket-api-token-auth` and the token, through an environment credential helper.
5. A new Bitbucket project needs the exact `workspace/repo` typed in `confirmBitbucketRepo`. ACC then creates a private repo and pushes once.
6. Under Vitest the Bitbucket client refuses every call unless a test injects `bitbucketFetch`.
   A real call needs `ACC_BITBUCKET_LIVE=1`, and no test in this repo sets it.

### Pages

1. The Projects page has an "Add project" action. The empty state points to it. The "Re-index" button is gone.
2. The Projects page groups volume projects under "ACC volumes" and labels each row by the project's name.
3. `/projects/add` has three tabs, "Local", "Repo", and "New". Their IDs are `folder`, `origin`, and `new`. Older text calls the first two the Folder tab and the Git origin tab. `ADD_WAYS` holds their names and explanations, and the setup screen shares it. The arrow keys, Home, and End move between them.
   Each tab shows a preview first and a confirm button that names the change.
4. The project page has a "Remove project" panel with its own preview.
5. Settings lists Bitbucket accounts in its Accounts section. The token field clears after every save.

### The preview leads with a summary (milestone M32)

Dave reviewed the Add project UI on 2026-12-23 and chose to shorten its previews.
Each tab's preview panel now leads with a short summary of two or three sentences
(`folder-summary` or `clone-summary`), instead of the long preview.
The summary names the folder or the repo, the container, and that nothing changes outside ACC's own database or its new Docker volume.
A native `<details data-testid="folder-details">` (or `clone-details`) element, labeled "Show details", holds the rest: the facts list, the clone command, and the plan's numbered actions.
A problem or a warning always renders outside that disclosure. A blocking problem never hides.
Confirming the add or the clone needs no click on "Show details" first.

### Tests

1. `test/add-project.test.ts`, `test/clone-url.test.ts`, `test/project-volumes.test.ts`, `test/bitbucket.test.ts`, and `test/migration-011.test.ts` cover the server.
2. `test/project-folder.test.ts` covers the folder facts and path resolution, including `..` and symlink escapes.
3. `test/helpers/add-projects.ts` adds fixture folders the way Dave does. Every test that needed discovery now names its projects.
4. `test/helpers/fake-volume-docker.mjs` is a fake Docker CLI. Each volume is a temp folder. The clone runs a real `git clone` from a local bare repo, and the read runs ACC's real read script.
   It records every call with its stdin, so a test can prove that a token reached stdin and no argument.
5. `test/e2e/m19.spec.ts` runs in the "core" project.
   It covers both Add project tabs, a stale plan, a refused path and refused URLs, removal with a typed volume name, a Bitbucket account, and a Bitbucket creation.
   It runs axe in light and dark mode, checks the tabs from the keyboard, and checks the page at 390px.
   It saves screenshots to `/tmp/acc-screens`.
6. `test/e2e/server.mjs` adds the fixture projects itself and leaves `garden-planner` unadded for the Folder tab.
   It gives the project volumes the fake Docker CLI over a bare repo under `ACC_E2E_ROOT` and gives Bitbucket a recording fake.
   `GET /__e2e/project-volumes` reports the fake volumes and the calls, with stdin reduced to flags.

## Browser terminal for sign-in (milestone M21)

Milestone M21 built the browser terminal of spec section 6.8, items 3, 5, and 9, section 6.10, item 1a, and section 11, item 6.
Dave approved the feature and the xterm.js dependency on 2026-12-23.
The server code lives in `src/server/terminal/`.
The shared types live in `src/shared/terminal.ts`.
The panel lives in `src/web/components/TerminalPanel.tsx`, and `src/web/terminal-store.tsx` owns it for the whole page.
Its pure logic lives in `src/web/lib/terminal-logic.ts`.

### How the terminal reaches a container

1. The terminal needs a real TTY inside a container, and three tools could not give one.
   1. node-pty is a native module, and `.npmrc` sets `ignore-scripts=true`.
   2. `docker exec -t` needs a TTY on the client side, and the server has none.
   3. `docker exec -i` without `-t` gives no TTY, so gcloud, gh, and sf would not prompt.
2. `terminal/engine.ts` therefore calls the Docker Engine API with Node's own `http` module. It needs no Docker SDK.
   1. `POST /containers/{id}/exec` creates an exec with `Tty`, `AttachStdin`, `AttachStdout`, and `AttachStderr` set.
   2. `POST /exec/{id}/start` sends `Connection: Upgrade` and `Upgrade: tcp`. Docker answers 101, and the socket then carries raw terminal bytes in both directions.
   3. `POST /exec/{id}/resize?h=&w=` sets the window size.
   4. `GET /exec/{id}/json` reads the exit code after the stream ends.
3. The socket path comes from `DOCKER_HOST` when it starts with `unix://`. Otherwise it is `/var/run/docker.sock`, which is the socat copy in ACC's container.
   A TCP `DOCKER_HOST` is refused.
4. The stream never half-closes. The socat half-second cut in the section "Docker exec through the socat proxy" therefore does not apply.
5. Throwaway containers start and stop through the Docker CLI wrapper in `runtime/docker.ts`, so the fake CLI covers them in tests.

### What the browser may ask for

The browser never names a container, a user, or a command.
It opens `GET /api/terminal/ws?purpose=<purpose>&id=<id>&cols=<n>&rows=<n>`, and `terminal/targets.ts` maps the pair to a plan.

1. `purpose=signin-alert&id=<alert id>` reads an open sign-in alert or reminder.
   1. A Google alert uses the alert's runtime when it runs. A reminder has no runtime, so it follows rule 2.
   2. A GitHub alert runs `gh auth login --hostname github.com --git-protocol https --insecure-storage` in the alert's runtime.
   3. A Salesforce alert runs `sf org login device --alias <alias>` in the alert's runtime.
      `sf org login web` waits for a callback on port 1717, which a docker exec does not forward (spec section 11, item 10).
      The alias comes from the auth monitor's outcome for the alert's key, and it must match `^[A-Za-z0-9][A-Za-z0-9._@-]{0,79}$`.
   4. A Bitbucket alert opens a login shell in the alert's runtime, so Dave can fix a repo dev container's credentials.
   5. Any other alert kind is refused.
2. `purpose=google` without an id serves the Settings page.
   1. It uses a running runtime that mounts the shared gcloud volume. The first by name wins.
   2. Without such a runtime, it starts a throwaway container that mounts only that volume.
   3. It runs `gcloud auth login --update-adc --no-launch-browser`.
      The container has no browser and no forwarded callback port, so gcloud prints a link and asks for the code that Google shows.
3. `purpose=github-volume&id=<account ID>` signs in the login volume of one GitHub account (spec section 6.10, item 1a).
   1. The account picks the volume, so another account's volume is never part of the plan.
   2. ACC builds the acc-runner image first when it is missing.
   3. A throwaway container mounts only that volume at `/home/vscode/.config/gh` and runs the gh command above with `GH_CONFIG_DIR` set.
   4. A volume in the `wrong`, `mixed`, `error`, or `unknown` state is refused.
   5. A missing volume is allowed. Docker creates it, and the panel says so.
4. A runtime must be one that ACC knows and that runs now. `terminalRuntimesFrom()` joins the auth monitor's running runtimes with the runtime store's container IDs and users.
5. A runtime whose remote user is not `vscode` is refused. Every exec runs as `vscode`.
6. An unknown purpose or a malformed id closes the socket with code 1008 and a sentence that says why.

### Session rules

`TerminalService` in `terminal/service.ts` joins one WebSocket to one exec.

1. Each session gets a random 24-character ID.
2. At most three terminals are open at once. Another one gets a sentence and close code 1013.
3. Only one terminal per sign-in target is open at a time, such as one per gcloud volume.
4. A terminal closes after 10 minutes without input or output.
5. In a runtime, a wrapper writes the process ID to `/tmp/acc/term/<session>.pid` and then runs the command with `exec`, so the PID stays the same.
6. When the socket closes while the process runs, ACC hangs up the process group, waits one second, kills it, and removes the PID file.
   dash's `kill` takes no `--` and stops at the first bad number, so the script names each target in its own `kill`.
   A process that already ended is never killed, because its PID may belong to another process now.
7. A throwaway container carries the labels `acc.kind=terminal-signin`, `acc.instance=<instance>`, and `acc.terminal-session=<session>`.
   It runs with `--cap-drop ALL`, `no-new-privileges`, and `--user vscode`, and ACC removes it with `docker rm -f` when the terminal closes.
8. `main.ts` calls `ctx.terminals.sweep()` at start. It removes this instance's leftover sign-in containers and touches no other container.
9. Exit code 0 runs the plan's follow-up.
   1. A Google sign-in calls `recordSignIn(now, 'terminal')`, which is the same record as "I just signed in". This feeds the reminder clock (spec section 6.8, item 5). The runtime's auth checks then run in the background.
   2. A GitHub, Salesforce, or Bitbucket sign-in runs the runtime's auth checks again, so the alert closes when the check passes.
   3. A split volume sign-in checks the volume again with `GhVolumeService.refreshVolume()`. The panel shows the check's sentence.
10. A non-zero exit records nothing.

### Security controls

1. The app-wide local-only hook rejects a foreign Host or Origin on the upgrade, as on every request.
2. The terminal route adds a stricter rule. The upgrade must carry an Origin, and that Origin must name the same host and port as the request.
   A page that another local server serves, such as one on `localhost:3000`, therefore can't open a terminal.
3. `app.ts` now registers `@fastify/websocket` before the local-only hook.
   The plugin's own `onRequest` hook then marks the upgrade first, so a refused upgrade's raw socket is destroyed instead of left open.
4. ACC never logs the stream. Log lines carry only the session ID, the purpose, the container, and Docker's own error text.
5. ACC stores nothing from the stream in SQLite or a file. A test types and prints invented secrets and then searches the database files and the log for them.
6. The browser keeps the output only in xterm's memory.
7. A browser message larger than 64 KB of input is dropped with a sentence.
8. The panel turns the last `https` link that the command printed into a real link with `rel="noopener noreferrer"`. Other schemes never become links.

### The panel

1. A sign-in alert or reminder in the needs-you list shows "Open a terminal to sign in". A Bitbucket alert shows "Open a shell to fix it".
   The fix command and its Copy button stay below it as "Or run it yourself".
2. The Google sign-in section on the Settings page shows "Open a terminal to sign in".
3. Each GitHub login volume row shows "Sign in to GitHub" (or "Sign in again") beside the fill button. The row checks the volume again when the terminal ends.
4. The panel docks at the bottom of the window and stays open across pages.
   It names the container, whether the container is a project runtime or a throwaway one, the user, the command, and a sentence about the account that the sign-in changes.
5. The state tag reads Connecting, Connected, "Ended with exit code N", or Error. A status line under the terminal says the same in full sentences.
6. One terminal is open at a time. Opening another while one runs shows a notice that asks Dave to close the first one.
7. Close ends the command and returns focus to the button that opened the terminal.
8. xterm.js and its stylesheet load only when a terminal opens, from their own chunk.
9. The panel writes its height to `--term-dock-live`, and `html` uses it for `scroll-padding-bottom`. A focused control therefore scrolls clear of the panel (WCAG 2.2 criterion 2.4.11).

### Leaving the terminal from the keyboard

A terminal captures keys, so these rules keep the keyboard free.

1. Focus moves into the terminal when it opens.
2. The terminal takes every key, including Tab, because shells use Tab.
3. Escape leaves the terminal and moves focus to the "Close the terminal" button. Escape never reaches the command.
4. From that button, Tab and Shift+Tab move through the page as usual.
5. Enter or Space on that button ends the command and closes the panel.
6. The panel says rules 2 and 3 in a hint under the terminal, and the terminal screen names that hint as its description.

### Dependencies

1. `@xterm/xterm` 6.0.0 is the terminal. It is the latest stable release, and the only newer builds are betas.
2. `@xterm/addon-fit` 0.11.0 fits the terminal to its box. It is the stable release that pairs with xterm 6.0.0.
3. Both are pinned exactly. Neither has an install script or a native part, so `ignore-scripts=true` does not affect them.

### Tests

1. `test/terminal.test.ts` covers the request parsing, the mapping from purpose and id to container and command, and every refusal.
   It covers the session rules with a fake TTY and a fake Docker CLI from `test/helpers/fake-tty.ts`.
   It covers the route with a real listening server and a `ws` client, including the Origin and Host guard.
   It checks that the follow-up records a Google sign-in with the source `terminal`, and that nothing from the stream reaches the log or the database.
2. `test/web-terminal.test.ts` covers the panel's pure logic.
3. `ACC_DOCKER_TESTS=1 npx vitest run test/terminal-docker.test.ts` runs against real Docker.
   1. It starts one container from `mcr.microsoft.com/devcontainers/base:bookworm` with the labels `acc.test=true` and `acc.test.owner=m21-terminal`. It mounts nothing.
   2. It runs `echo ok` in a TTY as `vscode` and reads the output and the exit code.
   3. It types into a shell, resizes the TTY, and reads the new size from `stty size`.
   4. It proves that ending a session stops the process through its PID file.
   5. It removes only its own container. It never runs a real sign-in.
   6. Set `ACC_M21_IMAGE` to use another image with `sh` and a `vscode` user.
4. `test/e2e/m21.spec.ts` runs in the "core" project.
   It covers the alert button, a finished and a failed sign-in, the error state, Escape and Shift+Tab, the one-terminal rule, the Settings sign-ins, a split volume, and the page at 390px.
   It runs axe in light and dark mode and saves screenshots to `/tmp/acc-screens`.
5. `test/e2e/server.mjs` gives the terminal a fake TTY, a fake runtime list, and a fake Docker CLI.
   The fake TTY prints a scripted sign-in prompt and echoes what the test types. A line "ok" exits with code 0, and any other line exits with code 1.
   `POST /__e2e/terminal-runtimes` sets the running runtimes and reports how many terminals are open.

### Closing itself after a sign-in (milestone M26)

Dave decided on 2026-12-23, through his UI review, that the panel should close itself once a sign-in finishes. `TerminalPanel.tsx` now starts a countdown, `AUTOCLOSE_SECONDS` seconds long, only when the command exits with code 0. Any other end of the session, such as a non-zero exit, an error, or a disconnect, leaves the panel open so Dave can read it. Dave first set `AUTOCLOSE_SECONDS` to 5, then decided at 20:10 UTC on 2026-12-23 that 20 seconds suits WCAG 2.2.1 (Timing Adjustable) better, because it gives more time to find and use "Keep it open" from the keyboard before the panel vanishes; WCAG 2.2.1 holds at either length, since that button turns the timeout off outright rather than merely extending it. The panel shows the running countdown as plain text and the "Keep it open" button that cancels it; a separate, visually hidden live region announces the countdown once when it starts, so screen readers never hear every second tick by. Both the visible text and the announcement read off `AUTOCLOSE_SECONDS` through `countdownLabel()` and `countdownAnnouncement()`, and the e2e tests derive their expected text and their clock jumps from the same constant, so changing it needs no other edit. When the countdown reaches zero, the panel calls the same `onClose` handler that the Close button calls, so focus lands exactly where Close already puts it. If focus sits inside the terminal when the countdown starts, it moves to "Keep it open" at once, because the terminal stops taking input the moment the command ends and a keyboard or screen reader user would otherwise have no quick way to reach the one control that matters before the panel vanishes. Keep it open removes its own row once clicked or activated from the keyboard, so it sends focus on to the Close button first, the same place Escape already sends it, rather than let focus fall to the page. The pure helpers live in `terminal-logic.ts` (`autoClosesOn`, `countdownLabel`, `countdownAnnouncement`, `AUTOCLOSE_SECONDS`), and `test/e2e/m21.spec.ts` covers a successful auto-close, Keep it open by mouse and by keyboard, a failed sign-in that never starts the countdown, axe in light and dark mode while the countdown shows, and the countdown row at 390px. Every one of those tests installs Playwright's clock before the exit and advances it with `clock.runFor()` instead of waiting out the countdown in real time. Each tick reschedules its own one-second `setTimeout` from a React effect, and that effect needs a real turn of the browser's event loop before the next tick exists to fire. A single large `runFor()` or `fastForward()` call never yields for that turn, so it only ever fires the one timer that already existed when it was called; `advancePastCountdown()` in the spec calls `runFor(1000)` once per second instead, each its own `await`, so the chain actually plays out.

Dave decided on 2026-12-23, through a second round of UI review (milestone M29), that he also wants to dismiss the terminal early during the countdown. A "Close now" button now sits beside "Keep it open" in the countdown row, and clicking it calls the same `onClose` handler that the top "Close the terminal" button calls. While the countdown runs, Escape anywhere in the panel also calls `onClose` at once, through a capture-phase keydown listener that `TerminalPanel.tsx` attaches to the panel's own section element only while the countdown is active. This replaces today's Escape behaviour, which only moves focus to Close, for that one window; outside the countdown, such as while a command still runs or after a failed sign-in, Escape keeps moving focus to Close and never closes the panel on its own. `countdownAnnouncement()` now names both escape routes, "Keep it open" and "Close now", so the one-time announcement still tells the whole story in a single sentence. `test/e2e/m21.spec.ts` gained three tests for this: Close now ends the countdown at once and sends focus where Close already sends it, Escape during the countdown closes at once even when focus sits on "Keep it open", and Escape after a failed sign-in still only moves focus to Close and never closes the panel.

## Volume projects get task branches (milestone M22)

Dave decided on 2026-12-23 that a volume project's tasks get a branch and a
worktree too, the same as a workspace project's (spec section 6.13). ACC's
own container still can't mount a project volume, so every git and file
operation for a volume project's task runs through `docker exec` into the
project's own running ACC container, with the same mechanism
`RuntimeTaskAdapter` already used for `gh` (milestone M5,
`src/server/runtime/adapters.ts`).

1. `src/server/git/docker-runner.ts`'s `ContainerGitRunner` implements the
   `GitRunner` interface that `src/server/git/exec.ts`'s `ExecGitRunner`
   already implements. `GitService` runs exactly the same code against
   either runner, so every git view (changed files, diffs, the tree, file
   contents, branches, and worktrees) works the same way for both kinds of
   project. `TaskService.gitFor(project)` picks the runner and keeps one
   `GitService` per volume project, so its git version stays cached.
2. `src/server/tasks/container-files.ts` gives the task service the few
   plain file operations that creating a worktree needs beyond git: making
   the worktrees folder, and reading and appending `.git/info/exclude`
   (spec section 6.13, item 6). `LocalFileProbe` runs on ACC's own mounted
   folder. `ContainerFileProbe` runs small `sh -c` scripts inside the
   project's own container through the same executor as the git runner.
3. `TaskServiceDeps.volumeExec` is the `CommandExecutor` that both of these
   use. `src/server/context.ts` wires it to the same `RuntimeTaskAdapter`
   that already runs `gh`, through a new `volumeExec` option that defaults
   to `commandExecutor`.
4. `CommandExecutor.run` (`src/server/tasks/issues.ts`) grew a third,
   optional argument: `{ cwd, timeoutMs, input, env }`. `cwd` names the
   worktree folder inside the container, instead of the project's root
   folder. `RuntimeTaskAdapter.run` forwards it to `RuntimeManager.exec`,
   which already supported a `cwd` override.
5. A volume project's `containerPath` (`/workspaces/<slug>`) is the one path
   its own container mounts. There is no separate host path to translate,
   because a project volume is a named volume, never a bind mount. The same
   relative-versus-absolute worktree path rule applies (spec section 6.13,
   items 8a to 8c): ACC passes `--relative-paths` only when the project's
   own container has git 2.48 or later, which `RuntimeGitProbe.gitVersion`
   already reports.
6. `GitService.isRepoRoot` no longer calls `node:fs`'s `realpath` as its only
   check. A volume project's `containerPath` exists only inside its own
   container, never in ACC's own filesystem, so `realpath` always throws
   there. The method now falls back to comparing the two paths directly.
   `GitService.version()` runs `git --version` at `/` instead of
   `process.cwd()`, because `process.cwd()` is ACC's own folder, which does
   not exist inside a volume project's container either.
7. When `volumeExec` is unset, or the project's container can't be reached or
   started, the preview reports a problem, and the Start button stays
   disabled: ACC cannot promise a branch and a worktree it never confirmed it
   can create. This is different from a project that genuinely has no git
   repo at all, which still gets the pre-M22, non-blocking project-folder
   task, since that case is not about the container's reachability.
8. Finishing and cleaning up a task's worktree (`TaskService.removeWorktree`)
   runs `git worktree repair` and `git worktree remove` through the same
   container runner. It never deletes the branch and never pushes it (spec
   section 6.13, item 11). Pushing a task's branch, and never to the base
   branch, is something the agent's own `git push` does inside its task's
   conversation, which already runs in the project's own container for a
   volume project; the baseline deny list and the `PreToolUse` hook (spec
   section 6.7) apply the same way regardless of a project's storage.
9. `test/helpers/fake-container-exec.ts` is a fake `CommandExecutor`. It
   runs the real command locally, against whatever folder the test calls
   "root," the way a volume project's container sees exactly one path with
   no separate host path. `test/tasks.test.ts`'s "volume project tasks"
   tests use it for a full branch-and-worktree flow without Docker.
   `test/volume-tasks-docker.test.ts` runs the same flow against the real
   Docker daemon, gated by `ACC_DOCKER_TESTS=1`.

## The Bitbucket login volumes (milestone M24, spec section 6.10, item 6)

Milestone M24 filled one shared `bitbucket-config` volume. Since Phase 8, each
Bitbucket account has its own volume, `acc-bitbucket-<account ID>`, and only the
ACC containers of the account's own projects mount it. An account that came
from the older settings keeps `bitbucket-config`.

`BitbucketVolumeService` in `src/server/bitbucket/volume.ts` reads and fills a
volume, as `GhVolumeService` does for GitHub. The account routes in
[phase-8-plan.md](phase-8-plan.md) preview and run the fill, and the page shows
it on the account's card, `src/web/components/AccountCard.tsx`.

ACC gives a volume one of six states: `ready` (a credential line for
`https://bitbucket.org` with the right git user name), `empty` (the volume
exists but holds no credentials file), `missing` (Docker has no volume with
that name), `wrong` (an unrecognized shape, the wrong host, or the wrong git
user name), `unknown` (the image is not built yet), or `error` (the read
failed).

A new token marks the volume as not filled, because the volume still holds the
old token until Dave fills it again.

### What the volume holds, and how a container uses it

`containers/acc-runner/Dockerfile` already creates
`~/.config/acc-bitbucket` as the `vscode` user in every ACC container's base
image, the same way it pre-creates `~/.config/gh`. Docker copies a
directory's content, including its owner, into a brand-new named volume the
first time any container mounts it there, so a fresh volume always starts out
owned by `vscode`.

`BITBUCKET_GIT_ENV` in `src/server/runtime/constants.ts` sets
`GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=credential.https://bitbucket.org.helper`,
and `GIT_CONFIG_VALUE_0=store --file=<TARGETS.bitbucket>/credentials`. Every ACC
container of a project with a Bitbucket account gets these variables, without
an add-on. The fill writes exactly that file, in the one-line format
`git credential-store` reads, `https://<user>:<token>@bitbucket.org`.
`test/bitbucket-volume-docker.test.ts` proves the connection end to end: it
fills a volume, then starts a container with the same `GIT_CONFIG_*` variables
and runs `git credential fill`, and checks that git resolves the stored user
name and token from that file.

### The status check

1. ACC asks `docker volume inspect` first. It never mounts a missing volume,
   because a mount would create it.
2. A throwaway container mounts the volume read-only and runs with
   `--network none`, `--cap-drop ALL`, and `no-new-privileges` as the
   `vscode` user, carrying the labels `acc.kind=bitbucket-volume-check` and
   `acc.instance=<instance>`. ACC removes it afterward.
3. The check script never echoes the file's raw text. It rejects any shape
   other than exactly one `https://user:token@host` line, and for a line
   that matches, it extracts only the user name and the host through shell
   parameter expansion, which never touches the password part. A malformed
   file therefore can't leak a token no matter what it actually contains.
4. The check never calls Bitbucket.

### The fill

1. The fill refuses with a clear message when the account has no stored token
   (`BitbucketService.gitCredentials(accountId)` returns null), or when the
   volume is `wrong` or `error`.
2. The preview lists numbered sentences that name the exact file ACC writes,
   that the volume gets no network access, and that the token travels only
   over the container's standard input.
3. ACC builds the one line to write — `credentialLine()` — and
   percent-encodes the user name and the token with `encodeURIComponent`
   before joining them, so a literal `:` or `@` inside either one can never
   be mistaken for the line's own separators. The git user name is always
   `BITBUCKET_GIT_USER` (`x-bitbucket-api-token-auth`, from
   `src/server/bitbucket/client.ts`), the same name the clone and push
   executors already use.
4. A throwaway container mounts only the volume at `TARGETS.bitbucket`,
   read-write, and carries the label `acc.kind=bitbucket-volume-fill`. It
   runs with `--network none`, `--cap-drop ALL`, `no-new-privileges`, and
   `--user vscode`.
5. The container reads the line as one line from stdin with `IFS= read -r`,
   checks its shape again, writes it to `credentials` with `umask 077`, and
   sets the file to mode 600. The runner holds stdin open
   (`holdStdin: true`), the same workaround milestone M18 needed, because
   the docker client drops output that arrives soon after stdin closes.
6. ACC removes the container, forgets the token, and checks the volume
   again. The result is `ok` only when the volume is `ready`. Every error
   text passes through `scrubSecrets` (reused from `accounts/gh-volumes.ts`)
   with the token, so a failure can never quote it.
7. ACC never stores the token in SQLite, a second file, or a log.

### Tests

1. `test/accounts-volumes.test.ts` covers the read, the preview, the fill, the
   refusals, a stale plan key, and an unrecognized file shape, against
   `test/helpers/fake-bitbucket-docker.ts`.
2. `ACC_DOCKER_TESTS=1 npx vitest run test/bitbucket-volume-docker.test.ts`
   fills a labeled test volume against real Docker. It checks the file's
   mode and owner, that the fake token never appears in `docker inspect` of
   the container that wrote it, and that a container configured the way
   ACC configures one resolves that exact file. It never mounts Dave's
   real `bitbucket-config` volume and removes only its own volume and
   containers.
3. `test/e2e/m24.spec.ts` runs in the "core" project. It covers the
   preview, a stale preview, the fill of an account's volume, and the 390px
   layout.

### Left for a later milestone

The auth monitor already runs `git ls-remote origin` in every Bitbucket
project's runtime and raises a sign-in alert on failure (spec section 6.10,
item 6; `src/server/auth/monitor.ts`'s `isBitbucketRemote` and its
`bitbucket` check). That was already built before this milestone and needed
no change.
## Phone push alerts (Phase 7, milestone M25, GitHub issue #1)

### Design note: the push service is ntfy

Dave chose ntfy on 2026-12-23, because he already reads ntfy on his phone
through the Android app. The default server is the hosted `https://ntfy.sh`,
and Settings lets Dave point it at a self-hosted server instead. This
replaces the issue's "stop for Dave's choice" step: Pushover and Web Push
were candidates, but ntfy needed no decision because Dave already uses it.

### Two more decisions Dave made on 2026-12-23 at 18:47 UTC

1. ACC pushes only when an alert is still unanswered 2 minutes after it was
   raised, rather than at once. 2 minutes is the default, and Settings'
   "Push after" field lets Dave change it, including to 0 for at once.
2. A push for a project's alert needs both the global Settings switch and
   that project's own "Phone alerts" switch on project settings to be on. An
   alert with no project (for example a Google sign-in reminder) follows the
   global switch only. The per-project default is
   `DEFAULT_PROJECT_PHONE_ALERTS` in `src/shared/types.ts`. Both switches are
   read again when the delay expires, not only when the alert is raised, so
   that turning a project's switch off during the delay still stops the
   push.

### Dave set the per-project default to off on 2026-12-23 at 19:43 UTC

Dave decided that phone alerts start off for every project, including a
project that already existed before this milestone. He had chosen `true` as
a placeholder on 2026-12-23 at 18:47 UTC, while he was still deciding; this
later decision replaces that placeholder. `DEFAULT_PROJECT_PHONE_ALERTS` in
`src/shared/types.ts` is `false`, and migration `012_phone_alerts.sql`'s
`projects.phone_alerts_enabled` column defaults to 0. Dave must turn the
switch on, project by project, before that project's alerts reach his phone.

### What the delay does and does not survive

1. `connectPushEvents` in `src/server/push/wiring.ts` reads `delayMinutes`
   once, at the moment it schedules an alert's timer, and never reads it
   again for that same alert. Changing the "Push after" field on the
   Settings page therefore changes the delay only for an alert raised after
   that change; an alert that is already waiting keeps the delay it started
   with.
2. The pending timers live only in the server's memory, in the `pending` map
   inside `connectPushEvents`. A server restart drops every push that was
   still inside its delay when the server stopped, and ACC sends no
   catch-up push for it when the server comes back. Dave accepted this gap
   for a single-user local tool.

### Parts

1. `src/server/push/store.ts` keeps the ntfy server URL, the topic, the
   access token, the on/off switch, the delay, and the "no project names"
   choice in `<dataDir>/push-ntfy.json`, mode 600, exactly like the Asana
   tokens and the Bitbucket settings (`src/server/asana/tokens.ts`,
   `src/server/bitbucket/store.ts`). The topic and the token never reach
   SQLite, a log line, or a route response; a route may report only whether a
   topic and a token are configured, and at most the topic's last 3
   characters (`src/shared/push.ts`, `PushStatus`).
2. `src/server/push/sender.ts`'s `NtfySender` posts to
   `<serverUrl>/<topic>` with Node's built-in `fetch`, so M25 adds no
   dependency. It sets a `Title` header that starts with "ACC alert", a
   `Priority` header, and a `Tags` header, and a `Bearer` `Authorization`
   header when a token is saved. `sanitizeHeaderValue` strips non-ASCII and
   control characters and caps the length, since ntfy header values must be
   ASCII; `sanitizeProjectName` additionally strips `/` and `\`. A failed
   send retries with backoff up to `maxAttempts` (3 by default) and then
   logs exactly one line with no topic and no token, and the sender never
   throws, so a push can never crash the server or block alert handling.
3. `src/server/push/messages.ts` turns one or more alerts into a single
   `PushMessage`: the title and body hold only the alert's kind and,
   unless "no project names" is on, the project's display name (`Project.name`,
   never its `relPath`, which is a path). A batch of several alerts becomes
   one "N alerts need you" message.
4. `src/server/push/batcher.ts`'s `PushBatcher` collects push-worthy alerts
   for a short window (`collectWindowMs`, 2 seconds by default) and sends
   them as one message, and never sends a new batch sooner than
   `minIntervalMs` (60 seconds by default) after the last one, so a burst of
   alerts does not become a burst of pushes.
5. `src/server/push/wiring.ts`'s `connectPushEvents` subscribes to
   `alert.raised` only, the same way `src/server/alerts/wiring.ts` subscribes
   to the rest. A dedupe repeat or a reminder bump publishes `alert.updated`
   instead, so it is never seen here, and sends nothing. For each fresh
   alert, it waits `delayMinutes` (real time; under Vitest, tests drive it
   with fake timers) and then checks, all at that later moment: the alert is
   still open and not postponed, the global switch and topic are still
   configured and on, and, when the alert has a project, that project's
   "Phone alerts" switch is still on. Only then does it hand the alert to the
   batcher.
6. `src/server/push/service.ts`'s `PushService` wraps the store and the
   sender for the routes: `status()`, `save()`, `remove()`, and `test()`,
   which sends one real push regardless of the on/off switch so Dave can
   check the topic before turning the channel on.
7. `src/server/push/routes.ts` adds `GET`, `PUT`, and `DELETE
   /api/settings/push`, and `POST /api/settings/push/test`. The topic and the
   token travel only in the `PUT` body.
8. `src/web/pages/PushSettings.tsx`'s `PushSection` is the Settings section:
   the server URL, the topic, the optional token, the on/off switch, the
   delay in minutes, the "no project names" switch, and "Send a test push".
   Both secret fields clear after every save, the same way the Bitbucket
   token field does.
9. The per-project switch lives in SQLite, because it is a plain boolean,
   not a secret: migration `012_phone_alerts.sql` adds
   `projects.phone_alerts_enabled`, default 0. `ProjectsStore.setPhoneAlerts`
   writes it, and `ProjectSettingsService.setPhoneAlerts` exposes it at `PUT
   /api/projects/:id/settings/phone-alerts` the same way `setAccount` does,
   changing no project file. The project settings page's "Account, provider,
   and remote" panel has a "Phone alerts" subsection with the switch.

### Outbound only

The sender only sends an HTTP POST out to the configured ntfy server. M25
opens no port, no webhook, and no listener, so "The app must listen only on
127.0.0.1" (CLAUDE.md) is unaffected. A push can't open ACC either: a push
message never holds a URL, a path, a token, file contents, code, a prompt, or
tool input, by construction, since `buildPushMessage` builds the text only
from the alert's kind and the project's name.

### Tests

1. `test/push.test.ts` covers the settings routes and the secret-handling
   rules with the full app, and the delay, dedupe, Later, batching, and
   per-project-switch rules with a lighter harness (a real database, the real
   `AlertService`, `PushService`, and `connectPushEvents`, but not the full
   `createContext`/`buildApp`). The full app starts its own real background
   timers (the indexer, the hook, the review and trial tickers, the runtime's
   idle sweep, and the sign-in reminder clock); advancing Vitest's fake
   timers past those intervals fires all of them too, which is slow and
   unrelated to what these tests check, so the lighter harness avoids it. A
   recording fake `fetch` stands in for ntfy; no test reaches the network.
2. `test/live-push.test.ts` is gated behind `ACC_LIVE_PUSH=1` and
   `ACC_PUSH_TEST_TOPIC`. It sends exactly one real push to that topic and
   nothing else. No test in this repo sets `ACC_LIVE_PUSH`, and no test ever
   reads Dave's real ntfy topic.
3. `test/project-settings.test.ts` covers the phone-alerts route alongside
   the other database-only settings.

## Model providers, the default on Settings (milestone M36a, spec section 6.14)

Dave asked on 2026-12-24 at 03:49 UTC for a default model provider that a
project can override, and for an existing project to keep using whatever its
own dev container or its own Claude settings already name. Phase 2 had
already given each project a `provider_json` column, but six bugs made it
unreliable.

1. The session layer's `RuntimeHandle.inheritedEnv` was never filled, even
   when a repo dev container carried its own provider.
2. A repo dev container's `remoteEnv` provider variables never reached the
   session. `docker exec` does not inherit `remoteEnv` on its own.
3. A repo dev container that named no provider at all got none, instead of
   falling back to ACC's default.
4. A provider Dave forced in ACC could silently lose to a project's own
   `.claude/settings.json` or `.claude/settings.local.json`, since nothing
   stopped the project's own files from naming a different one.
5. A custom Vertex project that left its project ID blank lost the
   default's project ID entirely, instead of falling back to it.
6. The default Vertex project ID had three disagreeing sources: ACC's own
   environment, the private defaults file, and a hard-coded placeholder,
   with no single order among them.

This milestone fixes all six and gives the Settings page its own "Model
provider" section for the default. Dave decided on 2026-12-24 at 03:51 UTC
that ACC builds the Vertex provider only; the data model still leaves room
for a later kind (spec section 6.14, item 4).

1. A project's `provider_json` column now holds one of three shapes. `null`
   means "own setup": the project's own dev container or its own Claude
   settings decide, which is a change from Phase 2, where `null` meant the
   default. `{"kind":"default"}` forces ACC's default provider even over the
   project's own files. `{"kind":"vertex","env":{...},"model"?}` forces a
   specific Vertex project and region, merged over the default's env for any
   field it leaves out. `src/server/providers/store.ts`'s
   `parseProviderJson` and `providerJsonFor` are the only places that read or
   build this column now; the duplicate parsers that used to live in
   `src/server/sessions/environment.ts` and
   `src/server/project-settings/service.ts` are gone.
2. `src/shared/providers.ts` holds the types both the server and the web
   client import: `PROVIDER_VARS`, `ProviderKind`, `ProviderSetting`,
   `Provider`, and `DetectedProvider`. The data model already recognizes a
   non-Vertex provider's markers, without building one. `NON_VERTEX_MARKERS`
   and `SECRET_PROVIDER_VARS` are what let it.
3. `src/server/providers/detect.ts`'s `detectOwnProvider` combines a dev
   container's resolved environment, its devcontainer metadata's
   `remoteEnv`, and the parsed `.claude/settings.json` and
   `.claude/settings.local.json` files into one `DetectedProvider`, with the
   local settings file winning over the project settings file, which wins
   over `remoteEnv`, which wins over the container's own environment, for
   the same variable. `readOwnProvider` does the same from disk, with a
   symlink-escape guard and a 256 KB file-size cap, for the Project settings
   page's static view. `devcontainerProviderNames` reads a devcontainer.json
   file's text for a future Add Project preview (milestone M36b): it reports
   only variable names, not dev container's actual values, describes
   `${localEnv:NAME:default}` instead of resolving it, names a Docker
   Compose dev container's provider as unknown, and redacts a secret
   variable's value.
4. `src/server/sessions/environment.ts`'s `buildSessionEnv` now also returns
   `forcedEnv`. `src/server/sessions/manager.ts` passes `forcedEnv` as
   `Options.settings.env`, the SDK's flag-tier settings, whenever ACC forces
   the default provider or a specific Vertex project. The SDK's own
   documentation for `Options.settings` states that the flag tier has "the
   highest priority among user-controlled settings," ahead of the project's
   own settings files; `test/claude-env-precedence.test.ts` (below) checks
   this against a real Claude Code CLI rather than trusting the comment
   alone. This is what stops a project's own `.claude/settings.json` from
   silently overriding a provider Dave forced in ACC.
5. `src/server/sessions/runtime-port.ts`'s `adaptRuntimeManager` now passes
   a repo dev container's `providerEnv` through as `inheritedEnv` on the
   session-layer `RuntimeHandle`. Before this milestone, `inheritedEnv` was
   always empty. As a result, a dev container's own provider never reached
   the session. The old code called `adaptRuntimeHandle(h)` with no second
   argument. `src/server/runtime/manager.ts`'s `providerEnvFromContainer`
   builds that value from `docker inspect`'s reported environment and the
   devcontainer metadata's `remoteEnv`, skipping any value that still holds
   an unresolved `${...}` substitution.
6. `src/server/accounts/provider-settings.ts` is the Settings page's "Model
   provider" section: `GET /api/settings/provider` and
   `PUT /api/settings/provider` (`src/server/accounts/model-routes.ts`). The view
   reports a `source` of `saved`, `private-defaults`, `acc-environment`, or
   `placeholder` (`Settings.defaultProviderSource`,
   `src/server/settings.ts`), matching the fallback order in spec section
   6.14, item 2. Saving refuses the placeholder project ID
   `your-gcp-project` by name. Saving a pre-filled value stores it even when it
   equals the default, because setup needs a saved value. `src/web/pages/AccountSettings.tsx`'s
   `ProviderSection` is the page's React half.
7. The Project settings page's own "Account, provider, and remote" section
   (`src/web/pages/ProjectSettingsPage.tsx`) now offers three radio options
   instead of two: the project's own setup, the default provider, and
   another Vertex project. The "own setup" option's hint names what ACC
   actually detected, through `ownSetupHint`, instead of describing the
   mechanism in the abstract.

### Tests

1. `test/provider-detect.test.ts` covers `detectOwnProvider`'s merge and
   model precedence, `readOwnProvider`'s file reads, its symlink-escape and
   oversized-file refusals, and `devcontainerProviderNames`'s JSONC parsing,
   `${localEnv:...}` description, Compose detection, and secret redaction.
2. `test/provider-settings.test.ts` covers the Settings page's provider
   routes: the placeholder refusal, a real save, the `source` field through
   all four fallback layers, and that Fastify's `additionalProperties:false`
   schema silently strips an unrecognized field rather than rejecting the
   request, the same as every other PUT route in this codebase.
3. `test/session-parts.test.ts` and `test/sessions.test.ts` cover
   `buildSessionEnv` and the full session manager: a forced provider riding
   `Options.settings.env`, a repo dev container's own provider and model
   winning with no forced settings, a repo dev container that names nothing
   falling back to the default, and an ACC container's own Claude settings
   files naming a provider without ACC forcing one.
4. `test/claude-env-precedence.test.ts` is gated behind `ACC_HOOK_E2E=1`. It
   runs the real Linux Claude Code CLI ACC ships
   (`@anthropic-ai/claude-agent-sdk-linux-x64`) with a deliberately closed
   `ANTHROPIC_BASE_URL`. The first network request then fails fast, well
   after a `SessionStart` command hook already ran and wrote the env it saw
   to a file. It checks that the local settings file's env wins over the
   project settings file's env, and that flag-tier settings
   (`Options.settings.env`) win over both files, in the actual environment a
   real CLI resolves. It starts no Docker container and needs no Vertex
   call to succeed.

## Model providers, Add project (milestone M36b, spec section 6.14)

Dave's 2026-12-24 request also covered Add project. He asked that it offer
the same default-with-override choice that milestone M36a built for a
project's own settings page. This milestone adds that choice to both of Add
project's tabs. The two tabs are the Folder tab and the Git origin tab.

1. `src/shared/add-project.ts` adds `ProviderChoice`. This is the form's
   input shape. It has the same three fields as the project settings page's
   provider PUT body.
2. The same file adds `ProviderPreview`. This is what a preview shows about
   the choice. It holds the resolved `kind` and `provider`, the folder's
   `detected` own setup, the default provider's project ID and region, a
   one-sentence `sentence` for the short summary, and a `hints` record. The
   `detected` field is `null` for a clone. ACC has not read the repo yet in
   that case. The `hints` record holds all three choices' longer
   explanations at once.
3. The field carrying this choice is named `modelProvider`, not `provider`,
   on `AddFolderInput`, `AddFolderPreview`, `AddCloneInput`, and
   `AddClonePreview`. `AddClonePreview` already had a `provider` field for
   the git host, typed `'github' | 'bitbucket' | 'nas' | 'other'`. The new
   field needed a different name to avoid colliding with that one.
4. `src/server/add-project/provider-preview.ts` is new. Its
   `buildFolderProviderPreview` runs detection on a folder that is not a
   project yet. It calls `readOwnProvider` for `.claude/settings.json` and
   `.claude/settings.local.json`. It also calls the new
   `readDevcontainerConfigText` (`src/server/providers/detect.ts`) and
   `devcontainerProviderNames` for `.devcontainer/devcontainer.json`. No
   container is running yet to ask for its resolved `containerEnv`. Reading
   the config file's text is the only option at this point. Both reads pass
   the whole workspace mount as the symlink-escape boundary, not the folder
   itself. This matches the doc comment that `readOwnProvider` already
   carried for exactly this case.
5. `buildCloneProviderPreview` runs no detection at all. ACC cannot read a
   repo before it clones it. Spec section 6.14, item 3, states this rule
   against starting a container or reading a file at preview time. Its
   `detected` field is therefore always `null`.
6. The default choice differs by tab. The folder tab's `defaultFolderChoice`
   picks "own" when detection found a provider, Vertex or otherwise. It
   picks "default" when detection found nothing. The git origin tab always
   starts at "own." Nothing is known yet about the repo's own setup at that
   point. Both `buildFolderProviderPreview` and `buildCloneProviderPreview`
   still accept an explicit `ProviderChoice` from Dave. That explicit choice
   always wins over the tab's default.
7. A folder's own setup can be in one of three states. The preview text
   tells all three apart. The first state is that detection confidently
   names nothing. The `confidentlyNamesNothing` function reports this state.
   That same function also gates the placeholder warning below. The second
   state is that detection names something. The third state is that ACC is
   not sure. The folder's `.devcontainer` config uses Docker Compose in that
   third state. `devcontainerProviderNames` could not read that config. The
   third state never claims a fallback to the default provider. ACC cannot
   confirm that claim in this state.
8. The preview's `warnings` array gains a sentence under one condition. The
   condition has two parts. The effective choice must use ACC's default
   provider. That default must still be the placeholder `your-gcp-project`.
   The sentence reads: "ACC's default Vertex project ID is still the placeholder
   your-gcp-project. Set it on the Settings page, under Model provider."
   This sentence fires for an explicit "default" choice. It also fires for
   "own," when detection is confident that the folder names nothing.
9. `projects-store.ts`'s `addProject` and `addVolumeProject` take an options
   object now, instead of a positional `now` string. The options object adds
   `providerJson` as a sibling field next to `now`. Both methods write
   `provider_json` in the same `INSERT` or `UPDATE` statement that writes the
   rest of the row. No code path can add a project without its provider
   choice landing in the same transaction as the project row. The new
   `providerJsonOf(relPath)` method reads a project's stored column back.
   `AddProjectService.planFolder` calls it to add a warning. The warning
   fires when a re-add would overwrite a previously saved choice with a
   different one.
10. `src/web/components/ProviderField.tsx` is the three-way radio control.
    It started as part of `ProjectSettingsPage.tsx`'s `AccountSection`. This
    milestone extracts it into its own component. Add project's two tabs
    reuse it instead of duplicating its markup. The component takes the
    current `ProviderFieldValue`, an `onChange`, and all three `hints` at
    once. Switching the radio therefore needs no network round trip to show
    the right hint text. `ProjectSettingsPage.tsx` now renders this shared
    component with `legendHidden` set. Its own "Model provider" `<h3>`
    heading already announces the control. Add project's two tabs have no
    such heading. They render the component with a visible legend instead.
    A new `.choice-row.choice-col` CSS rule stacks the three
    choices in one column. The existing `.choice-row` rule and the 24px
    radio sizing rule in `components.css` already covered the target-size
    rule on their own.
11. `AddProjectPage.tsx`'s `FolderTab` and `OriginTab` each hold a `provider`
    value and a `providerSet` flag. Before `providerSet` becomes true, a
    preview request sends no `modelProvider` field at all. The server then
    decides the default on its own. The first response's `modelProvider.kind`
    becomes the local value. For a "vertex" response, its resolved `env` and
    `model` become the local value too. That same response also sets
    `providerSet` to true. Every later request sends the explicit current
    value. The `account` field already followed this same pattern. Changing
    the provider's kind re-runs the preview immediately. Changing the
    account already worked the same way. Editing a Vertex project ID,
    region, or model field does not re-run the preview on every keystroke.
    Confirming after such an edit relies on the existing stale-plan 409
    response. Editing the folder path or the clone URL already relied on
    that same response before this milestone.
12. The short summary gains a fourth sentence. It comes from
    `preview.modelProvider.sentence`. Two examples are "Sessions use the
    project's own Vertex setup." and "Sessions use the default provider
    (Vertex project your-gcp-project)." Dave dropped one sentence from the
    folder summary on 2026-12-24 at 03:19 UTC. The section above on milestone
    M32 describes that decision. This new fourth sentence comes from Dave's
    same-day 03:49 UTC request. It is new work, not a reversal of the
    earlier decision. The full details also gain a "Model provider" row. Its
    text reads `preview.modelProvider.hints[preview.modelProvider.kind]`.

### Tests

1. `test/add-project.test.ts` gained a `describe` block for the folder tab's
   provider choice. It covers detection of a Vertex setup named in
   `.claude/settings.json`, detection of one named only in
   `.devcontainer/devcontainer.json`, detection of a non-Vertex marker, and
   detection of nothing at all. It also covers the two tabs' differing
   defaults, the placeholder warning, that warning's clearing once Dave
   saves a real default project ID, forcing "default" or "vertex" over a
   folder's own setup, an invalid Vertex project ID blocking the add, a plan
   key that changes when only the provider choice changes, the stored
   `provider_json` for a plain add, and a re-add's overwrite warning.
2. The same file gained a second `describe` block for the git origin tab's
   provider choice. It covers the "own" default with no detection, forcing
   "default" with its placeholder warning, and a stored Vertex choice with
   its model.
3. A third `describe` block covers the route schema. It checks the enum
   rejection for an unknown `kind`. It also checks that Fastify's schema
   validation strips an unrecognized field rather than rejecting the
   request. The M36a provider route already followed that same convention.
4. `test/e2e/m36b.spec.ts` covers both tabs in the browser. It checks the
   Folder tab's provider sentence and its detected choice. It checks opening
   "Another Vertex setup." It checks the Git origin tab's choice. It checks
   keyboard use. It checks axe in both color schemes.
