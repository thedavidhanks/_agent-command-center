# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Agent Command Center (ACC) is a local web app for operating Claude Code agents
across Dave's projects. Dave is its only user. Dave decided on 2026-12-23 that
ACC does not scan `~/workspace` for projects. Instead, Dave adds each project
by pointing ACC at its folder or its git origin.

The app is built through Phase 9. The server lives in `src/server/`. The
front end lives in `src/web/`. The tests live in `test/`. The design spec
in
[docs/superpowers/specs/2026-12-22-agent-command-center-design.md](docs/superpowers/specs/2026-12-22-agent-command-center-design.md)
is the source of truth. Read the relevant section before building anything,
and cite its section numbers in plans and commits.

Work proceeds in phases (spec section 8):

1. Phase 0 is approval of the design.
2. Phase 1 builds this app's dev container. Section 7 lists its files, mounts,
   environment, and "done when" checks. The dev container predates the app
   build.
3. Phase 2 builds the core app. It started with the path translation spike
   in section 6.5. Phase 2 is built.
4. Phases 3 to 6 cover creation and catalog, files and branches, catching and
   improving agents, and agent trials. Phases 3 to 6 are built.
5. Phase 7 covers phone alerts. It started as a GitHub issue. Dave approved
   filing it on 2026-12-23. That issue became issue #1. Phase 7 is built.
6. Phase 8 covers first-run setup and labeled accounts. Its spec is
   [docs/superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md](docs/superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md).
   Dave approved it on 2026-12-25. That spec is the source of truth for
   Phase 8, and the main spec stays the source of truth for everything else.
   Section 8 of that spec sets how the build agent reports on ntfy. Section
   11 lists its acceptance checks. Phase 8 is built.
7. Phase 9 covers explained permission prompts. A permission prompt shows
   what the call does and why the agent asks. Its spec is the main spec's
   section 6.7, items 21 to 28, and its acceptance checks are in section 8.
   Dave approved it on 2026-12-26. He decided that it is built after Phase 8
   merges, on its own branch. Phase 9 is built on the `phase-9` branch.

## Commands

Run every command from the repo root.
[docs/build/DEVELOPING.md](docs/build/DEVELOPING.md) explains each command,
the environment variables, and the code layout.
[docs/build/DAILY.md](docs/build/DAILY.md) explains how to run the daily
instance.

The build needs Node 22. The dev container's default `node` is v26. Run this
line in every shell before `node` or `npm`:

```sh
export PATH=/usr/local/share/nvm/versions/node/v22.24.0/bin:$PATH
```

1. `npm ci` installs the pinned dependencies from `package-lock.json`.
2. `npm run dev` starts the server with `tsx watch` and starts Vite on port
   5173.
3. `npm run build` builds the front end into `dist/web` and the server into
   `dist/node`.
4. `npm start` runs the built server.
5. `npm test` runs the Vitest suite once.
6. `npm run typecheck` checks the server, the tests, and the front end with
   `tsc`. The repo has no lint script.
7. `npm run test:e2e` builds the app and runs the Playwright browser tests.
   Install Chromium once per container with
   `npx playwright install --with-deps chromium`.

The project's `.npmrc` sets `ignore-scripts=true`. Without it, `npm ci` runs
`node-gyp rebuild` for `better-sqlite3`. That rebuild needs a full Python. The
dev container's Python lacks the `shlex` module, so the rebuild and `npm ci`
would fail. `better-sqlite3` does not need the rebuild, because it ships
prebuilt binaries for x64 and arm64.

The browser tests always use ports 4397, 4398, and 4399. Two e2e runs from different
worktrees therefore collide. Run them one at a time, and pass
`--output=<folder>` to `playwright test` to keep each run's results apart.

Some tests reach real services, so they run only when a variable is set.

1. `ACC_LIVE=1` turns on the tests that call Claude on Vertex. Examples are
   `test/live-index.test.ts`, `test/live-review.test.ts`, and
   `test/live-explain.test.ts`.
2. `ACC_DOCKER_TESTS=1` turns on the tests that use the real Docker daemon.
   Examples are `test/runtime-docker.test.ts` and
   `test/gh-volume-docker.test.ts`.
3. The live history, session, and trial tests need both `ACC_DOCKER_TESTS=1`
   and `ACC_LIVE=1`.
4. `ACC_HOOK_E2E=1` turns on `test/hook-e2e.test.ts`, which runs a real Claude
   Code CLI against the outside-session hook.
5. `ACC_DOCKER_PLAYWRIGHT=1` adds the Playwright add-on build to the Docker
   runtime tests.
6. `ACC_LIVE_MODEL` picks another model for the live tests.
   `ACC_M18_IMAGE` picks another image for the GitHub volume test.
   `ACC_SCREENS_DIR` picks the screenshot folder for the browser tests.
7. `ACC_LIVE_PUSH=1` turns on the live ntfy test, `test/live-push.test.ts`,
   together with `ACC_PUSH_TEST_TOPIC`, which names the topic it pushes to.

`node deploy/smoke-test.mjs` tests the daily instance's image and compose
file without touching the real daily instance.

`ACC_PRIVATE_DEFAULTS` is a runtime setting, not a test gate. It names the
private defaults file, which supplies Dave's real account, NAS, and Vertex
project values outside the repo. Without it, every setting keeps its
placeholder default.

## Versions

Dave decided on 2026-12-27 that every merge into `main` raises the version,
and that versions follow semantic versioning (MAJOR.MINOR.PATCH). Pick the step
by the largest change on the branch:

1. **Patch** is for a bug fix, or for a change that Dave does not see in the
   app, such as docs, tests, or a refactor.
2. **Minor** is for a new feature or a visible change that keeps existing
   data, settings, and installs working.
3. **Major** is for a breaking change. Examples are a removed feature, or an
   update that needs Dave to change `deploy/.env`, reinstall the hook, or
   convert data by hand.

While the major version is 0, a breaking change raises the minor version
instead. Dave decides when ACC becomes 1.0.0, so ask before you use major.

On the branch, run `npm version <patch|minor|major> --no-git-tag-version` and
commit `package.json` and `package-lock.json` before you merge. Raise the
version by one step from `main`, however many commits the branch has. The hook
`.claude/hooks/require-version-bump.mjs` blocks an agent's merge otherwise. It
checks the step but cannot check that the step fits the change.

## Planned stack (spec section 9)

1. The server uses Node 22, TypeScript, Fastify, and `ws`.
2. The front end uses React and Vite.
3. The database is SQLite through `better-sqlite3`, with FTS5 for search.
4. Agents run through `@anthropic-ai/claude-agent-sdk`.
5. ACC's own Claude calls (indexer, classifier, judge) use
   `@anthropic-ai/vertex-sdk`.
6. Server tests use Vitest. Browser tests use Playwright.
7. The front end must be designed with the `impeccable` skill.

Ports: the daily instance serves the API and the built front end on 4317. The
development instance uses 4318. Vite serves the front end on 5173 in
development and proxies the API.

## Architecture in brief

1. The app server runs in its own container. It mounts the host's
   `~/workspace` at `/workspace` and reaches Docker through the host's socket.
2. Every agent runs inside its own project's container. That container is
   either the repo's own dev container or an `acc-<slug>` container that ACC
   builds from a definition in `containers/<slug>/`.
3. The SDK's `spawnClaudeCodeProcess` option replaces the local Claude process
   with `docker exec -i` into the project's container. The app copies the
   matching Linux Claude binary into each container with `docker cp`.
4. Docker resolves bind-mount sources on the host. Every path that the app
   gives to Docker must therefore be translated to a host path through
   `HOST_WORKSPACE_DIR`.
5. The prompt broker handles two sources. ACC sessions reach it through the
   SDK's `canUseTool`. Outside sessions reach it through a `PermissionRequest`
   hook that calls the app on port 4317.
6. Each task in a git project gets a branch and a worktree at
   `.claude/worktrees/<branch>`. Relative worktree paths are used only when the
   runtime has git 2.48 or later (section 6.13).
7. SQLite lives in a named Docker volume (`acc-data` or `acc-data-dev`), never
   in a bind mount.
8. Apps created by ACC live in `projects/<slug>/`, which `.gitignore` must
   exclude.

## Rules that code must enforce

These come from the anti-goals (section 3) and security (section 10). Breaking
one counts as failure even when the feature works.

1. One project's agents must not read another project's files or use another
   project's GitHub account. ACC containers mount only their own project folder
   and only one version-control login volume, the project's own.
2. ACC must not edit a file outside `projects/` until Dave confirms a preview
   that describes the change.
3. ACC must never run `gh pr merge` or push to a base branch. The baseline deny
   list and a `PreToolUse` hook enforce this for agents (section 6.7).
4. A fault in the outside-session hook must exit with code 0 and no output. The
   hook must exit at once when `ACC_MANAGED=1` is set.
5. The app must listen only on `127.0.0.1`.
6. GitHub tokens are fetched per conversation and are never stored in SQLite.
7. ACC never writes to Asana.

## Constraints from Dave's environment

1. Dave uses a Windows 11 x64 desktop and a MacBook Air M2. Containers on the
   MacBook run Linux on arm64. Everything ACC builds must work on both, so
   images must avoid architecture-specific downloads and host paths must not
   assume Windows.
2. The Windows host has no GitHub CLI and no devcontainer CLI. Run `gh` and
   `devcontainer` inside a container.
3. Claude runs on Vertex AI. The project comes from `ANTHROPIC_VERTEX_PROJECT_ID`
   in the private, git-ignored `.env` file at the repo root. The region is
   `global`. The default model is `claude-opus-5-5`.
4. Container users must be `vscode` with home `/home/vscode`. The shared
   `claude-code-config` volume stores plugin paths under that folder.

## Working on the spec

1. Record each of Dave's decisions in the spec with its date.
2. Section 11 lists choices left to the builder. Section 12 lists calls made
   without Dave's explicit decision. Move an item out of section 12 once Dave
   confirms it.
3. Write spec prose in the style that Dave's global `CLAUDE.md` requires.
