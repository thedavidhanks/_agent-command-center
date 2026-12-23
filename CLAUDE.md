# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Agent Command Center (ACC) is a local web app for operating Claude Code agents
across every project in `~/workspace`. Dave is its only user.

The repo contains no code yet. Its only content is the design spec in
[docs/superpowers/specs/2026-12-22-agent-command-center-design.md](docs/superpowers/specs/2026-12-22-agent-command-center-design.md).
The spec is the source of truth. Read the relevant section before building
anything, and cite its section numbers in plans and commits.

Work proceeds in phases (spec section 8):

1. Phase 0 is approval of the design.
2. Phase 1 builds this app's dev container. Section 7 lists its files, mounts,
   environment, and "done when" checks.
3. Phase 2 builds the core app. It must start with the path translation spike
   in section 6.5.
4. Phases 3 to 7 cover creation and catalog, files and branches, catching and
   improving agents, agent trials, and phone alerts.

Update this file with real build, lint, and test commands once a
`package.json` exists. Do not guess at commands before then.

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
   and only one GitHub login volume.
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
3. Claude runs on Vertex AI in project `rice-tti-pocs`, region `global`. The
   default model is `claude-opus-5-5`.
4. Container users must be `vscode` with home `/home/vscode`. The shared
   `claude-code-config` volume stores plugin paths under that folder.

## Working on the spec

1. Record each of Dave's decisions in the spec with its date.
2. Section 11 lists choices left to the builder. Section 12 lists calls made
   without Dave's explicit decision. Move an item out of section 12 once Dave
   confirms it.
3. Write spec prose in the style that Dave's global `CLAUDE.md` requires.
