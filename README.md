# Agent Command Center

Agent Command Center (ACC) is a local web app for running Claude Code agents
across all of Dave's projects. The design lives in
`docs/superpowers/specs/2026-12-22-agent-command-center-design.md`. The repo
holds Phase 1 so far. Phase 1 is the dev container that the app is built in.

## Set up on a new machine

The dev container runs on a Mac with Apple silicon and on Windows. The first
open builds the image. That build took about two minutes on the Windows
desktop, which already had the base image. A new machine downloads the base
image first. Its first build therefore takes longer. Later opens take seconds.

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
   git clone https://github.com/thedavidhanks/_agent-command-center.git
   ```

6. Copy `CLAUDE.md` and `style-examples.md` from `~/.claude/` on the desktop
   into `~/.claude/` on the laptop. This step is optional. Without it, the
   container mounts empty copies. Agents in the container then miss your
   global instructions and style rules.
7. Open the `~/workspace/_agent-command-center` folder in VS Code.
8. Choose **Reopen in Container** when VS Code offers it. The Command Palette
   also has **Dev Containers: Reopen in Container**.
9. Complete the sign-ins that the first open asks for. The section "What
   happens on the first open" lists them.

### Windows

1. Install Docker Desktop with the WSL 2 backend.
2. Install VS Code and the Dev Containers extension.
3. Install Git for Windows.
4. Clone the repo into `%USERPROFILE%\workspace\_agent-command-center`.
5. Open the folder in VS Code.
6. Choose **Reopen in Container** when VS Code offers it.
7. Complete the sign-ins that the first open asks for.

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
4. `post-create.sh` sets your git identity and installs the devcontainer CLI.
5. `login.sh` asks for three sign-ins in the VS Code terminal:
   1. It signs in to GitHub as `thedavidhanks`. A browser opens. Enter the
      code that the terminal shows.
   2. It signs in to GitHub as `rice-dh55`. Sign out of GitHub in the browser
      first. Otherwise the browser approves `thedavidhanks` a second time.
   3. It signs in to Google as `dh55@rice.edu`. This sign-in also gives Claude
      Code its Vertex AI credentials.
6. `login.sh` makes `thedavidhanks` the active GitHub account. It also sets the
   gcloud project to `rice-tti-pocs`.
7. If `login.sh` can't prompt, it prints the commands that still need you. Open
   a terminal in VS Code and run `bash .devcontainer/login.sh`.
8. The first `claude` run asks you to trust the folder. It also offers to
   install the `github-workflow` and `impeccable` plugins.

The gh and gcloud volumes are shared with your other dev containers. Step 6
therefore changes the active GitHub account and the gcloud project in those
containers too.

### Check that it works

Open a terminal in VS Code inside the container. Run these checks there:

1. `docker ps` lists your containers. This proves that the Docker socket works.
2. `ls /workspace` lists your projects.
3. `node --version` prints a version that starts with `v22`.
4. `gh auth status` shows both GitHub accounts, with `thedavidhanks` active.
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
