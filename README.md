# Agent Command Center

Agent Command Center (ACC) is a local web app that runs Claude Code agents
across Dave's projects. Dave is its only user. The app never serves a user
other than Dave. It also never accepts a request from outside Dave's own
machine.

ACC has built every phase through Phase 8 of its design. Phase 7 adds phone
alerts through ntfy. Phase 8 adds first-run setup and labeled accounts. Both
are built on `main` today. The design spec lists
each phase's scope and acceptance criteria in section 8.

ACC does not scan Dave's workspace for projects. Dave decided this on
2026-12-23. Instead, Dave adds each project to ACC by pointing it at the
project's folder or at the project's git origin. ACC lists only the projects
that Dave has added.

## Running ACC

ACC runs in two ways.

1. The development instance runs from the working tree inside the dev
   container. It listens on port 4318. Vite serves the front end separately
   on port 5173 during development.
2. The daily instance runs as a Docker Compose service. It listens on port
   4317. Docker Compose manages the daily instance. It keeps running after
   Dave closes VS Code.

The dev container workflow (`npm run dev`, `npm test`, `npm run build`)
needs two things that a new clone of the repo does not set up by itself.
The daily instance needs neither one. Its `deploy/Dockerfile` copies
`.npmrc` into the image and runs `npm ci` itself on Node 22.

1. ACC needs Node 22. The dev container's default `node` command points to a
   newer version. Run this line in every shell before `node` or `npm`:

   ```sh
   export PATH=/usr/local/share/nvm/versions/node/v22.24.0/bin:$PATH
   ```

2. The repo's `.npmrc` sets `ignore-scripts=true`. As a result, `npm ci` in
   the dev container never runs an install script, including
   `better-sqlite3`'s. `better-sqlite3` ships a prebuilt binary for every
   platform ACC supports. The install therefore needs no compiler and no
   full Python.

## Documentation

1. [docs/build/DEVELOPING.md](docs/build/DEVELOPING.md) lists every
   development command, environment variable, and test flag. It also
   explains the code layout under `src/`.
2. [docs/build/DAILY.md](docs/build/DAILY.md) explains how to start, update,
   and troubleshoot the daily instance.
3. [docs/superpowers/specs/2026-12-22-agent-command-center-design.md](docs/superpowers/specs/2026-12-22-agent-command-center-design.md)
   is the design spec. It remains the source of truth for what ACC does.
4. [CLAUDE.md](CLAUDE.md) records the build's current status and the rules
   that guide work on this repo.

## Security rules

ACC enforces these rules in code, not only by convention.

1. One project's agents cannot read another project's files and cannot use
   another project's GitHub account. Each project's container mounts only
   that project's own folder and only that project's own GitHub login
   volume.
2. ACC never edits a file outside `projects/` until Dave confirms a preview
   that describes the change.
3. ACC never runs `gh pr merge`, and it never pushes to a base branch. A
   deny list and a `PreToolUse` hook enforce this for every agent.
4. The outside-session hook exits with code 0 and no output whenever it hits
   a fault or finds `ACC_MANAGED=1` set.
5. The app listens only on `127.0.0.1`. Nothing outside Dave's own machine
   can reach it.
6. ACC fetches each GitHub token per conversation. ACC never stores a token
   in its own database.
7. ACC never writes to Asana.

## Set up a dev container on a new machine

The dev container runs on a Mac with Apple silicon and on Windows. The first
open builds the image. That build took about two minutes on the Windows
desktop, which already had the base image. A new machine downloads the base
image first. Its first build therefore takes longer. Later opens take
seconds.

### Mac with Apple silicon

1. Install Docker Desktop for Mac with Apple silicon from docker.com. Start it
   once. Let it finish its setup.
2. Install VS Code.
3. Install the Dev Containers extension (`ms-vscode-remote.remote-containers`)
   in VS Code.
4. Check that git works by running `git --version` in Terminal. If macOS offers
   to install the command line developer tools, accept the offer. Those tools
   provide git.
5. Clone the repo into `~/workspace`:

   ```sh
   mkdir -p ~/workspace
   cd ~/workspace
   git clone <this repository's clone URL, from its GitHub page>
   ```

6. Copy `.env.example` to `.env` at the repo root. The dev container will not
   start without this file. Set `GIT_USER_NAME` and
   `GIT_USER_EMAIL` to your own git identity. `.devcontainer/post-create.sh`
   reads these two keys when it sets the container's global git config. It
   leaves a key unchanged when `.env` does not set it. `.env.example` also
   lists `NFTY_CHANNEL`, a different kind of key. `NFTY_CHANNEL` sets the
   ntfy topic that Claude Code agents working in this repo use to message
   the repo owner's phone directly. It does not configure the app's own
   phone alerts feature. Dave turns the app's phone alerts on from the
   Settings page's Phone push panel. ACC stores that setting in its data
   folder, not in `.env`. Leave `NFTY_CHANNEL` unset unless you want agents
   working in this repo to message your phone this way.
7. Copy `CLAUDE.md` and `style-examples.md` from `~/.claude/` on the desktop
   into `~/.claude/` on the laptop. This step is optional. Without it, the
   container mounts empty copies. Agents in the container then miss your
   global instructions and style rules.
8. Open the `~/workspace/_agent-command-center` folder in VS Code.
9. Choose **Reopen in Container** when VS Code offers it. The Command Palette
   also has **Dev Containers: Reopen in Container**.
10. Complete the sign-ins that the first open asks for. The section "What
    happens on the first open" lists them.

### Windows

1. Install Docker Desktop with the WSL 2 backend.
2. Install VS Code and the Dev Containers extension.
3. Install Git for Windows.
4. Clone the repo into `%USERPROFILE%\workspace\_agent-command-center`.
5. Copy `.env.example` to `.env` at the repo root. The dev container will not
   start without this file. Set `GIT_USER_NAME` and
   `GIT_USER_EMAIL` to your own git identity, as the Mac steps above
   describe.
6. Open the folder in VS Code.
7. Choose **Reopen in Container** when VS Code offers it.
8. Complete the sign-ins that the first open asks for.

### Where to clone

Clone the repo into `~/workspace`. The container mounts the folder that holds
the clone at `/workspace`. The app looks for your projects in `/workspace`. A
clone in another folder still opens. In that case, `/workspace` shows that
other folder instead of your projects.

### What happens on the first open

1. A short step on your machine creates `~/.claude/CLAUDE.md`,
   `~/.claude/style-examples.md`, and `~/.claude/projects` when they are
   missing. It never changes a file that already exists.
2. Docker builds the image. The Mac gets an arm64 image. Windows gets an amd64
   image.
3. Docker creates each named volume that doesn't exist yet. A new machine
   starts with five empty volumes: `gcloud-config`, `gh-config`,
   `claude-code-config`, `acc-data-dev`, and `acc-ssh`.
4. Docker starts the container with `--env-file .env`. This loads every key
   in your `.env` file into the container's own environment, including
   `ANTHROPIC_VERTEX_PROJECT_ID`. A host environment variable of that name no
   longer has this effect.
5. `post-create.sh` sets your git identity from `GIT_USER_NAME` and
   `GIT_USER_EMAIL` in your `.env` file. It also installs the devcontainer
   CLI.
6. `login.sh` signs in to its owner's two GitHub accounts and one Google
   account. The script reads those three account names from your `.env`
   file instead of hard-coding them. `.env.example` lists the three keys:
   `ACC_GH_PERSONAL_ACCOUNT`, `ACC_GH_WORK_ACCOUNT`, and
   `ACC_GOOGLE_ACCOUNT`. To reuse the setup with other accounts, set those
   keys in your `.env` file. `login.sh` asks for three sign-ins in the VS
   Code terminal:
   1. It signs in to GitHub as the personal account. A browser opens. Enter
      the code that the terminal shows.
   2. It signs in to GitHub as the work account. Sign out of GitHub in the
      browser first. Otherwise the browser approves the personal account a
      second time.
   3. It signs in to Google. This sign-in also gives Claude Code its Vertex
      AI credentials.
7. `login.sh` makes the personal account the active GitHub account. It also
   sets the gcloud project to the value of `ANTHROPIC_VERTEX_PROJECT_ID`. The
   container's own environment already holds this value from step 4.
   `login.sh` reads the value from there directly, instead of reading `.env`
   again.
8. If `login.sh` can't prompt, it prints the commands that still need you. Open
   a terminal in VS Code and run `bash .devcontainer/login.sh`.
9. The first `claude` run asks you to trust the folder. It also offers to
   install the `github-workflow` and `impeccable` plugins.

The gh and gcloud volumes are shared with your other dev containers. Step 7
therefore changes the active GitHub account and the gcloud project in those
containers too.

### Check that it works

Open a terminal in VS Code inside the container. Run these checks there:

1. `docker ps` lists your containers. This proves that the Docker socket works.
2. `ls /workspace` lists your projects.
3. `node --version` prints a version that starts with `v22`.
4. `gh auth status` shows both GitHub accounts, with the personal account
   active.
5. `gcloud auth application-default print-access-token >/dev/null && echo ok`
   prints `ok`.
6. `claude -p "Reply with the word ready"` prints `ready`.

Then run **Dev Containers: Rebuild Container** once. The rebuild should ask for
no sign-in. The logins live in the volumes, which survive a rebuild.

### If the first open fails on the Mac

The container expects your Mac home folder at `/Users/<account name>`. That
folder is the macOS default. An error that names a missing folder under
`/Users` means that your home folder lives somewhere else.

### Test without touching your logins

Set `ACC_SKIP_LOGIN=1` on the host before you build. `login.sh` then checks
each login and reports what it would do. It signs in to nothing and switches
nothing.
