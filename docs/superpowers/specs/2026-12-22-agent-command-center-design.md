# Agent Command Center: Design

- **Date:** 2026-12-22
- **Status:** Draft for Dave's approval
- **Owner:** Dave Hanks
- **Phase:** 0 (this document)

## 1. Intent

Dave runs Claude Code agents across about 60 folders in `~/workspace`. Some
folders are git repos with their own dev containers. Others are topic folders
in `~/workspace/claude-convos`, where a conversation is about a subject and no
code or git repo exists. Today Dave drives all of these from VS Code, one
window at a time.

Agent Command Center is a local web app that becomes Dave's single place to
operate agents. Dave wants to stop depending on VS Code for agent work. The
app must let him do these things from a browser:

1. Find any project by searching its name, its description, or related words.
2. See agents grouped by project and then by task.
3. Chat with the lead agent of a task.
4. See and answer an agent's question or permission prompt as soon as it is
   asked.
5. Learn immediately when a session needs him to sign in.
6. Create a new project from skills, agents, MCP servers, and permissions he
   has already reviewed.
7. See which skills, agents, and MCP servers each project has installed.
8. Review the files and changes on the branch that a task is working on.

Each project's agents must stay isolated from other projects. Work projects
and personal projects must not share files, tools, or GitHub accounts.

## 2. Users and environment

1. Dave is the only user.
2. Dave uses two machines. Dave added the second one on 2026-12-22.
   1. His desktop runs Windows 11 on x64 with Docker Desktop. It has Node 22,
      git, gcloud, and Claude Code. It does not have the GitHub CLI or the
      devcontainer CLI.
   2. His laptop is a MacBook Air with an Apple M2 processor. It runs macOS,
      and its containers run Linux on arm64. Its installed tools are not
      known yet.
   3. Each machine runs its own copy of ACC, with its own database and its
      own `~/workspace` (section 6.17). This is the app's proposal.
3. The app runs locally and listens only on `127.0.0.1`.
4. Claude runs on Google Vertex AI. The project is `rice-tti-pocs`, the region
   is `global`, and the default model is `claude-opus-5-6`. The Google account
   is `dh55@rice.edu`. Dave wrote `rice-tti-poc` in one message. His gcloud
   config and his Windows environment variable both say `rice-tti-pocs`, so
   this design uses `rice-tti-pocs`.
5. Dave has two GitHub accounts. Since Phase 8 they are examples of labeled
   accounts, "Personal" and "Work", and Dave can add more ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 5).
   - The personal account is `thedavidhanks`, with commit email
     `dphanks@gmail.com`.
   - The work account is `rice-dh55`, with commit email `dh55@rice.edu`.
   - The commit name is `David Hanks` for both accounts.
6. Dave has a Synology NAS on his local network. A project can use the NAS
   as its git remote. Dave decided on 2026-12-22 that the NAS is only a
   remote for the projects that choose it. ACC makes no other backup of a
   project.

## 3. Goals, non-goals, and anti-goals

### Goals

1. Every Claude-enabled folder under `~/workspace` appears in the app as a
   project. Dave decided on 2026-12-23 that ACC does not scan `~/workspace`.
   Dave adds each project by pointing ACC at its folder or its git origin
   (section 6.2).
2. Every agent runs inside its own project's container. That container has
   the project's tools, settings, skills, logins, and files, and nothing else.
3. Dave talks to one lead agent per conversation. The lead may hand work to
   helper agents. The app shows how many helpers are working, the token
   counts, the cost, and the run time.
4. A question or permission prompt from any agent reaches the browser within a
   second or two. Dave can answer it there.
5. A failed sign-in for Vertex, GitHub, or gcloud raises a visible alert.
6. Creating a project produces a git repo with a remote, a Claude setup built
   from the reviewed catalog, and a dev container when the project needs one.
7. A logged-in session survives a container rebuild. This applies to GitHub,
   Claude, and gcloud.
8. ACC catches agents that go wrong and helps Dave make them better over
   time. Dave asked for this on 2026-12-22. He has not yet noticed agents
   going wrong, so detection must not depend on his noticing (section 6.19).
9. ACC optimizes in this order, which Dave set on 2026-12-22. A higher
   priority wins when two conflict.
   1. Dave spends less time interacting with a task before it is done.
   2. Agents pick a model that reaches the task's goal at a lower cost.
   3. A task takes as little time as possible.

### Scope of "agents"

The app fully manages the agents that it starts. Dave can chat with them,
answer them, and see their helpers and usage.

Sessions that Dave starts in VS Code or a terminal are *outside sessions*.
The app gives them less control:

1. An outside session appears in the "needs you" list while it waits on a
   question or a permission prompt. Dave can answer it in the browser
   (section 6.7, "Outside sessions").
2. An outside session appears on its project's page as conversation history.
   Dave can continue it in the app (section 6.15).
3. Dave can't send a new message to an outside session from the app. He sends
   new messages from the window where the session runs.

"Every Claude-enabled folder" means every such folder is a project in which
the app can start agents. Dave's decision of 2026-12-23 changes this goal.
A folder becomes a project when Dave adds it, not when a scan finds it.

### Non-goals for now

1. Sending new messages to an outside session, or showing its live progress.
2. Phone push alerts. Phase 7 covers them, and they start as a GitHub issue.
3. Running a local LLM. The design stores a model provider for each project so
   a local model can be added later. Vertex is the only provider built now.
4. Access from other computers or from the internet.
5. More than one user.
6. Group chats in which Dave addresses several agents at once.
7. Search by meaning with a local embedding model. Section 6.3 explains why
   keyword search comes first.
8. Desktop notifications and alert sounds. Dave decided on 2026-12-22 that
   alerts belong only in the page.

### Anti-goals

The app fails, even if it technically works, in any of these cases:

1. An agent in one project can read another project's files or use another
   project's GitHub account. Dave accepted two known exceptions on
   2026-12-22, and section 10 describes them:
   1. Every container shares the Claude volume, which holds the conversation
      records of all projects.
   2. A repo dev container that VS Code built may hold both GitHub accounts.
      ACC can only warn about it.

   Dave decided on 2026-12-23 that ACC clones a project that he adds by git
   origin into its own Docker volume, which ACC manages. The project's agent
   container mounts only that volume, so it can't see another project's
   files (section 6.2).
2. The app edits another project's files without Dave pressing a button that
   says what will change.
3. The app pushes to GitHub or merges anything that Dave did not ask for.
4. An agent waits on a question and Dave never finds out.
5. Dave has to open VS Code to answer an agent.
6. A fault in the app or in its hook stops, changes, or answers a prompt in an
   outside session without Dave's answer.

## 4. Approaches considered

### 4.1 Where agents run

| Option | Description | Decision |
|---|---|---|
| A. One shared container | The app runs every agent in its own container. Each agent works in its project folder and loads that folder's settings. | Rejected. Every agent could read all of `~/workspace`, and agents would lack project-specific tools. |
| **B. One container per project** | Each project's agents run inside that project's own dev container. A project without one gets an ACC container, whose definition ACC keeps in its own folder (section 6.4). | **Chosen by Dave.** On 2026-12-22 Dave chose to keep container definitions out of other repos and to favor a repo's own dev container when it gives agents everything they need. |

### 4.2 How the app talks to agents in other containers

| Option | Description | Decision |
|---|---|---|
| **1. Run Claude through Docker** | The app uses the Agent SDK. The SDK's `spawnClaudeCodeProcess` option replaces the local process with `docker exec -i` into the project's container. The SDK talks to that process over stdin and stdout. | **Chosen.** Projects need no edits. The cost is that restarting the app interrupts any reply in progress. The conversation can be resumed afterward. |
| 2. A service in every container | Each project's container runs a small service, and the app connects to it over the network. | Rejected. Every project's dev container would need an edit, and Dave wants other repos left alone. |

The SDK documents `spawnClaudeCodeProcess` for this purpose: "Use this to run
Claude Code in VMs, containers, or remote environments." The option was
confirmed in `@anthropic-ai/claude-agent-sdk` 0.3.356.

### 4.3 How search finds a project from related words

| Option | Description | Decision |
|---|---|---|
| **S1. Keywords written by Claude** | When the app first indexes a project, Claude writes a one-paragraph description and about 20 related words. Search matches against the name, the description, and those words with SQLite full-text search. | **Chosen.** Search is instant, and indexing costs one small Claude call per project. |
| S2. Search by meaning | A local embedding model compares the query's meaning with each description. | Deferred. Add it only if S1 misses projects. |
| S3. Ask Claude on every search | Claude picks matching projects from the full list at query time. | Rejected. Every search would take seconds and cost money. |

Example: the query "booking assistant" must find the
`claude-convos/travel-assistant` project. S1 succeeds when Claude's keywords
for that project include words such as "booking," "trip," and "itinerary."

### 4.4 How the app answers prompts in outside sessions

| Option | Description | Decision |
|---|---|---|
| **H1. A permission hook** | A `PermissionRequest` hook in Claude's user settings sends each waiting prompt to the app and waits for Dave's answer. The hook returns the answer to Claude Code. | **Chosen.** The control center in `~/workspace/rice-session-tools` uses this pattern every day. Andrew gave 74 answers through it in one week. |
| H2. No live control | Outside sessions appear only as history. | Rejected. Dave would still need VS Code to answer those sessions during the move to the app. |
| H3. Drive the VS Code window | The app types into VS Code or its terminal. | Rejected. That approach is fragile and could type into the wrong window. |

## 5. Concepts

1. **Project.** A folder that agents work in. A project has a name, a
   description, keywords, a kind, a runtime, a model provider, and an
   optional git remote. There are three kinds.
   - A *repo project* is a discovered folder with a `.claude/` folder or a
     `CLAUDE.md` file.
   - A *topic project* is a discovered folder with no Claude files but with
     Claude conversations recorded for its path. Most `claude-convos`
     subfolders are topic projects.
   - Dave decided on 2026-12-23 that ACC does not discover projects. Dave adds
     a repo project or a topic project by pointing ACC at its folder or its
     git origin (section 6.2).
   - A *created project* is a project that the app created inside its own
     `projects/` folder.
2. **Runtime.** The container that a project's agents run in. A runtime is
   either the project's own dev container or an ACC container built from a
   definition in ACC's `containers/` folder.
3. **Task.** A goal inside a project. A task holds one or more conversations.
   In a git project, a task has its own branch and its own worktree
   (section 6.13). A task can link to a GitHub issue. It has a status of
   active, waiting on Dave, or done.
4. **Conversation.** One Claude Code session with one lead agent. The app
   stores the SDK session ID, the runtime, and the conversation's state. The
   states are running, waiting for an answer, idle, needs sign-in, error,
   interrupted (section 6.6), and in VS Code (section 6.15).
5. **Helper agent.** A subagent that the lead starts. Dave does not talk to
   helpers. The app shows their count, their names, and their token use.
6. **Prompt.** A pending question or permission request from an agent. A
   prompt stays open until Dave answers it.
7. **Catalog item.** A plugin, skill, agent, or MCP server that the app found.
   Each item has a review state of unreviewed, approved, or rejected.
8. **Permission bundle.** A named set of Claude Code allow and deny rules,
   such as "read-only" or "can push to GitHub."
9. **Provider.** The model backend for a project. The default provider is
   Vertex with the settings in section 2. A later provider can point Claude
   Code at an Anthropic-compatible server through `ANTHROPIC_BASE_URL`.
10. **Alert.** A notice that needs Dave. These are the alert types:
    1. An agent prompt, from an ACC session or an outside session. An
       outside prompt whose hook timed out shows "answer in VS Code."
    2. A needed sign-in or a sign-in reminder.
    3. A failed runtime or a conversation stopped by an error.
    4. A container choice, when a repo gains its own dev container.
    5. A finished reply, which is ready to review. It needs no action, so it
       stays out of the "needs you" list (section 6.9, item 7a).

    Section 6.9 sets their order.
11. **Outside session.** A Claude Code session that Dave started in VS Code or
    a terminal. The app sees it only while it waits on a prompt, and through
    its conversation records.
12. **Postponed alert.** An alert that Dave set aside with the **Later**
    button. Section 6.9 describes how it behaves.

## 6. Architecture

### 6.1 Parts

```
 Browser (React)
     |  HTTP + WebSocket on 127.0.0.1
     v
 App server (Node, TypeScript)  ---- SQLite (named volume acc-data)
     |-- Project indexer   reads /workspace and host conversation records
     |-- Search            SQLite FTS5 over name, description, keywords
     |-- Runtime manager   Docker socket: find, start, and stop containers
     |-- Session manager   Agent SDK query() per conversation
     |-- Prompt broker     canUseTool or outside hook -> browser -> answer
     |-- Auth monitor      SDK errors + periodic login checks per runtime
     |-- Git service       branches, diffs, file contents
     |-- Project creator   folder, git, remote, Claude setup, dev container
     |-- Catalog           plugins, skills, agents, MCP servers, bundles
     v
 Docker Desktop
     |-- project dev containers (built earlier by VS Code or by the app)
     |-- acc-<slug> containers (built from ACC's own definitions, one per
         project without a dev container)
```

Dave decided on 2026-12-23 that the project indexer does not walk
`/workspace` to find projects. It indexes only the projects that Dave adds
(section 6.2).

### 6.2 Project discovery

Dave decided on 2026-12-23 that this section no longer applies as written.
He gave these three points.

1. ACC does not need to scan `~/workspace` for projects.
2. Dave adds a project by pointing ACC at its folder or at its git origin.
3. A new project creates its own git repo, and Dave picks Bitbucket, the NAS,
   or GitHub as its origin (section 6.11).

This decision replaces the scan in the items below with adding projects by
folder or by git origin. Milestone M19 built this change. The items below
describe the scan that ACC ran before M19. ACC no longer runs that scan. It
now only indexes the projects that Dave adds, by folder or by git origin.

Dave made two more decisions on 2026-12-23 about projects that he adds by git
origin.

1. Dave decided on 2026-12-23 that ACC clones such a project and works on it
   inside ACC's containers. ACC therefore needs no access to `~/workspace`.
   Dave noted that `~/workspace` may not exist on his other computers.
2. Dave decided on 2026-12-23 that each cloned project lives in its own
   Docker volume, which ACC manages. The project's agent container mounts
   only that volume. As a result, no project can see another project's
   files.

Dave decided on 2026-12-27 how he picks a repo to clone and how ACC reaches a
private one. The [Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md)
records these decisions in section 2, items 16 to 18.

Dave reviewed the Add project page's UI on 2026-12-23 at 22:45 UTC. He was
asked whether to keep the long preview text showing by default (option A) or
to lead with a short summary of two to three sentences and put the full
preview behind a "Show details" toggle (option B). He chose option B. The
summary states the folder or the repo, the container, and whether any file
outside `projects/` changes. A problem or a warning in the preview always
stays visible outside the "Show details" disclosure. A blocking problem
never hides. Milestone M32 built this change.

Dave decided on 2026-12-24 at 03:19 UTC to drop one sentence from the folder
summary. "It only adds a record to its own database." no longer appears. The
folder summary now keeps three sentences: which folder becomes which project,
that ACC writes nothing in the folder, and which container runs the project's
agents. Milestone M35 built this change.

Dave's 2026-12-24 request for a model provider choice (section 6.14, item 5)
added a fourth sentence to the folder summary. It added the same fourth
sentence to the git origin summary. This fourth sentence states the provider
choice. Milestone M36b built this addition. It is new work from Dave's
request. It is not a reversal of the three-sentence decision above.

1. The app container mounts the host's `~/workspace` at `/workspace`.
2. The indexer walks `/workspace` to a depth of three folders. It skips
   `node_modules`, `.git`, `.venv`, and folders whose names start with
   `_DEL_`.
3. A folder becomes a repo project when it contains `.claude/` or
   `CLAUDE.md`. A nested folder that qualifies becomes its own project. For
   example, `claude-convos/meal-planner` is a separate project from
   `claude-convos`.
4. A folder becomes a topic project when the host's
   `~/.claude/projects` holds conversation records for its path. Claude names
   those record folders by turning every character of the path that is not a
   letter or a digit into a dash. Path separators, the Windows drive colon,
   and underscores all become dashes.
   1. On the Windows desktop,
      `c--Users-dave--workspace-claude-convos-travel-assistant` belongs to
      `claude-convos/travel-assistant`. The drive letter's case varies, so
      matching must ignore case.
   2. On the MacBook, the same project's records would sit in
      `-Users-<name>-workspace-claude-convos-travel-assistant`.
   3. Different paths can produce the same folder name, because several
      characters map to a dash. The indexer therefore confirms a match
      against the `cwd` recorded inside the conversation records.
5. A folder has its own dev container when it contains
   `.devcontainer/devcontainer.json`. The indexer records that fact.
6. The indexer runs at startup, on demand from the UI, and every 10 minutes.

### 6.3 Search indexing

1. For each new or changed project, the indexer collects the folder name,
   `CLAUDE.md`, the README, the package manifest, and the first prompts of
   the most recent conversations. It truncates the collected text to about
   20,000 characters.
2. The indexer sends that text to Claude Haiku through
   `@anthropic-ai/vertex-sdk` (section 6.20).
   Claude returns a description of one paragraph and a list of about 20
   related words as structured output.
3. The indexer stores both in SQLite with an FTS5 index over the name, the
   description, and the keywords.
4. A project is changed when the modified time of any collected file is newer
   than the last index time.
5. Dave can edit a project's description and keywords in the UI. An edit
   locks those fields against automatic reindexing.

### 6.4 Runtimes

**A project with its own dev container.**

1. The runtime manager looks for an existing container with the Docker label
   `devcontainer.local_folder` equal to the project's host path. VS Code
   adds that label to every dev container it builds.
2. If the container exists and is stopped, the manager runs `docker start`.
3. If no container exists, the manager builds one with the devcontainer CLI.
   Section 6.5 describes the path problem this creates.
4. The manager reads the container's `devcontainer.metadata` label to learn
   the remote user and the workspace folder inside the container.
5. If the remote user can't run `git` in the workspace folder because of
   ownership, the manager adds a `safe.directory` entry for that folder.
6. Before the first conversation, the manager runs the capability check
   described under "A project with both kinds of container." The check
   applies to every repo dev container, not only to one that replaces an ACC
   container.
7. When a repo dev container fails the check, the project page names each
   failed item. ACC then offers an ACC container for the project. ACC never
   edits the repo to fix the failure.
8. The check also compares the container's global `CLAUDE.md` with the
   host's copy. When they differ, the project page shows a warning, because
   a change Dave makes to the host file would not reach agents in that
   container.

**A project without a dev container: an ACC container.**

Dave decided on 2026-12-22 that a project without a dev container gets a
container definition that ACC keeps in its own folder. The project's repo
stays unchanged. Some projects need tools and logins that exist only on the
Windows host today. For example, `claude-convos/travel-assistant` uses the
Playwright MCP server, which needs a browser.

Dave decided on 2026-12-23 that a project that he adds by git origin is
cloned and worked on inside ACC's containers. ACC then needs no access to
`~/workspace`, which may not exist on his other computers. Dave also decided
on 2026-12-23 that each cloned project lives in its own Docker volume, which
ACC manages. The project's ACC container mounts only that volume as its
project folder. Milestone M19 built this change (section 6.2).

1. ACC stores each definition in `_agent-command-center/containers/<slug>/`.
   A definition is a Dockerfile and a list of mounts and environment
   variables.
2. ACC builds the image with `docker build` and starts the container with
   `docker run`. ACC does not use the devcontainer CLI for its own
   definitions. ACC writes every mount with a host path itself, so section
   6.5's path risk does not apply to these containers.
3. Every definition starts from one base image, `acc-runner`. The image is
   built on `mcr.microsoft.com/devcontainers/base:bookworm`, which ships git
   2.56. Plain Debian 12 ships git 2.39, which is too old for the worktrees in
   section 6.13. The image adds Node 22, the GitHub CLI, and the gcloud CLI.
   Its user is `vscode` with UID 1000.
4. Dave can pick a template and add-ons on the project page. The templates
   are Node, Python, and Salesforce. The add-ons are a browser for Playwright
   and extra login volumes. A project with no template uses the base image
   unchanged.
5. The Salesforce template installs the `sf` CLI and mounts a shared
   `sf-config` volume at `/home/vscode/.sf`. A Salesforce login therefore
   survives a rebuild, as the gcloud and GitHub logins do. Any project
   can use the Salesforce template. Dave decided this on 2026-12-25
   ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 2, item 12). A Bitbucket login comes only from the
   project's own Bitbucket account.
6. Each such project gets a container named `acc-<slug>` from the daily
   instance, or `acc-dev-<slug>` from the development instance. The
   container mounts only that project's folder at `/workspaces/<slug>`.
6a. The container also bind-mounts the host's `CLAUDE.md` and
   `style-examples.md` read-only, as ACC's own container does (section 7.3).
   Every ACC container therefore reads the same global instructions as the
   host.
7. The container mounts the shared volumes `gcloud-config` and
   `claude-code-config` at the same paths as Dave's other dev containers. It
   mounts only the GitHub login volume for its project's account, at
   `/home/vscode/.config/gh` (section 6.10). Its environment carries the
   Vertex settings from section 2.
8. The definitions live in ACC's own repo, so writing them changes no other
   project's files.

**A project with both kinds of container.**

A project can gain its own dev container after ACC has made one for it. For
example, a branch and pull request already add a dev container to
`employee-portal`.

1. When the indexer finds a new `.devcontainer/devcontainer.json` in a project
   that has an ACC container, the project page asks Dave which container to
   use.
2. ACC recommends the repo's dev container when it passes the capability
   check below. Dave decided on 2026-12-22 that the repo's container should
   win when it gives agents everything they need.
3. The capability check has these items. They are the app's proposal:
   1. The container runs Linux on x64 or arm64, so a matching Claude binary
      exists for it (section 6.6).
   2. The container mounts `claude-code-config` at the remote user's
      `~/.claude`. The agent then has Dave's plugins, skills, agents, and
      Claude settings. The remote user's home must be `/home/vscode`, because
      the shared volume stores plugin paths under that folder.
   3. The container mounts `gcloud-config`, so Vertex sign-in works.
   4. The container has the GitHub CLI and a GitHub login volume that holds
      the project's account, when the project uses one. Section 6.10 needs
      both to fetch the account's token. When the volume also holds Dave's
      other account, the item passes with a warning. ACC can't change the
      container, so the project page says that the container holds both
      GitHub accounts.
   5. The container has every tool and login volume that the ACC container
      had, such as the `sf` CLI and `sf-config`.
4. When the repo's container fails an item, the page names each failed item.
   ACC then recommends keeping the ACC container until the repo's container
   is fixed.
5. Dave's choice is stored on the project. The project settings page can
   change it later.

**Nested projects.** A project folder can contain other projects. For
example, `claude-convos` contains `claude-convos/meal-planner`. When the app
starts an ACC container for the outer project, it mounts an empty volume
over each nested project folder. The outer project's agents therefore can't
read the inner projects. The app can't change a container that VS Code built.
When such a container exposes a nested project, the project page shows a
warning that names the exposed folders.

**Idle containers.** The manager stops a container 30 minutes after its last
conversation goes idle. It never stops a container that VS Code is attached
to. A running container that the app did not start counts as attached.

### 6.5 Path translation and Docker access

1. The app container reaches Docker through the
   `docker-outside-of-docker` dev container feature, which shares the host's
   Docker socket. Access to that socket is equal to full control of the host.
   The app listens only on `127.0.0.1` for this reason.
2. Docker Desktop resolves bind-mount sources on the host, not inside the
   app container. Every path the app gives to Docker must therefore be a
   host path. The app translates paths with the environment variable
   `HOST_WORKSPACE_DIR`, which holds the host path of `~/workspace`. On the
   desktop, that is a Windows path such as `C:\Users\dave_\workspace`. On the
   MacBook, it is a path under `/Users`. In ACC's dev container the value
   ends in `/..`, so the app normalizes it first (section 7.4).
3. Building a missing dev container with the devcontainer CLI from inside the
   app container is the riskiest part of this design. The CLI resolves
   `${localWorkspaceFolder}` and `${localEnv:USERPROFILE}` from its own
   environment, and those values would be container paths. The builder must
   start Phase 2 with a spike that tries these fixes in order:
   1. Pass `--override-config` with a `workspaceMount` that uses the host path.
      Set the CLI's `HOME`, `USERPROFILE`, and `APPDATA` to the host's
      values, as they apply on Windows or macOS.
   2. If the first fix fails, run a small helper on the host that runs
      `devcontainer up` on request.
   3. If both fail, the app tells Dave to open the project once in VS Code,
      which builds the container, and the app uses it from then on.

   This risk applies only to a repo's own dev container that VS Code has not
   built yet. Most of Dave's repos with a dev container already have one
   built by VS Code, and those repos only need `docker start`. ACC containers
   (section 6.4) avoid the devcontainer CLI entirely.

### 6.6 Conversations

1. Each conversation is one Agent SDK `query()` call in streaming-input mode.
   The prompt is an async queue, so Dave can send more messages while the
   session runs.
2. `spawnClaudeCodeProcess` runs the Claude binary inside the project's
   container with `docker exec -i -u <remoteUser> -w <folder>`. The function
   keeps the SDK's arguments and passes each provider environment variable
   with `-e`.
3. The SDK ships native Claude binaries in platform packages, such as
   `@anthropic-ai/claude-agent-sdk-linux-x64`. The app copies the binary that
   matches the container's architecture into the container at
   `/tmp/acc/claude-<version>` with `docker cp`. This guarantees that the
   binary matches the SDK version. Projects therefore don't need Claude Code
   installed.
   1. Containers on the Windows desktop run x64. Containers on the MacBook
      run arm64.
   2. The app uses the `musl` build when the container runs Alpine.
   3. npm installs only the package for the app's own platform. The app's
      image must therefore also include the Linux binaries for any other
      architecture it serves.
4. The options are `settingSources: ["user", "project", "local"]`, so the
   session loads the project's own settings, skills, agents, and MCP servers.
5. The model is the project's provider model. The default is
   `claude-opus-5-6`. Dave decided this on 2026-12-31. The default was
   `claude-opus-5-5` before.
6. A resumed conversation passes `resume: <sessionId>`.
7. The app stores every SDK message in SQLite, so the browser can replay a
   conversation without reading the container.
8. Helper agents appear in the message stream as subagent tool calls and as
   messages with a parent tool use ID. The app counts active helpers from
   these messages. It reads token use, cost, turns, and duration from each
   result message.
9. If the app restarts during a reply, the conversation's state becomes
   "interrupted." Dave can resume it with one click.
10. Slash commands work in the message box as they do in Claude Code. Dave
    decided this on 2026-12-29.
    1. Typing `/` lists the commands that the project's sessions offer,
       including the project's own skills. The list hides a command that
       works only in a terminal.
    2. ACC handles `/model` itself. With a model's name it changes the
       conversation's model (section 6.20, item 11a). Without a name it opens
       the model menu.
    3. ACC handles `/clear` itself. It starts a new conversation in the same
       task and keeps the old one.
    4. Every other command goes to the agent as Dave typed it.

### 6.7 Prompts

1. The SDK calls `canUseTool` whenever an agent needs permission or asks a
   question through the `AskUserQuestion` tool.
2. The prompt broker stores the prompt, marks the conversation as waiting,
   raises an alert, and pushes the prompt to the browser.
3. For a permission prompt, Dave can allow once, allow always, or deny with a
   reason. "Allow always" stores the rule as an ACC project permission rule
   (section 6.19). The rule applies at once to the current session through
   `updatedPermissions`. It also applies to every later ACC session in the
   project, in every worktree. It does not write any of the project's files.
4. For an `AskUserQuestion` prompt, the browser shows the questions and
   options. The broker returns `allow` with an `updatedInput` that carries
   Dave's answers. The control center returns the tool's original input with
   an added `answers` field (`rice-session-tools/adapters/claude_code/hook.py`).
   The builder must confirm that format against the SDK's user-input guide.
5. A prompt never times out.

#### Outside sessions

6. The app provides a small hook program for the `PermissionRequest` event.
   Claude Code runs the hook when an outside session opens a question dialog
   or a permission prompt. The dialog stays open in VS Code while the hook
   runs.
7. The hook sends the app the session ID, the folder, the transcript path,
   and the tool call. It then waits for Dave's answer.
8. The app maps the folder to a project. A folder inside a dev container maps
   through that container's `devcontainer.local_folder` label. A folder on
   the host maps through `HOST_WORKSPACE_DIR`.
9. The prompt appears in the "needs you" list. The list labels it "started in
   VS Code" and shows the whole question.
10. When Dave answers in the browser, the hook returns the answer to Claude
    Code, and Claude Code closes the dialog.
11. The hook ends without an answer in these cases, and the dialog then stays
    open in VS Code:
    1. The app is not running or doesn't respond.
    2. Dave answered or closed the dialog in VS Code. The hook detects this
       from the transcript, as the control center's hook does.
    3. The hook reaches its time limit. The app then marks the alert "answer
       in VS Code."
12. A fault in the hook always ends it with exit code 0 and no output. A fault
    never stops or changes a dialog.
13. The app sets `ACC_MANAGED=1` in every session that it starts. The hook
    exits at once when it sees that variable, because `canUseTool` already
    handles those sessions.
14. The hook needs two installs. Each install is a change to a file that the
    app did not create, so the settings page shows a preview and waits for
    Dave to confirm:
    1. The first install covers dev containers. It writes the hook and its
       settings entry into the shared `claude-code-config` volume, so every
       container that mounts the volume gets the hook.
    2. The second install covers sessions on the host. It writes into the
       host's `~/.claude/settings.json`. On the desktop, that file is
       `C:\Users\dave_\.claude\settings.json`. The app can't write that file
       from its container, so the page shows Dave the exact change to make
       and then checks that it worked.
15. A hook inside a dev container reaches the app at
    `host.docker.internal:4317`. A hook on the host reaches it at
    `127.0.0.1:4317`. Every request from the hook carries a shared secret.
    The app generates the secret and stores it next to the hook.

#### Default permission mode

16. Each conversation has its own permission mode. Dave decided this on
    2026-12-26. It replaces his decision of 2026-12-22 that every session
    runs in `acceptEdits`.
    1. The modes are Claude Code's own:
       - **Accept edits** (`acceptEdits`) lets file edits inside the
         container go ahead without a prompt. Commands still prompt unless a
         rule allows them.
       - **Plan** (`plan`) lets the agent read and plan only.
       - **Manual** (`default`) also prompts before each file edit.
       - **Auto** (`auto`) lets Claude Code's own safety check decide instead
         of Dave. A new conversation in any project starts in this mode. Dave
         decided this on 2026-12-31. The default was Accept edits before. A
         conversation whose model has no auto mode starts in Accept edits.
         Conversations from before the change keep their mode.
    2. ACC does not offer `bypassPermissions` or `dontAsk`.
    3. Dave picks the mode before the first message and can change it at any
       time, also while the agent works. Shift+Tab goes to the next mode
       while the message box or the message list has focus. ACC sends only
       the mode where Dave stops.
    4. ACC stores the mode, so a resumed conversation keeps it.
    5. Claude 4.5 and older models have no auto mode. ACC does not show Auto
       for them, and Shift+Tab skips it. Dave decided this on 2026-12-26.
       If Claude Code still refuses auto mode, ACC uses Accept edits, tells
       Dave, and stops showing Auto for that model until ACC restarts.
    6. Once Dave approves a plan, the mode from before the plan returns. A
       conversation that started in Plan goes to the default mode. A plan has
       no "allow always".
    7. The baseline of items 17 and 18 applies in every mode.
17. Every ACC session also gets a baseline deny list. The list blocks these
    actions even when a broader allow rule exists:
    1. A push to the task's base branch or to the repo's default branch.
    2. `gh pr merge`.
    3. A deploy to a production target, such as a Salesforce deploy to the
       org that the project's settings name as production.
18. Permission rules match command prefixes, so they can miss variants. One
    example is a plain `git push` whose target branch comes from the
    upstream setting. ACC therefore also enforces the baseline in an SDK
    `PreToolUse` hook callback, which sees the full command and can check
    the repo's state.
19. The project settings page holds the project's production targets, such
    as Salesforce org aliases.
20. Trials use the stricter "trial-safe" bundle instead (section 6.20).

#### Explaining a permission prompt

Dave decided on 2026-12-26 that every permission prompt says what the tool
call does and why the agent asks for it. He chose both the agent's own
description and an explanation from ACC's own Claude. He chose to see the
agent's last words and the task's title as the reason. Phase 9 builds this
(section 8).

21. These items cover permission prompts from ACC sessions and from outside
    sessions. They don't cover `AskUserQuestion` prompts.
22. The prompt first shows the agent's own description of the call. For
    `Bash`, that is the tool's `description` field. The prompt labels it
    "The agent says." It appears as soon as the prompt appears. A call with
    no description leaves this line out.
23. ACC also asks its own Claude to explain the call. The call goes through
    `@anthropic-ai/vertex-sdk`, as the classifier's does (section 6.20).
    ACC sends the tool's name, its full input, the agent's description, and
    the folder that the agent works in. Claude returns four things:
    1. What the call does, in plain words. For a command, this covers each
       part of a pipeline or chain and each flag that matters.
    2. What the call changes. Examples are files, git state, or another
       machine over the network. A call that only reads says so.
    3. Any risk. Examples are deleting files, reaching outside the project's
       folder, and sending data to another service.
    4. Anything the call does that the agent's description leaves out or
       contradicts. When the description matches, this part is empty.
24. ACC's explanation appears when it arrives. Dave can answer before then,
    and the prompt never waits for it. When the call fails, the prompt says
    that ACC could not explain the call and gives the reason. The prompt
    still works.
25. ACC stores the explanation with the prompt. A reload or a second browser
    tab shows the stored explanation and doesn't repeat the call.
26. The prompt also shows why the agent asks:
    1. It shows the task's title. A conversation with no task shows the
       conversation's title. An outside session has no title, so the prompt
       shows its folder, as it already does.
    2. It shows the agent's last words. These are the text that the agent
       wrote after Dave's last message and before the tool call. ACC keeps
       the last 1,500 characters or so. For a helper agent, the last words
       come from that helper's own messages.
    3. For an ACC session, the last words come from the stored messages
       (section 6.6, item 7). For an outside session, they come from the
       transcript that the hook names (item 7). When ACC can't read that
       transcript, the prompt says so.
    4. When the agent wrote nothing before the call, the prompt says that
       the agent gave no reason.
27. ACC shows the last words exactly as the agent wrote them, labeled as
    the agent's. It doesn't summarize or rewrite them.
28. Phone alerts (Phase 7) don't change. A push carries no explanation and
    no last words.

### 6.8 Sign-in alerts

1. An assistant message whose `error` is `authentication_failed`,
   `cloud_credential_error`, or `oauth_org_not_allowed` marks the
   conversation as "needs sign-in" and raises an alert.
2. Every 15 minutes, and before the first conversation in a runtime, the auth
   monitor runs these checks inside each running runtime:
   - `gcloud auth application-default print-access-token`
   - `gh auth status`
   - `sf org display` for each Salesforce org that the project's
     `.sf/config.json` names. This check runs only in runtimes that have the
     `sf` CLI.
3. An alert names the runtime and the command that fixes it, such as
   `gcloud auth login --update-adc`. A button opens a terminal session for
   that runtime in the browser, so Dave can complete the browser sign-in.
4. Runtimes that share the `gcloud-config` volume share one alert, because
   one sign-in fixes all of them.

#### Scheduled sign-in reminders

The control center's logs show why the app needs reminders as well as failure
alerts. In one week, 82 of 86 killed turns named an expired Google sign-in as
the cause. On one night, a single missed sign-in left ten sessions dead for
8.4 hours. The control center's code records that Google ends a Rice sign-in
16 hours after the password is entered.

5. The app records the time of the last successful Google sign-in. It takes
   that time from the browser terminal when a sign-in completes. It also
   takes it from the moment an auth check changes from failing to passing.
6. The settings page stores three values. The defaults are the app's
   proposal:
   1. The sign-in lifetime is 16 hours.
   2. The evening hour is 17:00.
   3. The morning hour is 08:00.
7. At the evening hour, the app checks whether the current sign-in ends
   before the next morning hour. If it does, the app raises a "sign in for the
   night" reminder.
8. At the morning hour, the app checks whether the current sign-in ends
   before the evening hour. If it does, the app raises a "sign in for the day"
   reminder.
9. A reminder has the same button as a sign-in alert, which opens the browser
   terminal.
10. If Dave doesn't sign in, the app raises the reminder again every hour
    until he does. Each repeat moves the reminder back to the top of the
    "needs you" list. The control center added this repeat after a single
    evening window went unanswered.

#### The browser terminal

11. Dave opens the terminal from a sign-in alert, a sign-in reminder, or the
    Google sign-in section on the settings page. The terminal runs the fixing
    command over a real TTY inside the right container. Dave approved
    `xterm.js` for this terminal on 2026-12-23, together with the dependency.
    Dave also approved the terminal's screens on 2026-12-23, through his own
    UI review of early screenshots of the panel.
12. The terminal starts a closing countdown only after its command exits with
    code 0. The coordinator of the build proposed a 5-second countdown. The
    first build used that proposal. Dave decided at 20:10 UTC on 2026-12-23
    to raise it to 20 seconds. The longer time meets WCAG 2.2.1
    (Timing Adjustable) better. It gives Dave more time to find and use a
    "Keep it open" button from the keyboard before the panel closes. A "Keep
    it open" button cancels the countdown. The panel then stays open. A
    non-zero exit, an error, or a disconnect never starts the countdown. A
    failed sign-in therefore stays on screen. Dave can then read it.

### 6.9 Alerts in the browser

1. The page header shows a count of items that need Dave.
2. The browser tab title shows the same count.
3. The app shows alerts only inside its own page and in the tab title. It
   sends no desktop notification and plays no sound. Dave decided this on
   2026-12-22.
4. Phase 7 adds phone push through ntfy. Phase 7 started as a GitHub issue.
   Phase 7 is now built (section 8).

#### Order of the "needs you" list

5. The list sorts alerts by kind in this order. The order is the app's
   proposal:
   1. A needed sign-in or a sign-in reminder comes first, because one sign-in
      can unblock every conversation.
   2. A question from `AskUserQuestion` comes next. The agent has stopped
      until Dave answers. A reply that ends with a question to Dave counts as
      a question too, with or without a task. Dave answers it with a message.
   3. A permission prompt comes next when its conversation has no helper
      still working. The whole conversation is blocked.
   4. Any other permission prompt follows. Its helpers are still working.
   5. A failed runtime or a conversation stopped by an error follows.
   6. A container choice follows.
6. Within one kind, the alert that has waited longest comes first.
7. After Dave answers a prompt, its conversation stays open, so Dave sees what
   the agent does with the answer. A **Next** button names how many more items
   need Dave, and it opens the first one. The `g` key does the same. Dave
   decided this on 2026-12-29. Before that date, the app opened the next alert
   after every answer. **Later** and **Done** still open the next item, because
   they leave nothing to watch.

7a. A finished reply is not in the "needs you" list. Dave decided on
    2026-12-29 that the list holds only items that need an action from him,
    and that "Finished" did not say what to do.
    1. Home lists a finished reply in a "Ready to review" group. No count
       includes it, and the app never opens it by itself.
    2. "Mark reviewed" clears it. A new message to the agent and closing the
       task clear it too.
    3. A closing question clears when Dave replies, when he takes the
       conversation to VS Code, when he closes the task, or when he presses
       "No reply needed".

#### Later

8. Every alert in the "needs you" list has a **Later** button.
9. A postponed alert moves to a "Later" group at the bottom of the list. The
   app does not open it automatically.
10. The header count and the tab title leave out postponed alerts. The header
    shows their number separately, for example "3 need you, 2 later."
11. A postponed alert stays postponed until Dave opens it. A new prompt from
    the same conversation is a new alert, and it is not postponed.
12. Postponing a scheduled sign-in reminder stops its hourly repeat until the
    next morning or evening hour.

#### Phone push

Dave chose ntfy as the push service on 2026-12-23 at 18:31 UTC. He already
reads ntfy on his phone through its Android app. The default server is the
hosted `https://ntfy.sh`. The settings page lets Dave point it at a
self-hosted server instead.

13. ACC pushes a notification to Dave's phone only for a "needs you" alert
    or a finished reply (section 12, item 150) that is still open once a delay has passed. The push does not happen at
    the moment the alert is raised. The delay defaults to 2 minutes. The
    settings page's "Push after" field lets Dave change it, including to 0
    for an immediate push.
14. A push for a project's alert needs both the global phone-alerts switch on
    the settings page and that project's own phone-alerts switch to be on.
    Dave made this decision at 18:47 UTC on 2026-12-23. An alert with no
    project, such as a Google sign-in reminder, follows only the global
    switch. ACC checks the global switch twice: once when the alert is
    raised, and again when the delay ends. ACC checks a project's switch only
    once, when the delay ends. Turning a project's switch off during the
    delay therefore still stops that push.
15. Every project's phone-alerts switch starts off. This includes a project
    that existed before this feature. Dave made this decision at 19:43 UTC on
    2026-12-23. Dave turns the switch on, project by project, before that
    project's alerts reach his phone.
16. A push message always names the alert's kind. It also names the
    project's display name by default. Dave can turn on "Never name the
    project in a push" on the settings page to drop the project's name from
    every push. That setting is off by default. A push message never carries
    a URL, a path, a token, file contents, code, a prompt, or tool input.
17. ACC keeps the ntfy server URL, the topic, and the access token in a file
    outside SQLite, the same way it keeps the Asana tokens and the Bitbucket
    settings. A route can report only whether a topic and a token are
    configured. A route may also report the topic's last 3 characters. No
    route ever returns the full topic or the full token.
18. ACC batches several alerts that become push-worthy within a short window
    into one message. ACC also waits at least a minute between two pushes. A
    burst of alerts therefore does not become a burst of pushes.

### 6.10 GitHub accounts

Phase 8 replaced items 1, 1a, 2, 5, and 8 of this section with section 5 of
the [Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md). In the items that remain, "account" means an entry in ACC's
accounts table.

1. Replaced. Dave can add any number of GitHub, Bitbucket, NAS, and Asana
   accounts, each with an optional label. Each GitHub or Bitbucket account has
   its own login volume, and an ACC container mounts only its own project's
   volume ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), sections 5.1 and 5.2).
1a. Replaced. ACC still fills a GitHub account's volume from the shared
   `gh-config` volume after Dave confirms, or Dave signs in through the
   browser terminal ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 5.3).
1b. Repo dev containers that VS Code built usually mount the shared
   `gh-config` volume. ACC can't change those containers, so the capability
   check in section 6.4 warns about them.
2. Replaced. Each project names one version-control account or none, and one
   Asana account or none ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 5.4).
3. When a conversation starts, the app runs `gh auth token --user <account>`
   in the runtime and passes the token as `GH_TOKEN`. The app also sets
   `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and
   `GIT_COMMITTER_EMAIL` for that account.
4. A project with the account "none" gets no token.
5. Replaced. A Bitbucket repo uses its own account's commit name and email
   ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 5.4, item 5).
6. A repo dev container keeps whatever Bitbucket credentials it already has.
   An ACC container gets Bitbucket access through a "Bitbucket login"
   add-on. The add-on mounts a shared `bitbucket-config` volume. That volume
   holds a git credential store with a Bitbucket API token for Dave's work
   account. Dave enters the token once on the settings page. The auth
   monitor runs `git ls-remote origin` in every Bitbucket project's runtime
   and raises a sign-in alert when it fails.
7. ACC offers no Bitbucket issue picker, because Dave tracks that work in
   Asana.

#### Asana

8. Replaced. ACC reads Asana through its REST API with a personal access
   token. Each Asana account holds one token and one workspace, and a project
   names the Asana account it uses ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), sections 5.3 and 5.4).
9. ACC stores the tokens in a file in the `acc-data` volume, not in SQLite.
10. ACC only reads Asana. It never creates, changes, or comments on an Asana
    task.

### 6.11 Project creation

1. Dave fills in a form with these fields: name, description, kind (code or
   topic), version-control account, Asana account, dev container template
   (none, Node, Python, or Salesforce), dev container add-ons, catalog
   items, and permission bundles. Dave decided on 2026-12-26 that the form
   has no remote field. The version-control account's kind decides the
   remote: GitHub, Bitbucket, or the NAS
   ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 2, item 15).
2. The app creates `projects/<slug>/` inside this repo. The app's own
   `.gitignore` excludes `projects/`.
3. The app writes these files:
   - `CLAUDE.md` with the description and any instructions Dave typed.
   - `.claude/settings.json` with `enabledPlugins`, `extraKnownMarketplaces`,
     the merged permission bundles, and the provider environment.
   - `.mcp.json` when Dave picked MCP servers.
   - No `.devcontainer/` folder. A created project runs in an ACC container
     whose definition lives in `containers/<slug>/` (section 6.4). This
     avoids the devcontainer CLI path in section 6.5. Dave reaches the
     container from VS Code with "Attach to Running Container."
4. The app runs `git init`, sets the local `user.name` and `user.email` for
   the account, and commits the files.
5. The app adds the remote. Dave decided on 2026-12-23 that Bitbucket joins
   the NAS and GitHub as an origin choice. Each new project still creates its
   own git repo. Milestone M19 added Bitbucket to the creation form and the
   code.
   - For the NAS, the app creates a bare repository over SSH and adds it as
     `origin`. Dave enters the NAS host, SSH user, and base path on the
     settings page. The page offers placeholder defaults instead of Dave's
     real values: host `your-nas-host`, user `your-nas-user`, port 22, and
     base path `/volume1/git-workspace`. A private defaults file outside the
     repo, or a value Dave already saved on the settings page, supplies
     Dave's real values instead (section 10, item 7). The app's SSH key lives
     in the `acc-ssh` volume, so it survives a rebuild. The settings page can
     generate the key, show the public key for Dave to add to the NAS, and
     test the connection. If the
     test fails, the page shows the steps to enable SSH and the Git Server
     package on the Synology.
   - ACC never accepts a NAS host key on its own. Dave decided on 2026-12-23
     that he checks the NAS's current host key once on the settings page. He
     trusts it there. After that, every SSH command ACC makes to the NAS
     refuses to run unless the NAS still offers that exact key. This rule
     covers five commands:
     1. The connection test needs the trusted key.
     2. The bare-repository create above needs the trusted key.
     3. The first push needs the trusted key.
     4. A volume clone (section 6.2) needs the trusted key.
     5. Every command of items 9 and 10 below needs the trusted key.

     A changed key needs a fresh check and a fresh trust from Dave before ACC
     will use the NAS again.
   - For GitHub, the app creates a private repository with
     `gh repo create` under the chosen account and adds it as `origin`. The
     app shows what it will create and waits for Dave to confirm.
   - For Bitbucket, the app creates a private repository under the workspace
     that Dave set on the Bitbucket settings page, and adds it as `origin`.
     The form offers it when Dave picks a Bitbucket account.
     Dave types the exact `workspace/repo` to confirm it before ACC creates
     the repository.
6. The app pushes the first commit to the remote and indexes the project.
7. ACC makes no automatic backup push. A NAS remote works like any other
   remote. A push to it happens only when Dave runs one or allows an agent to
   run one. ACC never pushes to any remote on a schedule.
8. Dave asked on 2027-01-01 that ACC can put an existing project on the NAS
   and push its later commits there. The project page has a NAS panel for
   both. The NAS key stays in ACC, so an agent still can't push to the NAS.
   Each action shows a preview, and ACC acts only after Dave confirms it. A
   project in an ACC volume can't use either action yet.
9. **Putting a project on the NAS.** The panel offers this for a project in
   the workspace that has no `origin`. ACC then does these things:
   1. It makes the NAS account the project's version-control account.
   2. In a folder without a git repo, it creates the repo and makes the
      first commit. It changes none of the project's files. ACC refuses a
      repo that has no commit yet, and it says how to go on.
   3. The preview lists the exact files of that commit, and ACC commits
      only those. ACC applies the folder's own `.gitignore` files. It leaves
      out dependency folders, `.claude/settings.local.json`, and other git
      repos inside the folder.
   4. ACC also leaves out files whose names suggest a secret, such as `.env`
      and private keys. The preview names them, and Dave can include them. ACC
      writes what it leaves out to `.git/info/exclude`.
   5. It creates the bare repo in the account's base path, adds it as
      `origin`, and pushes the checked-out branch. It stops when the NAS
      already has a folder with that name.
10. **Pushing later commits.** The panel offers this for a project whose
    `origin` is on the NAS. These rules apply:
    1. Dave picks a branch. The preview lists the commits that the NAS lacks.
    2. When the repo is missing on the NAS, ACC creates its folder first, and
       the preview says so. Dave asked for this on 2027-01-01.
    3. ACC never forces a push. When the NAS branch has commits that the
       project lacks, ACC refuses and says why.
    4. ACC uses only the NAS account of the project, and only a path inside
       that account's base path.
    5. An agent can write anything in the project's `.git` folder. ACC
       therefore pushes from a temporary repo that ignores the project's git
       settings. It follows no link when it writes in `.git`, and it refuses
       a repo that borrows parts from another repo.
    6. The NAS itself refuses an overwrite or a deleted branch during an ACC
       push. This holds even when a forged repo misleads ACC's own git.
    7. The preview warns when another project uses the same NAS repo, and
       when the project keeps files in Git LFS. The NAS gets only pointers
       for those files.

### 6.12 Catalog and project settings

1. The catalog lists every plugin from the known marketplaces in the
   `claude-code-config` volume. It also lists the skills and agents inside
   each plugin and the MCP servers in Claude's config. Dave's current
   marketplaces are these:
   - `claude-plugins-official` from GitHub `anthropics/claude-plugins-official`
   - `rice-tss` from `https://bitbucket.org/ricews/rice-tss-aica-configs.git`
   - `impeccable` from GitHub `pbakaus/impeccable`
   - `github-workflows` from GitHub `thedavidhanks/github-workflows`
2. Dave marks each item as approved or rejected. Only approved items appear
   in the project creation form. The first approved items are the
   `github-workflow` plugin and the `impeccable` plugin.
3. Dave creates permission bundles on the catalog page. A bundle is a name and
   a list of allow and deny rules.
4. Each project has a settings page. It shows the installed plugins, skills,
   agents, MCP servers, permissions, provider, GitHub account, and remote. It
   also lists ACC's project rules, project permission rules, and project
   agents (section 6.19), and the project's production targets (section
   6.7).
   The page reads the project's files. It also reads the runtime's effective
   setup when the runtime is running.
5. The settings page can change a project's setup. Before saving, it shows a
   preview of each file change and waits for Dave to confirm.

### 6.13 Files and branches

#### Task worktrees

Dave chose on 2026-12-22 that ACC creates a branch and a worktree for each
task. His agents already work this way on their own. For example,
`rice-link-shortener` has worktrees named `issue-37` and `go-live` under
`.claude/worktrees/`. ACC takes over that step so the task page always knows
its branch.

1. Requests reach Dave through Zoom, Slack, Asana, Jira, email, RT, and
   other channels. Dave tracks most work in Asana. He sometimes creates a
   GitHub issue for a GitHub project and rarely creates a Jira ticket. ACC
   therefore offers these ways to start a task:
   1. Dave types a name and an optional description. This is the main way.
   2. Dave picks one of his open Asana tasks. ACC copies the task's title
      and description into the first message and stores a link to it.
   3. Dave picks an open GitHub issue in a GitHub project. The issue list
      comes from `gh issue list` in the runtime, under the project's GitHub
      account.
2. ACC proposes a branch name. A task from a GitHub issue gets
   `issue-<number>-<short-title>`. Any other task gets a short form of its
   name. Dave can edit the name.
3. ACC proposes the repo's default branch as the base. Dave can pick another
   branch.
4. The start button names the branch and the folder that it will create.
   Pressing it is Dave's approval under anti-goal 2.
5. ACC creates the worktree at `.claude/worktrees/<branch>` inside the
   project. This is the location that Claude Code and Dave's agents already
   use.
6. If git does not already ignore `.claude/worktrees/`, ACC adds that folder
   to `.git/info/exclude`. That file stays local and is never committed.
7. Every conversation in the task starts with the worktree as its working
   folder. Conversations in the same task share the worktree.
8. ACC creates the worktree with relative paths
   (`git worktree add --relative-paths`, git 2.48 or later). Git otherwise
   stores absolute paths, and those paths differ between the host,
   ACC's container, and the project's container. The existing
   `rice-link-shortener` worktrees show the problem. They were created
   inside a container, so git on the host marks all four of them
   "prunable."
8a. Relative paths change the repo's `.git/config`. Git sets
   `core.repositoryformatversion=1` and `extensions.relativeworktrees=true`.
   Git older than 2.48 then refuses to work in that repo at all. The host has
   git 2.50, and `devcontainers/base:bookworm` has git 2.56.
8b. ACC therefore uses relative paths only when the project's runtime has
   git 2.48 or later. The start button then says that the repo's git config
   will change.
8c. When the runtime's git is older, ACC uses absolute paths instead. Before
   each git operation on the worktree, ACC runs `git worktree repair` in the
   environment that runs the operation.
9. A topic project without git has no worktree. Its tasks work in the
   project folder.
9a. Dave decided on 2026-12-23 that a volume (cloned) project's tasks get a
   branch and a worktree too, the same as a workspace project's. ACC's own
   container can't mount a project's volume. Every git and file operation for
   such a task's worktree therefore runs through the project's own running
   container instead of through ACC's container. A task refuses to start
   when that container can't be reached or started. ACC can't promise a
   branch and a worktree that it never confirmed it can create.
10. Dave can choose "work in the main checkout" for a quick task that needs
    no branch.
11. When Dave marks a task done, ACC offers to remove the worktree. ACC
    warns Dave first if the branch has commits that no remote holds. ACC
    never pushes the branch. ACC never deletes the branch either, except an
    empty one under items 13 to 18.
12. Worktrees that helper agents create on their own are not ACC tasks. The
    task page lists them so Dave can see them.

#### Removing empty worktrees

Dave decided on 2026-12-30 that a conversation works in its own worktree from
its first message, and that ACC removes the worktree and its branch later if
the agent changed nothing. The alternative was to start in the main checkout
and create the worktree at the first edit. Dave rejected it for two reasons.
ACC can't reliably detect a shell command that edits a file, and moving a
running agent to another folder can lose its context.

13. ACC removes a task's worktree and its branch without asking when Dave
    marks the task done, or when the task has had no activity for 7 days. It
    does so only when every check in item 14 passes.
14. ACC makes these checks:
    1. ACC created the branch itself for this task. ACC records this when
       the task starts, together with the commit that the branch started
       from. A task from before this rule has no such record, so ACC never
       removes its branch.
    2. The branch still points at the commit that it started from.
    3. The worktree still has that branch checked out, and git reports no
       changed, staged, or untracked file in it.
    4. No conversation of the task is running, is waiting for Dave, or is
       in VS Code.

    A worktree that someone created inside this one also protects it. Git
    ignores that folder, but it can hold work of its own.

    Ignored files, such as `node_modules` or `.env`, do not protect a
    worktree. Dave decided on 2026-12-30 that ACC deletes them together with
    a worktree that is not in use.
15. If a check fails, or if ACC can't complete a check, ACC keeps both the
    worktree and the branch. Marking the task done then offers the removal in
    item 11, as before.
16. ACC deletes the branch only if it still points at the recorded commit at
    that moment. Git makes that comparison and the deletion in one step. ACC
    never deletes a branch on a remote.
17. The 7-day rule does not change the task's status. The task and its
    conversations stay in their lists. The task page says that ACC removed
    the empty worktree, and when.
18. When Dave sends a message in such a task, ACC first creates the worktree
    again. It uses the same folder and the same branch name, so Claude Code
    finds the same session. The branch starts from the base branch's current
    commit, and ACC records that commit as the new start. A note in the
    conversation says that the files may be newer than the ones the agent
    read. If the folder exists by then, or if a branch with that name holds
    another commit, ACC sends nothing and says why.
18a. ACC records the removal before it deletes anything. If ACC stops halfway,
    the next message finishes the work. The agent never falls back to the main
    checkout because of a cleanup.

#### Changed files

1. The task page shows its branch's changed files compared with the base
   branch, as a file list and a diff.
2. Dave can browse the project's file tree at that branch and open any text
   file read-only.
3. The git service runs `git` against the mounted folder in `/workspace`. It
   never changes the checked-out branch.

#### Viewing, converting, and printing files

Dave rated these features very low priority on 2026-12-22, and he may never
use them. They belong to no phase. A builder builds them only after Dave asks
for them. They would apply to every project, whether or not it uses git.

4. Dave can browse the working folder of any project.
5. The viewer renders Markdown, HTML, and PDF files. It shows other text
   files as plain text.
6. Dave can convert any Markdown file to PDF. The app saves the PDF next to
   the source file, using the same name with a `.pdf` extension. The app
   asks before it overwrites an existing file.
7. Dave can print any rendered file from the viewer.
8. Today's example is the itinerary in
   `claude-convos/travel-assistant/2026-12-23_Chicago`. Dave wanted to
   print it before a trip.

### 6.14 Model providers

Dave asked on 2026-12-24 at 03:49 UTC for a default model provider that a
project can override. He also asked that an existing project keep using
whatever its own dev container or its own Claude settings already name, and
that the Settings page let him change the default provider later.

1. A project's provider is one of three choices. The first choice is the
   project's own setup. Under this choice, the project's own dev container
   or its own Claude settings files name a provider, and ACC leaves that
   provider alone. The second choice is ACC's default provider, forced even
   over the project's own files. The third choice is a specific Vertex
   project and region, forced over the project's own files and merged over
   the default provider's environment variables for any field the project
   leaves out. A project with no provider recorded in ACC's database uses
   the first choice, its own setup. This is a change from Phase 2: a project
   with no provider recorded used to mean the default provider.
2. ACC's default provider is Vertex. It sets `CLAUDE_CODE_USE_VERTEX=1`, a
   Vertex project ID, a region, and the model `claude-opus-5-6`. The project
   ID and the region each come from the first of these sources that supplies
   one. The first source is a value Dave saved on the Settings page. The
   second source is the private defaults file, which `ACC_PRIVATE_DEFAULTS`
   names. The third source is ACC's own environment, through the
   `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION` variables the app
   itself was started with. The fourth source is a placeholder, either
   `your-gcp-project` for the project ID or `global` for the region.
3. When a project's provider is its own setup, ACC detects what that setup
   names instead of guessing. For a project running in its own dev
   container, ACC reads the container's own resolved environment and the
   `remoteEnv` entries from its devcontainer metadata. For any project, ACC
   also reads its `.claude/settings.json` and `.claude/settings.local.json`
   files. When more than one of these sources names the same variable, the
   local settings file wins over the project settings file, which wins over
   the container's `remoteEnv`, which wins over the container's own
   environment. A project whose own setup names no provider at all falls
   back to ACC's default provider. As a result, a repo dev container or a
   set of Claude settings that never names a provider still gets one. When
   ACC forces the default provider or a specific Vertex project, ACC sends
   that choice both as plain environment variables and as the Claude Code
   CLI's flag-tier settings. Claude Code resolves the flag-tier settings
   after the project's own settings files. As a result, the project's own
   files cannot override a provider ACC forces this way.
3a. ACC always passes its model-rule variables from section 6.20, even to a
   repo dev container. Those variables are `CLAUDE_CODE_SUBAGENT_MODEL` and
   the three `ANTHROPIC_DEFAULT_*_MODEL` variables.
4. The data model supports a later provider kind, such as an
   Anthropic-compatible server with `ANTHROPIC_BASE_URL`,
   `ANTHROPIC_AUTH_TOKEN`, and a model name. Dave chose Vertex only for now,
   on 2026-12-24 at 03:51 UTC. ACC builds only the Vertex provider.
5. Add project offers Dave this same three-way choice, in both its Folder tab
   and its Git origin tab (section 6.2). ACC detects a folder's own setup
   before Dave adds it, the same way it detects an added project's own setup
   under item 3. ACC cannot detect a git origin's own setup before it clones
   the repo. The Folder tab therefore starts at the project's own setup only
   when detection already found a provider there. It otherwise starts at the
   default provider. The Git origin tab always starts at the project's own
   setup. Nothing is known about the repo yet in that tab. Dave can change
   either tab's starting choice before he confirms the add. ACC stores the
   confirmed choice on the new project's row in the same step that adds the
   row. A re-add that would replace an earlier stored choice says so in its
   preview.

### 6.15 Importing host conversations

1. Topic projects have conversation records only on the host, in
   `~/.claude/projects`. The app mounts that folder read-only.
2. The project page lists those conversations by date and first prompt.
3. Continuing one copies its record into the runtime's Claude storage under
   the runtime's path name and then resumes it. The host copy stays
   unchanged. From then on, the conversation lives in the runtime.
3a. Conversations from VS Code sessions inside a dev container already live
   in the `claude-code-config` volume, under the container's own path. The
   project page lists them too. Continuing one resumes it directly in that
   container, with no copy.
3b. Some repo dev containers keep their Claude storage in a volume of their
   own instead of the `claude-code-config` volume. An example is a volume
   named `claude-code-config-${devcontainerId}`. ACC finds such a volume
   through the dev container's `devcontainer.local_folder` label and its
   mounts. ACC copies the volume's `projects` folder into a cache in its own
   data volume, because its own container can't mount the volume after it
   starts. ACC only reads the volume. The project page then lists those
   conversations too, and continuing one works as in item 3a. Dave asked for
   this on 2026-12-30, after the bcc-rentals-admin conversations from VS
   Code did not show in ACC. Later that day, Dave asked that Home list
   outside conversations too (section 6.16, item 1.7).
4. Before continuing a conversation, the app checks whether it is still live
   as an outside session. A conversation is live when its hook is waiting or
   its record changed in the last 10 minutes. If it is live, the app warns
   Dave that continuing it would split the conversation into two copies.

#### Handing a conversation to VS Code and back

Dave sometimes needs a VS Code feature to finish a task. An example is a
Salesforce extension. He must be able to move a conversation that ACC started
into VS Code and later bring it back.

5. Every conversation in ACC has a **Continue in VS Code** button.
6. Pressing it does these things in order:
   1. ACC waits for the current reply to finish, or Dave chooses to stop it.
   2. ACC ends its own Claude process for the conversation. The
      conversation's state becomes "in VS Code."
   3. ACC opens VS Code on the task's worktree inside the same container
      through a `vscode://` link. A repo dev container opens as a dev
      container. An ACC container opens through "Attach to Running
      Container."
   4. ACC shows the command `claude --resume <sessionId>` with a copy
      button. Dave can use that command or the Claude extension's list of
      past conversations.
7. VS Code finds the conversation because both programs share the
   `claude-code-config` volume and see the same folder path inside the
   container.
8. While the conversation is in VS Code, it counts as an outside session.
   Its questions and permission prompts still reach the "needs you" list
   through the hook (section 6.7).
9. The conversation shows a **Bring back to ACC** button. Pressing it does
   these things:
   1. ACC checks that the conversation is not live in VS Code, using the
      rule in item 4. If it is live, ACC asks Dave to close it in VS Code
      first.
   2. ACC reads the new part of the conversation record and stores those
      messages in SQLite, so the chat shows the work done in VS Code.
   3. ACC resumes the same session ID.
10. VS Code on the host, outside the container, can't resume the
    conversation. The host keeps its conversation records in a different
    folder. The handoff therefore always opens VS Code inside the container.

### 6.16 Pages

Dave asked that the pages be designed with the `impeccable` skill. The
builder runs that skill when building the front end.

1. **Home.** Lists the conversations on the left and shows the selected one in
   full on the right. Dave asked for this layout on 2026-12-29 and approved its
   brief the same day.
   1. The left panel lists its groups in this order. Dave decided the order of
      the first four groups on 2026-12-29:
      1. "Needs you" holds what needs Dave, in the order of section 6.9.
      2. "Ready to review" holds the finished replies (section 6.9, item 7a).
      3. "Active" holds every conversation whose agent works now, in any
         project. Dave can open one, watch its messages arrive, and send an
         instruction while the agent works.
      4. "Later" holds the postponed items.
      5. "Idle and finished" holds the other open conversations, in one
         folded group per project (item 1.10).

      A conversation shows only once.
   2. A row's header shows the topic and the project, as `{topic} -
      {project}`. The topic is the task's name, or the conversation's title
      when it has no task. Below the header, the row shows a state word and up
      to three lines of the waiting prompt or the latest message. Dave decided
      that these are the exact words, cut to length, without a Claude call.
      When the agent's reply has ended with a question, the row shows that
      question in full below the cut text. This rule comes from a bug report
      of 2026-12-29, in which Dave never saw the question that a long
      conversation ended on.
   3. A sign-in problem, a failed container, and a container choice have rows
      of their own. The right panel then shows the fix.
   4. Conversations of finished tasks stay folded behind a "Show finished"
      button in their project's group. The button shows after Dave unfolds
      the group (item 1.10).
   5. The right panel loads every stored message, however long the
      conversation is, and opens at the newest one. Before 2026-12-29 it
      loaded only the oldest 500, which hid the final reply of a longer
      conversation. The panel shows the whole conversation, with the open prompts just
      above the message box. It shows the mode and the model, and Dave can
      change both there. It also holds a folded "Helpers and usage" row and a
      link to the task's page.
      The mode and the model are buttons that show only the current choice.
      Each button opens a menu that flies out from it, as in Claude Code's VS
      Code panel. Dave decided this on 2026-12-29. The menus replace two
      dropdown lists with labels, which took more space.
   6. **New conversation** starts work from Home in one step. Dave asked for
      this on 2026-12-30 and approved the design the same day.
      1. The panel shows a project list, a prompt box, and a **Start**
         button. Dave types only the prompt.
      2. **Start** creates a task with its own branch and worktree (section
         6.13), sends the prompt as the first message, and opens the
         conversation in the same panel. ACC makes the task's name from the
         prompt's first sentence, without a Claude call. The branch name
         comes from the task's name.
      3. A line above the button names the branch and the folder that Start
         will create. It also says when Start changes the repo's git config.
         Pressing Start is Dave's approval under anti-goal 2.
      4. A visible **Work in the main checkout** option starts a
         conversation without a task, a branch, or a worktree. It suits a
         question about uncommitted work or ignored files, which a new
         worktree does not have. The panel names the branch that is checked
         out there and says that the agent can still edit those files.
      5. In a project without git, the agent works in the project folder, so
         the panel hides that option and says so.
      6. A folded **More options** row holds the other ways to start. Dave
         can continue in an open task there, or open the full form from
         section 6.13 to set a branch, a base, done criteria, an Asana task,
         or a GitHub issue. The prompt text carries over into the form's
         description.
      7. If Start fails, the prompt stays in the box and the panel says what
         failed. If the task was created before the failure, the panel says
         so, and pressing Start again uses that task instead of creating a
         second one.
   7. Home also lists outside conversations, which come from VS Code or the
      terminal (section 6.15). Dave asked for this on 2026-12-30, after he
      could not find his bcc-rentals-admin conversations on Home. He decided
      these rules the same day:
      1. Home lists each outside conversation whose record changed in the
         last 7 days. Older ones stay on the project page.
      2. Outside conversations follow the same group order as ACC's own. An
         open outside prompt puts its conversation under "Needs you", or
         under "Later" when Dave postponed the prompt. A live conversation
         (section 6.15, item 4) goes under "Active". The rest sit in their
         project's group, sorted by time together with ACC's conversations.
      3. The row's state word says where the conversation runs, such as "In
         VS Code" or "Live in the terminal". Its text is the newest typed
         prompt or agent text in the record.
      4. The right panel shows the whole conversation, read-only, with its
         open prompts. Dave can't send a message there. A **Continue in ACC**
         button brings the conversation into ACC as in section 6.15, items 3
         and 3a, and the panel then opens it as an ACC conversation.
      5. A conversation that Dave already continued in ACC is left out,
         because its ACC conversation shows instead.

      Before 2026-12-30, the right panel showed only the prompt and its
      reason for a prompt from an outside session.
   8. A narrow window shows either the list or the conversation, with a "Back
      to the list" link.
   9. An agent's Markdown shows as formatted text. Dave asked for this on
      2026-12-30. These rules apply:
      1. The formatting applies to every conversation view, which includes
         the project page, the task page, and outside conversations. It also
         applies to a plan that waits for Dave's approval.
      2. Home's rows and closing questions drop the Markdown marks and keep
         the words. A phone push for a closing question does the same.
      3. Dave's own messages show as he typed them. The last words in a
         permission prompt stay unformatted (section 6.7, item 27).
      4. An image shows as a link, so opening a conversation loads nothing
         from another server. Raw HTML shows as plain text. A link to a file
         path also shows as plain text, because ACC has no page for it.
   10. The project groups sit under a heading, and each group folds. Dave
       asked for this on 2026-12-31, because the many idle conversations made
       the list long. He approved these rules the same day:
       1. The heading "Idle and finished" stands above the project groups.
       2. Each project's name is a button that folds or unfolds its group.
          The button shows how many open conversations the group holds. When
          the group holds only finished ones, it shows how many are finished.
       3. Every group starts folded. A group stays unfolded until Dave leaves
          Home, and Home starts folded again when he comes back.
       4. A "Project page" link beside the button opens the project's page.
       5. When Dave opens a conversation whose group is folded, that group
          unfolds once, so the open row shows. Dave can fold it again.
       6. The keys that move between rows skip the rows of a folded group.
   11. The open prompts above the message box fold away. Dave asked for this
       on 2026-12-31, because a long question left little room for the
       conversation. He approved these rules the same day:
       1. A bar above the prompts says how many items need Dave. Its button
          folds or unfolds them.
       2. Folded, the prompts keep only the bar, and the conversation takes
          the room.
       3. Folding only hides the prompts. An answer that Dave started stays.
       4. A folded prompt takes no key, as in a narrow window (item 1.8).
       5. The prompts unfold when a new one arrives. They also unfold when
          Dave opens another conversation.

   **Projects.** Shows every project with its description, its tags, and its
   open tasks. It holds the search results, the filter for open tasks, and the
   "Add project" button. Dave decided on 2026-12-29 to move
   the project list from Home to this page. The search bar on every page opens
   its results here.
2. **Project.** Shows the tasks, the conversations without a task, and the
   imported host conversations. It links to the settings page. Its NAS panel
   puts the project on the NAS or pushes to it (section 6.11, items 8 to 10).
3. **Task.** Shows the lead agent chat, the pending prompts, the helper agent
   and usage panel, and the branch's files and diff.
4. **Project settings.** Described in section 6.12.
5. **Add project.** Dave decided on 2026-12-29 that this page is the only way
   to a new project, and that the header has no "New project" link. The page
   has three tabs, and each tab says in one sentence when to pick it:
   1. **Local** adds a folder that Dave already has in his workspace.
   2. **Repo** clones a git origin into the project's own volume.
   3. **New** creates a project with the form described in section 6.11.
6. **Catalog.** Described in section 6.12.
7. **Settings.** Its **Accounts** section groups the accounts by kind and
   shows each one's display name, identifier, check status, and number of
   projects ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 6). The page also holds the login status of each
   runtime, the sign-in reminder hours, the daily limit on judge runs, and a
   "Run setup again" link. Its **Model provider** section holds the default
   provider's Vertex project ID and region (section 6.14, item 2). A
   project's own provider choice lives on that project's settings page
   instead (section 6.12, item 4), not here. Dave asked on 2026-12-27 for an
   **About** section on this page. It shows how many projects Dave has added,
   how many of their containers run now, the app version, and the commit ID
   and commit date of the running build. The daily image records its commit
   when it is built, so the section shows the code that runs, not the repo's
   newest commit.
8. **Review.** Shows warning signs, findings, and proposed changes. Section
   6.19 describes it.
9. **Setup.** Takes over every page on a new instance until a project can be
   added ([Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md), section 4). After setup, a check that fails shows a "Setup
   needs attention" banner on every page instead.
10. **The header.** Dave decided on 2027-01-01 that the header shows neither
    the "ACC" mark nor the name "Agent Command Center", because both led to
    the same page as the Home tab. The Home tab comes first. The browser
    tab's title still carries the name. The setup screen has no tabs, so its
    header shows the name as plain text.

### 6.17 Running the app every day

1. Dave develops the app in its dev container. Dave runs the app every day as
   a separate Docker Compose service, so VS Code is not needed.
2. The compose service uses the same image as the dev container. It has the
   restart policy `unless-stopped`, so it starts whenever Docker Desktop
   starts.
3. The daily instance uses port 4317 and the `acc-data` volume. The
   development instance uses port 4318 and the `acc-data-dev` volume.
4. Each instance labels the ACC containers it creates with its own name.
   An instance never stops or removes containers that carry the other
   instance's label. The two instances also use different container names
   (section 6.4).
4a. Each instance has its own hook secret. The installed hook sends
   outside-session prompts to the daily instance on port 4317. The
   development instance receives them only when Dave points the hook at port
   4318 from its settings page.
5. Rebuilding the dev container does not interrupt conversations in the daily
   instance.
6. Each of Dave's machines runs its own daily and development instances.
   The copies on the desktop and on the MacBook share no database and don't
   sync. Each copy discovers the projects in its own machine's
   `~/workspace`. Dave decided on 2026-12-23 that ACC does not scan for
   projects. Each copy holds only the projects that Dave adds to it
   (section 6.2).

### 6.18 Data storage

1. SQLite lives in the named volume `acc-data`, mounted at
   `/home/vscode/.local/share/agent-command-center`. A bind mount from the
   host is avoided, because SQLite locking is unreliable on it on both
   Windows and macOS.
2. The tables are projects, project index, tasks, conversations, messages,
   prompts, alerts, catalog items, permission bundles, settings, warning
   signs, findings, applied changes, project rules, usage records, agent
   suggestions, and trials.

### 6.19 Catching problems and improving agents

Dave chose this approach on 2026-12-22. ACC counts warning signs in every
conversation, and Dave can flag problems himself. A Claude judge reviews only
the conversations that one of those two methods flagged. Findings become
proposed changes, and ACC measures whether each applied change helped.

The control center in `rice-session-tools` follows the same idea. Its
principle is to measure sessions with a script instead of from impression.
ACC has one advantage over it. ACC already stores every message in SQLite
(section 6.6), so measuring needs no transcript parsing.

#### Which conversations ACC measures

1. ACC measures every conversation that it ran.
2. A conversation handed to VS Code and brought back (section 6.15) is
   measured in full, including the VS Code part.
3. ACC does not measure outside sessions that it never ran.

#### Warning signs

4. A script checks each conversation when it goes idle. The script flags
   these signs:
   1. **Interrupted.** Dave stopped a reply in the middle.
   2. **Corrected.** Dave's next message corrects the agent. One call to a
      small model, such as Haiku, classifies each of Dave's messages as a
      correction or not.
   3. **Denied.** Dave denied a permission prompt.
   4. **Needless question.** Dave picked the option that the agent marked as
      recommended. The agent could probably have decided on its own.
   5. **Repeated failure.** The same tool failed three times in a row.
   6. **Outlier.** The conversation's cost or run time is more than three
      times the median of the project's last 20 finished conversations. This
      sign needs at least 5 earlier conversations.
   7. **Restarted.** Dave started a new conversation in the same task less
      than 30 minutes after the previous one went idle.
   8. **Compacted mid-task.** Claude Code compacted the context on its own
      while the task was active.
5. Each sign stores the conversation, the kind of sign, and the ID of the
   message that shows it.

#### The Went wrong button

6. Every message in an ACC chat has a **Went wrong** button.
7. Pressing it asks for a short reason and creates a finding whose source is
   Dave.

#### The judge

8. The judge runs on a conversation that has at least one warning sign or a
   **Went wrong** flag. It runs once, 30 minutes after the conversation goes
   idle. A new flag later in the conversation runs it again.
9. The judge receives these inputs:
   1. The conversation's messages.
   2. The global `CLAUDE.md` and `style-examples.md` that the conversation's
      container actually read.
   3. The project's `CLAUDE.md`, its Claude settings, and ACC's project
      rules.
   4. The task's name, description, and linked Asana task or GitHub issue.
   5. The warning signs and Dave's flags, with their message IDs.
10. The judge returns structured findings. Each finding has these fields:
    1. What went wrong, in one or two sentences.
    2. The IDs of the messages that show it.
    3. The likely cause. The causes are a missing instruction, a wrong
       instruction, a missing tool or permission, an agent that ignored a
       rule, and an unclear request from Dave.
    4. A proposed change, or "no change" when the cause was a one-time
       mistake.
11. The judge calls Claude Opus through `@anthropic-ai/vertex-sdk`
    (section 6.20).
12. The settings page holds a daily limit on judge runs. The default is 20.
    The Review page shows the judge's cost for the day.

#### Proposed changes

13. A proposed change targets one of these:
    1. An ACC project rule. A project rule is an instruction that ACC adds
       to the system prompt of every ACC session in the project.
    2. An ACC project permission rule. ACC passes it as an allow or deny rule
       to every ACC session in the project.
    3. An ACC project agent or skill. ACC passes it to every ACC session in
       the project.
    4. A permission bundle in ACC's catalog.
    5. Dave's global `CLAUDE.md` or `style-examples.md`.
    6. A skill or agent inside a plugin.
14. Pressing **Apply** shows a preview of the rule or file change and waits
    for Dave to confirm, as anti-goal 2 requires.
15. ACC keeps project rules, project permission rules, and project agents in
    its own database. The project's repo stays unchanged. Dave decided this
    on 2026-12-22 for these reasons:
    1. A task's worktree checks out a commit, so an uncommitted edit to the
       repo's `CLAUDE.md` would never reach it.
    2. ACC adds its project rules to every ACC session, so a rule reaches
       every worktree at once.
15a. Sessions that Dave starts in VS Code don't see ACC's project rules.
    Conversations handed to VS Code (section 6.15) don't see them either.
    The project settings page lists every rule, and Dave can copy any rule
    into the repo's `CLAUDE.md` himself.
16. ACC can't write Dave's global files, because its container mounts them
    read-only. For those files, the page shows the exact change for Dave to
    make by hand. It then checks that he made it.
17. ACC can't write a plugin's skills, because plugins are installed copies.
    When the plugin's source repo is a project in `~/workspace`, such as
    `github-workflows`, ACC offers to start a task in that repo with the
    finding as its description.
18. Dave can dismiss a finding with an optional reason. The judge receives
    dismissed findings for the same project as context, so it repeats fewer
    of them.

#### Did the change help?

19. ACC records the date of every applied change and the warning sign that
    its finding was about.
20. For each applied change, the Review page compares that sign's rate in
    the project before and after the change. The rate is signs per
    conversation. Each side uses up to 20 conversations.
21. When either side has fewer than 10 conversations, the page says "too few
    conversations to tell" instead of showing a comparison.

#### The Review page

22. The page lists open findings, newest first, grouped by project. Each
    finding shows its evidence, links to the exact messages, and its proposed
    change.
23. Each finding has three buttons: **Apply**, **Dismiss**, and **Later**.
24. The page also lists the before and after results of applied changes.
25. Findings never enter the "needs you" list or its count. They wait until
    Dave chooses to review. The page header shows the number of open findings
    as a small, separate count.

### 6.20 Optimization, model choice, and agent trials

Goal 9 ranks Dave's priorities. His time comes first, cost second, and
speed third.

#### Less of Dave's time per task

1. ACC counts Dave's interactions on every task. An interaction is a message
   Dave sends or a prompt he answers. The Review page shows "interactions per
   finished task" as its main number, for each project and over time.
2. The task start form has a field named "What does done look like?" ACC
   passes the answer to the lead agent. ACC tells the agent to check its work
   against that answer before it reports that the task is done.
3. When Dave approves the same kind of permission five times in one project,
   ACC proposes an "always allow" rule on the Review page. Applying it adds
   an ACC project permission rule (section 6.19). Agents run in isolated
   containers, so a broader allow rule carries less risk there than on the
   host. The baseline deny list in section 6.7 still applies.

#### Less time per task

4. ACC starts a task's container when Dave creates the task, so the
   container is warm when the first message arrives.
5. The sign-in reminders in section 6.8 target the largest source of dead
   time that the control center measured.

#### Model rules

Dave chose these fixed rules on 2026-12-22 as the starting framework.

6. The lead agent uses the project's provider model. The default is Opus.
7. Helpers default to Sonnet. ACC sets `CLAUDE_CODE_SUBAGENT_MODEL` in every
   session it starts. An agent definition with its own `model` field
   overrides this default.
8. ACC appends model guidance to the lead's system prompt. The guidance
   tells the lead to use Haiku helpers for searching and reading, Sonnet
   helpers for routine edits and tests, and Opus helpers for planning and
   hard debugging.
9. ACC's own calls follow the same rules. The indexer and the correction
   classifier use Haiku. The judge uses Opus, because its judgments steer
   changes to Dave's rules and it runs only on flagged conversations.
10. The settings page stores the Vertex model IDs for Opus, Sonnet, and
    Haiku. ACC passes them as `ANTHROPIC_DEFAULT_OPUS_MODEL`,
    `ANTHROPIC_DEFAULT_SONNET_MODEL`, and `ANTHROPIC_DEFAULT_HAIKU_MODEL`.
11. Dave can pin a model on any task or project. A pin overrides the rules.
    Dave decided on 2026-12-23 how the two pins relate. A task's own pin
    always wins over its project's pin. A project's pin applies to every task
    in that project which has no pin of its own.

    The order in which a session picks its lead model, including where a
    project's pin falls against the provider's model, is the builder's call
    rather than a decision Dave made (section 12, item 136). A session picks
    its lead model in this order:
    1. ACC uses a model chosen for that one conversation, when there is one.
    2. Otherwise ACC uses the task's pin, when there is one.
    3. Otherwise ACC uses the project's pin, when there is one.
    4. Otherwise ACC uses the model that the session's provider sets, when
       one is set. The provider comes from the project's three choices in
       section 6.14, item 1.
       1. When the project forces a specific Vertex project, ACC uses the
          model that choice names, or the default provider's model when
          that choice names none.
       2. When the project forces ACC's default provider, ACC uses the
          default provider's model.
       3. When the project uses its own setup, ACC uses the model its dev
          container or its own Claude settings name, when they name one.
    5. Otherwise ACC uses the default lead model, Opus, unless the
       session's provider came from sub-item 3 above and the project's own
       setup named a provider but no model. In that case ACC passes no
       model, and the project's own dev container or Claude settings decide
       it on their own.

11a. Dave can also change the model of a running conversation at any time, as
    in VS Code. He decided this on 2026-12-29.
    1. The model menu beside the mode changes it, and so does `/model`
       (section 6.6, item 10).
    2. The change applies to that conversation only. It does not change the
       task's pin or the project's pin.
    3. The change takes effect with the agent's next reply. The conversation
       records it in a note.
    4. A conversation in the auto mode falls back to Accept edits when the new
       model does not offer auto.

#### Usage records

12. For every helper call, ACC records these facts:
    1. The agent type and the model.
    2. The input, output, and cache tokens.
    3. The cost and the time to completion.
    4. What happened next. The lead may have used the result, run the helper
       again, or received a correction from Dave.
13. For every finished task, ACC records the total tokens, cost, time to
    completion, and Dave's interactions.

#### Agent suggestions

14. Once a week, and whenever Dave asks, an advisor reads the usage records
    and the helper prompts across all projects. The advisor is one Claude
    call.
15. The advisor looks for two patterns:
    1. Repeated helper work done by a general-purpose agent, such as
       evaluating a UI.
    2. An existing agent that runs on a model more expensive than its work
       seems to need.
16. For each pattern, the advisor proposes a new agent definition or a model
    change. A new definition has a name, a description, a tool list, a
    model, and a prompt. The proposal carries its evidence. An example is
    "UI evaluation ran 14 times through a general-purpose agent on Opus. The
    median cost was $0.80, and the median time was 6 minutes."
17. Suggestions appear on the Review page under "Agent suggestions."
18. Every suggestion must pass a trial before Dave can apply it. A cheaper
    model that fails the task would cost Dave more time, and his time ranks
    first.
19. **Apply** asks where the agent goes. The choices are ACC's project agents
    for this project (section 6.19), ACC's catalog for reuse in new
    projects, or a task in the repo of the plugin that owns the agent, such
    as `github-workflows`. Every choice shows a preview first.

#### Agent trials

20. A trial runs one agent definition on several models and reports how each
    model did. A trial can also compare a new agent with the way the work is
    done today.
21. Dave can start a trial from a suggestion, or from the Review page with a
    new agent definition that he writes.
22. The test cases come from past helper calls of the same kind. Each case
    is a helper prompt and the commit that the repo was at when the call
    ran. ACC picks up to five cases, and Dave can change the list.
23. For each case and each model, ACC creates a scratch worktree at that
    commit. It runs the agent once in a disposable container built from the
    project's image.
23a. The disposable container mounts only the scratch worktree,
    `claude-code-config`, and `gcloud-config`. It mounts no GitHub,
    Salesforce, SSH, or Bitbucket credentials. A trial run therefore has no
    credentials with which to write to an outside system. This protection
    does not depend on permission rules, which can't reliably block every
    network write.
23b. Trials apply only to git projects. A helper call that ran on
    uncommitted changes can't be reproduced, so it can't be a test case.
24. Trial runs use a strict permission bundle named "trial-safe." The bundle
    allows edits inside the scratch worktree and denies these actions:
    1. Any `git push`.
    2. Any `gh` command that writes.
    3. Any Salesforce deploy or data change.
    4. Any network request that writes data.
    5. Every MCP server that Dave did not enable for the trial.
25. ACC measures each run's tokens, cost, time to completion, and turns.
26. The judge grades each run as pass, partial, or fail, and gives a reason.
    It compares the run's output with the original helper's output and with
    what the lead did next in the original conversation.
27. The trial result is a table with one row per model. Each row shows the
    pass rate, the median cost, the median time to completion, and the
    median tokens.
28. ACC recommends the cheapest model whose pass rate matches the best
    model's pass rate. When two models tie on cost, the faster one wins.
29. Before a trial runs, ACC shows a cost estimate based on the original
    calls and waits for Dave to confirm. Trials have their own daily spend
    limit on the settings page.
30. ACC deletes the scratch worktrees when the trial ends.

#### After an agent is adopted

31. The Review page shows each adopted agent's live time to completion and
    cost from real tasks, next to its trial numbers.
32. When the live pass signals fall below the trial numbers, ACC raises a
    finding. The pass signals are a result that the lead used without a
    rerun or a correction.

#### Later: learning per project

33. After Phase 6 has collected enough usage records, ACC can learn the cheapest lead
    model per project. After 10 tasks in a project, ACC would try Sonnet as
    the lead on some new tasks. It would keep Sonnet only if Dave's
    interactions per task do not rise. This step belongs to no phase yet.

## 7. Phase 1: the dev container for this app

The design follows Dave's newest pattern in
`~/workspace/ML-Trading-System/ml-trader/.devcontainer/`.

The dev container must work on both of Dave's machines. The desktop runs
Windows on x64, and the MacBook Air runs macOS on an Apple M2, so its
containers run on arm64. The host paths are portable, and the image has no
architecture-specific downloads. The dev container was built on 2026-12-22,
and this section describes it as built. Section 7.9 records the test
results.

### 7.1 Files

- `.devcontainer/devcontainer.json`
- `.devcontainer/Dockerfile`
- `.devcontainer/login.sh`
- `.devcontainer/post-create.sh`
- `.devcontainer/devcontainer-lock.json`, which the devcontainer CLI writes
  to pin the feature versions
- `.claude/settings.json`
- `.gitignore`
- `.gitattributes`, which keeps shell scripts and the Dockerfile at LF line
  endings on a Windows clone
- `README.md`, which holds the steps for setting up a new machine

### 7.2 Image and features

1. The base image is `mcr.microsoft.com/devcontainers/base:bookworm` with the
   user `vscode`. Dave's shared volumes store absolute paths under
   `/home/vscode`. A different user would break the plugin paths in the
   shared Claude volume.
2. The Dockerfile removes the expired Yarn apt source. It installs the gcloud
   CLI from Google's apt repository with a `signed-by` keyring. The apt
   source takes its architecture from `dpkg --print-architecture`, so the
   same Dockerfile builds on x64 and arm64.
3. The Dockerfile creates every volume mount target as `vscode`, so new
   volumes on a fresh machine are owned by `vscode`. The targets are
   `~/.claude`, `~/.config/gh`, `~/.config/gcloud`, `~/.ssh`, and
   `~/.local/share/agent-command-center`. The `~/.config/gcloud` and `~/.ssh`
   folders have mode 700.
4. The features are Node 22, the GitHub CLI, `docker-outside-of-docker`, and
   Anthropic's Claude Code feature. All four publish linux/arm64 builds.
5. `post-create.sh` installs the devcontainer CLI globally with npm. It also
   fixes the ownership of ACC's own two volumes.

### 7.3 Mounts

In the table, `<home>` stands for
`${localEnv:USERPROFILE:/Users/}${localEnv:USER}`. That form gives the host's
home folder on both machines:

1. Windows sets `USERPROFILE` and never sets `USER`, so the form gives
   `C:\Users\dave_`.
2. macOS leaves `USERPROFILE` unset and sets `USER`, so the form gives
   `/Users/<account>`.
3. The common form `${localEnv:HOME}${localEnv:USERPROFILE}` is not used.
   Git Bash sets `HOME` on Windows, so a VS Code started from Git Bash
   doubles the home path. A test build failed this way.

| Source | Target | Type | Purpose |
|---|---|---|---|
| `${localWorkspaceFolder}/..` | `/workspace` | bind (workspace mount) | The folder that holds the clone. With the clone at `~/workspace/_agent-command-center`, it holds all of Dave's projects. |
| `gcloud-config` | `/home/vscode/.config/gcloud` | volume | gcloud and Vertex credentials, shared with Dave's other containers |
| `gh-config` | `/home/vscode/.config/gh` | volume | Both GitHub logins, shared |
| `claude-code-config` | `/home/vscode/.claude` | volume | Claude state, shared |
| `acc-data-dev` | `/home/vscode/.local/share/agent-command-center` | volume | The development instance's SQLite database |
| `acc-ssh` | `/home/vscode/.ssh` | volume | The SSH key for the NAS |
| `<home>/.claude/CLAUDE.md` | `/home/vscode/.claude/CLAUDE.md` | bind, read-only | Dave's global instructions |
| `<home>/.claude/style-examples.md` | `/home/vscode/.claude/style-examples.md` | bind, read-only | Dave's style rules |
| `<home>/.claude/projects` | `/host/claude-projects` | bind, read-only | Host conversation records |

`workspaceFolder` is `/workspace/${localWorkspaceFolderBasename}`. The
container therefore opens wherever Dave clones the repo.

A bind mount fails when its source is missing, and a new machine may lack
the three files and folders under `<home>/.claude`. An `initializeCommand`
creates whichever of them is missing and never changes an existing file. It
runs in a short-lived container from the base image, written as a list, so
no host shell is involved. The host shell would otherwise differ between
`cmd.exe` on Windows and `/bin/sh` on macOS.

### 7.4 Environment

| Variable | Value |
|---|---|
| `CLAUDE_CONFIG_DIR` | `/home/vscode/.claude` |
| `CLAUDE_CODE_USE_VERTEX` | `${localEnv:CLAUDE_CODE_USE_VERTEX:1}` |
| `ANTHROPIC_VERTEX_PROJECT_ID` | `${localEnv:ANTHROPIC_VERTEX_PROJECT_ID:rice-tti-pocs}` |
| `CLOUD_ML_REGION` | `${localEnv:CLOUD_ML_REGION:global}` |
| `ANTHROPIC_MODEL` | `claude-opus-5-6` |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | `claude-opus-5-6` |
| `HOST_WORKSPACE_DIR` | `${localWorkspaceFolder}/..` |
| `HOST_USERPROFILE` | `${localEnv:USERPROFILE:/Users/}${localEnv:USER}` |

These go in `containerEnv`, because the VS Code Claude extension does not read
shell startup files.

`HOST_WORKSPACE_DIR` must equal the workspace mount's source, and
devcontainer.json can't normalize paths. Its value therefore ends in `/..`,
for example `C:\Users\dave_\workspace\_agent-command-center/..`. The app
normalizes it before use. It uses `path.win32` when the value starts with a
drive letter and `path.posix` otherwise.

`remoteEnv` passes `ACC_SKIP_LOGIN` from the host. When it is `1`,
`login.sh` only checks the logins and reports them. Test builds use it so
that they change no shared login state.

### 7.5 Logins and git identity

1. `post-create.sh` sets the global git identity to `David Hanks` and
   `dphanks@gmail.com`.
2. `login.sh` runs after `post-create.sh` and skips any login that already
   works. It does these things:
   1. It signs in to GitHub as `thedavidhanks` if that account is missing.
   2. It signs in to GitHub as `rice-dh55` if that account is missing.
   3. It makes `thedavidhanks` the active GitHub account when another
      account is active.
   4. It runs `gh auth setup-git`, because `~/.gitconfig` does not survive a
      rebuild.
   5. It runs `gcloud auth login dh55@rice.edu --update-adc` if
      application-default credentials fail.
   6. It sets the gcloud project to `rice-tti-pocs` when the project
      differs.
   7. It prints the commands to run by hand when there is no terminal, and it
      always exits 0.
   8. Steps 3 and 6 write to shared volumes, so they also change Dave's other
      containers. On 2026-12-22 the `gcloud-config` volume had no project
      set. The first normal run therefore sets `rice-tti-pocs` for every
      container that mounts that volume.
3. `postStartCommand` adds `safe.directory '*'` to the global git config. The
   app reads many repos owned by the host user, and the container has a
   single user.
4. `postStartCommand` also reruns `gh auth setup-git` when GitHub is signed
   in.

### 7.6 Ports

This container runs the development instance, which serves the API and the
built front end on port 4318. The container forwards 4318 and 5173. In
development, Vite serves the front end on 5173 and proxies the API. The daily
instance serves port 4317 as a separate Docker Compose service (section
6.17).

### 7.7 Project Claude settings

`.claude/settings.json` sets the model to `claude-opus-5-6`. It adds the
`github-workflows` and `impeccable` marketplaces and enables the
`github-workflow` and `impeccable` plugins.

### 7.8 Done when

1. The container builds from a clean state on Dave's machine.
2. `claude` answers a prompt through Vertex inside the container.
3. `gh auth status` shows both accounts.
4. `docker ps` works inside the container.
5. A rebuild keeps all three logins without new prompts.
6. `/workspace` lists Dave's projects.
7. The container builds on the MacBook Air M2 and passes checks 2 to 6
   there.

### 7.9 Test results on 2026-12-22

An agent built and tested the dev container on the Windows desktop.

1. Check 1 passed. A clean build took 1 minute 54 seconds.
2. Check 2 passed. `claude -p` replied through Vertex.
3. Check 3 failed. `gh auth status` listed only `thedavidhanks`. Dave must
   sign in `rice-dh55`.
4. Checks 4, 5, and 6 passed. A rebuild kept the logins, and `/workspace`
   listed 59 entries.
5. A fresh-machine test passed. It used an empty home folder and empty
   volumes. The `initializeCommand` created the missing paths, and
   `login.sh` listed the three sign-ins and exited 0.
6. An arm64 build passed under emulation on the desktop, including all four
   features.
7. Check 7 is still open. A native build on the M2 can only run on the
   laptop.

## 8. Phases and acceptance

1. **Phase 0.** This design is approved.
2. **Phase 1.** The dev container meets section 7.8.
3. **Phase 2: core app.**
   - The path translation spike from section 6.5 is done and its result is
     recorded.
   - The home page lists every discovered project. Dave decided on
     2026-12-23 that ACC does not scan for projects. The home page lists the
     projects that Dave added by folder or by git origin (section 6.2).
   - The search "booking assistant" finds `claude-convos/travel-assistant`.
   - Dave can start a conversation in a project that has its own dev
     container and in a topic project.
   - A project with no dev container gets an ACC container. An agent in it
     can use a Playwright browser when the add-on is chosen.
   - After `employee-portal`'s dev container pull request merges, the
     project page offers that container. The page shows the result of the
     capability check from section 6.4.
   - The agent's file reads happen inside the project's container. A test
     proves that an agent can't read a file in a different project's
     folder. Conversation records in the shared Claude volume are a known
     exception (section 10).
   - A test proves that an agent in a work project's ACC container can't
     get the personal GitHub token.
   - In an ACC session, a file edit goes ahead without a prompt, and a new
     shell command prompts. `gh pr merge` is denied even when a broad allow
     rule exists.
   - A permission prompt and an `AskUserQuestion` prompt appear in the
     browser, and Dave's answers reach the agent.
   - An expired gcloud login raises an alert that names the fix.
   - A sign-in that will end overnight raises a "sign in for the night"
     reminder at the evening hour.
   - The "needs you" list follows the order in section 6.9. After Dave
     answers, the next alert opens.
   - **Later** moves an alert to the "Later" group and out of the count.
   - A question in an outside session inside a dev container appears in the
     browser, and Dave's answer closes the dialog in VS Code.
   - A question in an outside session on the host does the same.
   - When the app is stopped, a question in an outside session stays open in
     VS Code and is unchanged.
   - Tasks group conversations, and the task page shows helper count,
     tokens, cost, and duration.
   - Helpers in an ACC session run on Sonnet unless their agent definition
     names a model. The task start form has the "What does done look like?"
     field.
   - Starting a task from a GitHub issue in `rice-link-shortener` creates the
     branch and the worktree. The conversation runs inside that worktree.
     Git on the host, in ACC's container, and in the project's container
     all see the worktree as valid.
   - Dave presses **Continue in VS Code**, and VS Code opens the worktree in
     the same container. The conversation resumes there. After Dave closes
     it, **Bring back to ACC** shows the VS Code work in the chat and
     resumes the same session.
   - Dave can continue a host conversation from `claude-convos`.
4. **Phase 3: creation and catalog.**
   - The catalog lists plugins, skills, agents, and MCP servers, and Dave can
     approve them.
   - Dave can create permission bundles.
   - Dave can start a task from one of his open Asana tasks.
   - Creating a project produces the folder, files, commit, and remote in
     section 6.11.
   - The project settings page shows the installed items and previews every
     change before saving.
5. **Phase 4: files and branches.** The task page shows the branch's changed
   files, diffs, and file tree.
6. **Phase 5: catch and improve.**
   - A conversation in which Dave interrupts a reply and denies a permission
     appears on the Review page. It shows both signs with links to the
     messages.
   - The **Went wrong** button creates a finding, and the judge then reviews
     that conversation.
   - The judge runs only on flagged conversations and stops at the daily
     limit.
   - A proposed project rule shows a preview. After Dave confirms, the next
     ACC session in every worktree of that project receives the rule. The
     project's repo stays unchanged.
   - A proposed change to Dave's global `CLAUDE.md` shows the exact change to
     make by hand.
   - After an applied change, the Review page shows the before and after
     rate of the targeted sign, or "too few conversations to tell."
7. **Phase 6: agent suggestions and trials.**
   - The usage records hold tokens, cost, and time to completion for every
     helper call and every finished task.
   - The advisor proposes at least one agent definition with its evidence.
   - A trial of a UI evaluation agent on Haiku, Sonnet, and Opus produces
     the results table and a recommendation.
   - A trial run that tries `git push` is denied.
   - An adopted agent shows its live time to completion and cost next to its
     trial numbers.
8. **Phase 7: phone alerts.** This phase started as a GitHub issue. The
   `github-workflow` plugin's `create-github-issue` skill filed that issue as
   issue #1. Dave approved filing it on 2026-12-23. Phase 7 is built.
   - A "needs you" alert reaches Dave's phone through ntfy once its delay has
     passed. This only happens when phone alerts are on both globally and
     for that alert's project.
   - The push message always names the alert's kind. It also names the
     project's name by default. Dave can turn on "Never name the project in
     a push" to drop the project's name.
   - Every project's phone-alerts switch starts off. Dave turns it on,
     project by project, before that project's alerts reach his phone.
9. **Phase 8: first-run setup and accounts.** Dave approved the
   [Phase 8 spec](2026-12-24-first-run-setup-and-accounts-design.md) on 2026-12-25. Its section 11 lists the acceptance checks.
10. **Phase 9: explained permission prompts.**
    Dave approved Phase 9 on 2026-12-26. He decided that it is built after
    Phase 8 merges, on its own branch (section 6.7, items 21 to 28).
    Phase 9 is built. The live check on 2026-12-26 explained the
    hidden-deletion example below in 2.2 seconds.
    - A `Bash` permission prompt shows the agent's description at once.
      ACC's explanation follows within about 10 seconds.
    - A command whose description leaves out a side effect gets an
      explanation that names it. One example is the description "List the
      build files" with the command `ls build && rm -rf build/cache`.
    - When the Vertex call fails, the prompt says that ACC could not explain
      the call, and Dave can still answer it.
    - A reload shows the stored explanation without a second Vertex call.
    - A prompt from an ACC session shows the task's title and the agent's
      last words. A prompt from a helper shows that helper's last words.
    - A prompt from an outside session inside a dev container shows the
      agent's last words from its transcript.
11. **One-step conversations and empty worktrees.** Dave approved this design
    on 2026-12-30 (section 6.13, items 13 to 18, and section 6.16, item 1.6).
    It is built on the `one-step-conversation` branch.
    - Dave picks a project on Home, types a prompt, and presses Start. The
      conversation opens in the same panel, and its agent works in a new
      worktree.
    - With "Work in the main checkout", the agent works in the main checkout,
      and ACC creates no task, branch, or worktree.
    - A failed Start keeps the prompt, and a second Start creates no second
      task.
    - Marking a task done removes its empty worktree and branch. A task that
      is idle for 7 days loses them too.
    - ACC keeps the worktree and the branch in each of these cases: a changed
      file, an untracked file, a new commit, a branch that ACC did not
      create, and a conversation that is in VS Code.
    - ACC removes an otherwise empty worktree that holds ignored files.
    - A message in a cleaned-up task recreates the worktree at the same path.
      The agent then recalls something from before the cleanup. A live test
      proves this.

## 9. Stack

1. The server is Node 22 with TypeScript. It uses Fastify for HTTP and `ws`
   for WebSockets.
2. The front end is React with Vite.
3. The database is SQLite through `better-sqlite3`, with FTS5.
4. Agents run through `@anthropic-ai/claude-agent-sdk`.
5. Indexing calls Claude through `@anthropic-ai/vertex-sdk`.
6. Docker access goes through the Docker CLI over the shared socket.
7. Tests use Vitest for the server. They use Playwright for the browser.

## 10. Security

1. The app listens only on `127.0.0.1`.
2. Docker socket access is equal to host control. Only the app uses it.
3. GitHub tokens are fetched per conversation and are never stored in SQLite.
3a. Every container mounts the shared `claude-code-config` volume, which
   holds the conversation records of all projects. An agent could read
   another project's file contents from those records. Dave accepted this
   risk on 2026-12-22. One shared volume keeps plugins, skills, and the VS
   Code handoff simple.
3b. A repo dev container that mounts the shared `gh-config` volume holds
   both GitHub accounts. ACC can't change such a container, so it warns on
   the project page (section 6.10).
4. The app never runs `gh pr merge` and never pushes to a base branch. The
   baseline deny list in section 6.7 stops agents from doing either. The
   NAS is the one exception. Dave can push any branch there himself with the
   button in section 6.11, item 10.
5. Every change to a file outside `projects/` needs Dave's confirmation in the
   UI.
6. The app rejects any hook request that lacks the shared secret. Any
   container that mounts `claude-code-config` can read that secret. The app
   accepts this risk because Dave is the only user and every such container
   is his.
7. The repo is public. The code ships placeholders for every account
   identity, the NAS, and the Vertex project. The code's placeholders are:

   1. The login placeholder is `your-personal-login`.
   2. The name placeholder is `Your Name`.
   3. The email placeholder is `you@example.com`.
   4. The NAS user placeholder is `your-nas-user`.
   5. The Vertex project placeholder is `your-gcp-project`.

   Other parts of the repo still carry real detail. That detail falls into
   four kinds:

   1. Dave's real accounts.
   2. His real Vertex project.
   3. His real Windows user folder.
   4. Some of his real project names.

   Section 12, item 135, lists every file and folder that still carries one
   of them.

   Dave decided on 2026-12-23 that his real account, NAS, and Vertex project
   values live in a private defaults file outside the repository, instead of
   in the shipped code. ACC reads that file at startup. A value Dave already
   saved on a settings page always wins over it. A test fixture once named
   its Asana workspace "Rice University." It now uses a synthetic name
   instead. Dave also decided on 2026-12-23 that ACC does not rewrite the
   git history that carries his earlier, real personal data. He chose to
   leave that history as it is.

   Section 6.14, item 2, gives the default Vertex project ID and region a
   third source besides a saved value and the private defaults file: the
   `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION` variables that ACC
   itself was started with. On Dave's own daily instance, that variable
   already carries his real project ID. As a result, a newly added project
   can pick up his real value without his typing it into either the settings
   page or the private defaults file. This still ends at the placeholder in
   the public repository. Nothing sets that variable there.

## 11. Left to the builder

1. The exact SQLite schema.
2. The message format between the server and the browser.
3. The visual design, which comes from the `impeccable` skill.
4. The fix for path translation chosen by the Phase 2 spike.
5. The exact `AskUserQuestion` answer format, confirmed against the SDK guide.
6. How the browser terminal for sign-in works, such as `xterm.js` over a
   `docker exec` session.
7. The language of the outside-session hook. The hook must run in every one
   of Dave's dev containers and on both hosts, Windows and macOS, without
   new installs.
   The builder checks which of Node, Python, and `curl` each container has.
8. A short spike that confirms a dev container reaches the app at
   `host.docker.internal:4317` while the app's port is bound to the host's
   `127.0.0.1`. If it doesn't, the builder puts the app and the containers on
   a shared Docker network.
9. The hook's time limit. Claude Code ends a hook at its `timeout` setting,
   so the limit must be long enough for Dave to answer. The control center's
   plan `2026-12-15-a-longer-wait-for-a-person-plan.md` covers the same
   problem.
10. How Dave signs in to Salesforce from a container. The `sf org login web`
    command waits for a browser callback on port 1717, so the container must
    forward that port. The builder may use the device login flow instead.
11. The tool that converts Markdown to PDF.
12. What ACC does when a project's container has git older than 2.48. One
    choice is to run worktree commands in ACC's own container, which ACC
    controls. Another is to repair the paths with `git worktree repair`.
13. The exact `vscode://` link formats for opening a dev container and for
    attaching to a running container.
14. Confirming that `claude --resume` keeps the same session ID by default.
    The CLI's `--fork-session` option implies that it does.
15. Confirming which Sonnet and Haiku model IDs the Vertex project
    `rice-tti-pocs` offers.
16. How ACC reads per-helper token use and duration from the SDK message
    stream.
17. How ACC passes project agents and skills to a session. Two candidates
    are the SDK's `agents` option and a local plugin that ACC copies into
    the container.
18. How the baseline `PreToolUse` check decides that a command targets a
    base branch or a production target.
19. The exact names of the SDK's Linux x64 and arm64 binary packages, and how
    the app's image includes both.
20. How the Playwright add-on gets a browser on arm64. Google Chrome has no
    Linux arm64 build, so containers on the MacBook need Playwright's own
    Chromium.
21. The explainer's system prompt, the layout of the explanation in the
    prompt, and where ACC counts the explainer's token use (section 6.7,
    item 23). The Phase 9 build stores the model and the token counts on
    the prompt's own row.

## 12. Calls made without Dave's explicit decision

These are proposals. Dave can overturn any of them.

1. The stack in section 9.
2. Port 4317.
3. Idle containers stop after 30 minutes.
4. The indexer reruns every 10 minutes. Dave decided on 2026-12-23 that ACC
   does not scan for projects (section 6.2). The milestone that makes that
   change will report what happens to this rerun.
5. The auth monitor reruns every 15 minutes.
6. `safe.directory '*'` in the app container.
7. The app copies its own Claude binary into project containers instead of
   using each container's installed copy.
8. Imported host conversations are copied, and the host copy stays unchanged.
9. The project settings page can edit discovered projects after a preview.
   Since Dave's decision of 2026-12-23, these are the projects that Dave
   added (section 6.2).
10. ACC containers share the `acc-runner` base image but each project gets
    its own container.
11. ACC containers hide nested project folders behind empty volumes.
12. Moved to section 6.11, in the NAS bullet, after Dave's decision on
    2026-12-23.
13. The daily instance runs as a Docker Compose service, separate from the
    development instance (section 6.17). The compose file is built in
    Phase 2.
14. Outside sessions can be answered but can't receive new messages from the
    app (section 3).
15. The outside-session hook is part of Phase 2.
16. The order of the "needs you" list in section 6.9, with sign-ins first.
17. Postponed alerts leave the count and stay postponed until Dave opens
    them.
18. The sign-in lifetime is 16 hours, the evening hour is 17:00, and the
    morning hour is 08:00. The lifetime comes from the control center at
    Rice. Dave's own Google policy may differ.
19. A conversation counts as live when its record changed in the last 10
    minutes (section 6.15).
20. The ACC container templates are Node, Python, and Salesforce, plus a
    Playwright browser add-on.
21. Salesforce logins live in a shared `sf-config` volume.
22. A converted PDF would be saved next to its Markdown source.
23. ACC builds its own containers with `docker build` and `docker run`, not
    with the devcontainer CLI.
24. The five items of the capability check in section 6.4.
25. Task worktrees live at `.claude/worktrees/<branch>`, and branch names
    follow `issue-<number>-<short-title>`.
26. ACC offers to remove a done task's worktree, but it never deletes the
    branch. Dave approved one exception on 2026-12-30, for an empty branch
    that ACC created (section 6.13, items 13 to 18).
27. A task can choose "work in the main checkout."
28. The VS Code handoff ends ACC's process before VS Code resumes the
    session, and ACC resumes the same session ID when the conversation
    comes back.
29. Bitbucket repos use the work identity and the container's own
    credentials. ACC offers no Bitbucket issue picker.
30. ACC reads Asana with personal access tokens and never writes to Asana.
    The Asana task picker is part of Phase 3.
31. The eight warning signs and their thresholds in section 6.19.
32. A small model classifies Dave's messages as corrections.
33. The judge runs 30 minutes after a flagged conversation goes idle, with a
    default limit of 20 runs a day.
34. ACC fills the split GitHub volumes from its own `gh-config` volume.
35. Findings stay out of the "needs you" list.
36. "Catch and improve" is Phase 5, ahead of phone alerts.
37. An interaction is a message Dave sends or a prompt he answers.
38. ACC proposes an "always allow" rule after five identical approvals in
    one project.
39. ACC starts a task's container when the task is created.
40. The model guidance in section 6.20 that tells the lead which model fits
    which helper job.
41. The indexer and the correction classifier use Haiku, and the judge uses
    Opus.
42. The advisor runs weekly, and a trial uses up to five past cases.
43. The "trial-safe" permission bundle and its deny list.
44. ACC recommends the cheapest model that matches the best pass rate.
45. The model rules are part of Phase 2. Suggestions and trials are Phase 6.
46. The capability check applies to every repo dev container. A failure
    leads to an offer of an ACC container, never to an edit of the repo.
47. `acc-runner` is built on `devcontainers/base:bookworm` for its newer git.
48. ACC containers bind-mount the host's global `CLAUDE.md` and
    `style-examples.md` read-only.
49. Created projects run in ACC containers and get no `.devcontainer/`.
50. Relative worktree paths are used only with git 2.48 or later. Older git
    gets absolute paths and `git worktree repair`.
51. ACC containers reach Bitbucket through a `bitbucket-config` volume that
    holds an API token.
52. Trials run in disposable containers that hold no write credentials, and
    only git projects can run trials.
53. The development instance uses `acc-dev-<slug>` container names and its
    own hook secret.
54. Each machine runs its own copy of ACC, and the copies don't sync.

### Calls from the autonomous build, 2026-12-23

The builders added items 55 to 129 on 2026-12-23 during the autonomous build.
Each item waits for Dave's review. The items come from three sources. Later
work added more items below. Each later item sits under its own heading,
which names the work that added it.

1. The "Proposed spec updates" section of
   `docs/spikes/2026-12-23-phase2-spikes.md` supplied items 55 to 66.
2. The milestone sections of `docs/build/DEVELOPING.md` supplied most of the
   other items.
3. The orchestrator of the build collected the rest.

#### Spike results

55. ACC builds a missing repo dev container itself. It substitutes host
    values into a copy of `devcontainer.json` and passes it with
    `--override-config`. It also passes `--mount-workspace-git-root false`
    and both VS Code labels through `--id-label`. A config that uses Docker
    Compose or an `initializeCommand` gets the hint "open it once in VS Code"
    instead. The host helper is not needed on Windows, and nobody has tested
    macOS (section 6.5, item 3).
56. The dev container label match ignores case and slash direction in Windows
    paths. VS Code writes a lowercase drive letter (section 6.4).
57. The spawn function passes only an allow-list of variables, each as
    `-e NAME` without a value. A forced stop also kills the process inside
    the container. Killing `docker exec` alone does not stop that process
    (section 6.6, item 2).
58. The daily image carries all four Linux Claude binaries, which it fetches
    with `npm pack` at the SDK's locked version. ACC checks each copy against
    the SDK's `manifest.json` checksum. It copies a binary only when the file
    is missing (section 6.6, item 3).
59. ACC rewrites the destination of Claude Code's suggested "allow always"
    rule to `session`. Claude Code's own suggestion would write
    `.claude/settings.local.json` (section 6.7, item 3).
60. An `AskUserQuestion` answer maps each exact question text to the chosen
    label. A multi-select answer joins its labels with `", "` (section 6.7,
    item 4).
61. The development instance needs a shared Docker network named
    `acc-dev-net` or a port published on the host's `127.0.0.1:4318`.
    Containers can't reach a port that VS Code only forwards. Nobody has
    tested either option (section 6.7, item 15).
62. The default model IDs are `claude-opus-5-6`, `claude-sonnet-5-6`, and
    `claude-haiku-4-5`. No Haiku 5 model exists in `rice-tti-pocs` (section
    6.20, item 10).
63. Eleven of Dave's repo dev containers use the `node` user. They will fail
    item 2 of the capability check (section 6.4).
64. The spikes settle section 11 items 4, 5, 7, 9, 14, 15, 16, and 19. They
    settle item 8 for the daily instance only. Item 13 still needs one test
    on Dave's desktop.
65. The outside-session hook is one dependency-free Node file. Every one of
    Dave's 26 dev container images has `node`. The spikes also proposed that
    the settings page check for Node on the Mac (section 11, item 7).
66. The hook registers `"timeout": 259200` and ends itself one minute
    earlier. Ending first lets the hook tell ACC that the prompt now waits in
    VS Code (section 11, item 9).

#### Security and the public repo

67. The daily instance binds `0.0.0.0` inside its own container.
    `src/server/listen-host.ts` refuses to start unless Docker publishes the
    port only on the host's `127.0.0.1`. This differs from section 2, item
    3, and section 10, item 1. Docker forwards a published port to the
    container's own interface, so the server can't bind `127.0.0.1` there.
68. The hook routes accept the Host header `host.docker.internal`, and only
    with a valid secret. Every other route rejects a Host or Origin header
    that is not local (`src/server/security.ts`).
69. Git ignores the per-project definitions under `containers/<slug>/`. The
    folder names carry real project names, and the repo is public
    (`containers/.gitignore`).
70. Moved to section 10, item 7, after Dave's decision on 2026-12-23.
71. Moved to section 10, item 7, after Dave's decision on 2026-12-23.
72. `.npmrc` sets `ignore-scripts=true`, so npm runs no dependency's install
    script. `better-sqlite3` ships prebuilt binaries, and its `node-gyp`
    rebuild would fail without a full Python.

#### Daily instance

73. The compose file marks every volume as external. Compose therefore never
    creates or removes one of Dave's volumes.
74. `deploy/Dockerfile` repeats the dev container's setup with plain steps
    instead of using the dev container's image. Docker Compose cannot apply
    dev container features. This differs from section 6.17, item 2. A change
    to the dev container's packages must be repeated in `deploy/Dockerfile`.
    Only the x64 build was tested.

#### Sessions and prompts

75. `task.done` fires when the agent finishes a reply and no conversation of
    the task still runs or waits. The dedupe key keeps that to one open
    "Ready to review" alert per task. Marking a task done by hand raises no alert.
76. A failed sign-in check does not block a conversation. The check raises
    its alert, and the conversation still starts.
77. `main` and `master` are protected base branches in every repo. ACC reads
    the default branch from a ref that an agent could change.
78. The baseline always denies a shell command whose name comes from a
    variable, a substitution, or a brace pattern. ACC can't tell what such a
    command runs.
79. The baseline accepts known gaps and false positives. It does not follow a
    git alias from a config file, an existing gh alias, a script file written
    earlier, or a program such as `make`. It denies harmless commands such as
    `echo git push origin main`. The section "Baseline limits" in
    `docs/build/DEVELOPING.md` lists them all.
80. Corrupt production-target JSON fails open. ACC then treats the project as
    having no production targets (`src/server/project-settings/targets.ts`).
81. An idle Claude process ends after 30 minutes
    (`sessions.idleCloseMinutes`). The next message starts a new process
    that resumes the same session.
82. At startup, running and waiting conversations become interrupted. Open
    ACC prompts from the earlier run become cancelled. Their Claude processes
    ended with the server.

#### Git and tasks

83. A new task branch gets `--no-track`. A plain `git push` therefore can't
    send it to the base branch.
84. ACC's git calls replace every filter driver with `cat`. Agents can write
    a project's git config, and a filter would run their code in ACC's
    container. A task worktree therefore holds Git LFS pointer files, and an
    agent runs `git lfs pull` in its own container when it needs the content.

#### Outside sessions and history

85. The hook gives up when the app stays unreachable for 60 seconds. ACC
    labels an open outside prompt "answer in VS Code" when its hook has not
    called for 2 minutes.
86. "Allow always" on an outside prompt applies to that VS Code session only.
    ACC stores no project rule for it.
87. The `vscode://` handoff links are untested on Dave's machines. Each link
    carries an "unverified" note until Dave tests both formats.
88. A conversation also counts as live when an open outside prompt names its
    session ID. This extends section 6.15, item 4.
89. The history lists leave out records whose entrypoint starts with `sdk`.
    The other ACC instance writes those records. A list reads at most the
    300 newest record files of a project.
90. Two projects whose containers use the same folder path both show that
    path's records, marked `sharedPath`. The shared Claude volume can't tell
    them apart.

#### Alerts and sign-in

91. A passing Google check takes the modification time of
    `application_default_credentials.json` as the sign-in time.
    `gcloud auth login --update-adc` rewrites that file. The time therefore
    catches a sign-in that Dave makes while the old one still works.
92. ACC raises no sign-in reminder while it does not know the sign-in time.
93. Moved to section 6.8, items 11 and 12, after Dave's decision on
    2026-12-23.

#### Creation and catalog

94. A created project gets one commit on `main`. A failed remote or push
    leaves a `partial` project that keeps its files and its first commit.
95. A GitHub remote needs Dave to type the exact `owner/name` from the
    preview. Creation runs only when that text matches.
96. ACC generates the NAS key with Node's crypto in OpenSSH's format. ACC's
    container therefore needs no `ssh-keygen`.
97. The creation form offers whole plugins and user-level MCP servers. It
    does not offer single skills or agents. Claude Code turns on whole
    plugins, not single parts of them.
98. The catalog stores only the names of an MCP server's variables and
    headers, never their values. A created project's `.mcp.json` gets
    `${NAME}` placeholders.

#### Catch and improve

99. The judge and the advisor call Opus with an automatic tool choice and no
    `strict` flag. They check the tool input in code. The `rice-tti-pocs`
    organization policy blocks structured outputs on `claude-opus-5-5`, and
    Opus 5.5 rejects a forced tool choice.
100. ACC estimates the cost of its own calls and of helpers from the list
     prices in `src/server/review/pricing.ts`. Vertex returns token counts
     but no cost.
101. The judge's day starts at local midnight in the container's time zone.
     A week of interactions starts on Monday in UTC.
102. "Always allow" groups Bash approvals by the program and one subcommand
     word. Programs such as `gh`, `git`, and `npm` keep two words. ACC
     therefore never proposes a rule as broad as `Bash(gh pr:*)`.
103. The judge reads the global files from the conversation's runtime when
     that runtime still runs. Otherwise it reads the host copies that ACC's
     container mounts.
104. The Review page has no "Run the judge now" button and no "Check signs"
     button. The routes exist, but the spec does not ask for the buttons.
105. Dave can't answer an outside prompt with the status `answer_in_vscode`
     from ACC. He marks its alert done after he answers in VS Code.

#### Agent trials

106. Trial containers use an empty tmpfs for Claude's state, and they do not
     mount `claude-code-config`. The shared volume holds the hook secret,
     Dave's settings, and every project's transcripts. This differs from
     section 6.20, item 23a.
107. The trial guard allows only plain `git status`, `diff`, `log`, `show`,
     `add`, and `commit` with listed options. It denies all shell syntax.
     ACC does not rely on Claude Code's rule scoping. The guard in
     `src/server/trials/guard.ts` is the real control.
108. ACC makes a scratch checkout with `git archive` and `git init`, not
     with `git worktree add`. A worktree's `.git` file would point into the
     project's `.git` folder, which the trial container must not see. ACC
     also deletes every symlink that points outside the checkout.
109. Migration `010_trials.sql` scopes the "trial-safe" bundle's `Glob` and
     `Grep` rules to `./**`. It keeps Dave's other edits to the bundle.
110. ACC runs one trial at a time. The daily trial spend limit defaults to
     $10. Each run gets the rest of the day's limit as its budget.
111. ACC decides each helper call's outcome with a heuristic. A correction
     from Dave makes it `corrected`. A repeat call of the same agent type
     makes it `rerun`. Otherwise the outcome is `used`. Two prompts repeat
     when they share at least half of their words.
112. The weekly advisor runs only when ACC holds at least ten helper records
     from the last 90 days. A definition that Dave writes himself becomes a
     suggestion, so Apply works the same way for it.
113. A trial passes when the recommended model reaches a 60% pass rate and
     today's way did not pass more often. Costs tie when they agree to a
     hundredth of a cent, and the faster model wins a tie.
114. ACC raises a finding when an adopted agent's live pass rate falls more
     than ten points below its trial. The check waits for at least five live
     calls with a known outcome.
115. Helper calls that ACC recorded before milestone M14 carry no commit.
     They can never be trial cases.

#### Settings and accounts

116. The GitHub volume fill contacts GitHub. `gh auth login --with-token`
     validates the token before it saves it.
117. The fill refuses a volume that holds another login or both logins. A
     volume therefore never ends up with both accounts.
118. Project skills reach sessions through a temporary local plugin under
     `/tmp/acc/skills/` in the runtime container. This answers section 11,
     item 17.
119. A task model pin stores an alias such as `sonnet`. The pin then follows
     a change to the model IDs in Settings.
120. Moved to section 6.20, item 11, after Dave's decision on 2026-12-23.
121. The model ID settings refuse a family alias such as `opus`. The session
     environment needs the full Vertex ID. A change to a model ID applies to
     new sessions.
122. The effective setup view sends only names and counts to the browser. It
     never starts a runtime.

#### Runtimes

123. The capability check has seven items, not the five in item 24. The two
     added items compare the global `CLAUDE.md` and warn about exposed
     project folders.
124. The idle timer never stops a container in which VS Code server
     processes run. A container counts as started by ACC only while its
     `State.StartedAt` still matches the value that ACC recorded.
125. A container definition can add only the `sf-config` and
     `bitbucket-config` volumes. The core mounts always come from code.
126. The project page offers an ACC container when the repo's dev container
     fails a capability check item. Discovery clears a pending container
     choice when the project no longer has a dev container.
127. Confirming a container definition needs the preview's plan key. A stale
     key gets the new preview, and ACC writes nothing.

#### Gaps in the pages

128. The new trial page saves a draft with the default models. Dave changes
     the models on the draft afterward.
129. A suggestion's evidence does not link to the cited calls. No route
     returns those records by ID in one call.

#### Found while building M23 to M26

130. The Bitbucket volume fill removes whatever already sits at the
     credentials path before it writes a fresh one. That removal covers two
     cases:
     1. A plain file was already there.
     2. A symlink was already there.

     The builder added this hardening on 2026-12-23. A planted symlink could
     otherwise make the fill write the Bitbucket token through the symlink
     to a path outside the volume (section 6.10, item 6).
131. Every consumer of `accounts.identities` that would hand a placeholder
     login or a placeholder commit name and email to a real action refuses
     instead of running with the fake value. Four consumers refuse this way:
     1. A running task's or session's `gh` command refuses.
     2. Creation's `gh repo create`, and its `git config user.name` and
        `user.email`, refuse.
     3. Cloning a project by its GitHub origin refuses.
     4. Filling a split GitHub login volume refuses.

     A session or an ACC container simply gets no `GIT_AUTHOR_NAME` or
     `GIT_AUTHOR_EMAIL` while an account's identity is still the placeholder.
     Git's own commit refusal therefore covers that case instead of a
     separate check (section 6.10, item 3).
132. ACC reads the phone-push delay once, at the moment it schedules an
     alert's timer. ACC never reads that delay again for the same alert.
     Changing the delay on the settings page therefore changes the wait only
     for an alert that is raised after the change (section 6.9).
133. A pending phone push lives only in the server's memory. A restart drops
     every push that was still waiting out its delay when the server
     stopped. ACC sends no catch-up push for it when the server comes back.
     The builder accepted this gap for a single-user local tool (section
     6.9).
134. A checkbox, a radio button, and the sign-in terminal's "Keep it open"
     button are at least 24 by 24 pixels. Two such controls in a row also
     keep at least 24 pixels between them. Both measurements meet WCAG 2.2's
     minimum target size.

#### Found during the 2026-12-23 docs sync

135. Section 10, item 7, points here for the complete list of real detail
     that the public repo still carries. A coordinator found every item
     below in place during the 2026-12-23 docs sync. Dave's decision and
     milestone M33 then resolved most of them.

     Dave decided on 2026-12-23 at 22:45 UTC, with his answer "2A," that ACC
     should replace his real personal details with placeholders in the files
     that the build had created. Milestone M33 carried out that decision
     inside its own scope, which was `src/`, `test/`, `deploy/.env.example`,
     `docs/build/`, and `docs/spikes/`. Dave's separate 2026-12-23 22:47 UTC
     instruction to update the README resolved README.md outside M33's
     scope. The list below now marks each sub-item as resolved, as partly
     resolved, or as still real, so the list stays accurate after those
     changes.

     1. This sub-item is resolved. `src/server/hook/install.ts` no longer
        sets its `DEFAULT_WINDOWS_HOME` constant to Dave's real Windows user
        folder. The constant now holds a marked placeholder,
        `C:\Users\<your account>`, in the same style as the macOS
        placeholder beside it. The function that reads this constant already
        prefers the real `HOST_USERPROFILE` value when the host looks like
        Windows, so Dave's own install result stays the same.
     2. This sub-item is resolved. The comments in `src/server/paths.ts` and
        `src/server/history/vscode-links.ts` now show a placeholder folder
        instead of Dave's real one.
     3. This sub-item is resolved. Dave decided on 2026-12-24 that the
        comments in `.devcontainer/devcontainer.json` must use generic
        wording instead of his real Windows user folder and his real project
        path. The file's comments now meet that decision. Dave answered
        question Q6 on 2026-12-24 at 04:38 UTC. His answer, option A, was to
        load `.env` into the container at start-up. Milestone M38 carried out
        that decision and removed the `ANTHROPIC_VERTEX_PROJECT_ID` default
        from `containerEnv`. Dave's real Vertex project no longer appears
        anywhere in this file. `.claude/settings.json`'s marketplace line is
        now the only line outside this spec's own narrative that still holds
        a real value.
     4. This sub-item is resolved. `deploy/.env.example` and
        `docs/spikes/scripts/devcontainer-up-host.mjs` now show a
        placeholder folder instead of Dave's real one.
     5. This sub-item is resolved. `docs/build/DAILY.md`,
        `docs/build/DEVELOPING.md`, and
        `docs/spikes/2026-12-23-phase2-spikes.md` now show a placeholder
        folder instead of Dave's real one.
     6. This sub-item is resolved. The roughly 15 files under `test/` that
        showed Dave's real folder, among them `test/helpers/fixture.ts` and
        `test/paths.test.ts`, now show a placeholder folder instead.
     7. This sub-item is resolved. `docs/spikes/2026-12-23-phase2-spikes.md`
        now shows a placeholder Vertex project instead of Dave's real one.
        `README.md` also now shows a placeholder Vertex project, after
        Dave's 2026-12-23 22:47 UTC instruction to update the README.
        `.devcontainer/login.sh` now reads the Vertex project from the
        private `.env` file instead of naming it. `CLAUDE.md` now points to
        that same `.env` key instead of naming the project. Both changes
        follow Dave's 2026-12-24 decision. Dave answered question Q6 on
        2026-12-24 at 04:38 UTC. His answer, option A, was to load `.env`
        into the container at start-up. Milestone M38 carried out that
        decision and removed `.devcontainer/devcontainer.json`'s
        `ANTHROPIC_VERTEX_PROJECT_ID` default, named in sub-item 3.
     8. This sub-item is partly resolved. `README.md` now shows placeholders
        instead of Dave's real GitHub and Google accounts, after Dave's
        2026-12-23 22:47 UTC instruction to update the README. It also shows
        a generic owner for the clone URL instead of Dave's real one.
        `.devcontainer/login.sh` now reads those accounts from the private
        `.env` file instead of naming them, following Dave's 2026-12-24
        decision. `.claude/settings.json` still names Dave's real GitHub
        account in its marketplace line. Its marketplace repo owner cannot
        read the private `.env` file. Dave owns that file.
     9. Dave decided on 2026-12-23 that `.devcontainer/post-create.sh` must
        not hard-code his commit name and email. The script now reads
        `GIT_USER_NAME` and `GIT_USER_EMAIL` from the repo root's
        git-ignored `.env` file, and it leaves the global git identity
        unchanged for a key which `.env` does not set. `.env.example` lists
        those keys with placeholder values only. The real commit name and
        email which the script used to hard-code still remain in this
        repo's git history.
     10. This sub-item is resolved. The roughly 30 files under `test/` that
         used some of Dave's real project names now use synthetic names
         instead. `src/web/PRODUCT.md`, `src/shared/types.ts`,
         `src/server/auth/runtime-exec.ts`, and
         `docs/spikes/2026-12-23-phase2-spikes.md` also now use synthetic
         names. `.devcontainer/devcontainer.json`'s comment now names the
         pattern generically too, following Dave's 2026-12-24 decision.
         Apart from this spec's own narrative text, no file still uses one
         of Dave's real project names.
     11. This sub-item is resolved. CLAUDE.md no longer names Dave's real
         Vertex project. It now says the project comes from
         `ANTHROPIC_VERTEX_PROJECT_ID` in the private `.env` file, following
         Dave's 2026-12-24 decision. CLAUDE.md names no real account and no
         real project name. This design spec names Dave's real accounts, his
         real Vertex project, his real project names, his real Windows user
         folder, and his real commit name and email, throughout its own
         narrative text, because it records the design and the build as they
         actually happened.
     12. This sub-item is resolved by a confirmation, not by a code change.
         Several files under `test/` use a short macOS-style username in a
         path. Dave confirmed on 2026-12-23 that this username is not the
         real account on his MacBook, so those paths expose nothing. Those
         files are `test/claude-records.test.ts`, `test/history.test.ts`,
         `test/paths.test.ts`, `test/runtime-acc-container.test.ts`, and
         `test/runtime-devcontainer.test.ts`.

     Dave decided on 2026-12-24 at 04:13 UTC, with his answer "A: move real
     details to private .env," that ACC should move the remaining real
     detail in sub-items 3, 7, 8, 10, and 11 into the private `.env` file or
     into generic wording. Milestone M37 carried out that decision. Dave then
     answered question Q6 on 2026-12-24 at 04:38 UTC. His answer, option A,
     was to load `.env` into the container at start-up. Milestone M38 carried
     out that decision and removed Dave's real Vertex project from
     `.devcontainer/devcontainer.json`. `.claude/settings.json`'s marketplace
     line is now the only line outside this spec's own narrative that still
     holds a real value. That line still holds Dave's real GitHub account.
     Its marketplace repo owner
     cannot read the private `.env` file.
136. Section 6.20, item 11, describes the order in which a session picks its
     lead model. That order, including a project's pin winning over the
     provider's model, is the builder's call. Dave has not decided on it.
137. Section 6.14, item 3, describes ACC sending a forced provider through
     both plain environment variables and the Claude Code CLI's flag-tier
     settings. As a result, a project's own settings files cannot override
     it. Using the flag-tier settings for this is the builder's call. Dave
     has not decided on it.
138. Section 6.14, item 3, describes ACC detecting a project's own provider
     only from its dev container's resolved environment and its own
     `.claude/settings.json` and `.claude/settings.local.json` files, never
     from a running session's actual network traffic or its model's
     answers. This file-only detection is the builder's call. Dave has not
     decided on it.
139. Section 6.14, item 2, describes the order in which ACC picks the
     default Vertex project ID and region: a value Dave saved, then the
     private defaults file, then ACC's own environment, then the
     placeholder. That order is the builder's call. Dave has not decided on
     it.
140. Section 6.7, item 23, has the explainer use the classifier's model,
     Claude Haiku. A fast, cheap model suits a call that runs on every
     permission prompt. This model choice is the builder's call. Dave has
     not decided on it.
141. Section 6.7, item 26, keeps about the last 1,500 characters of the
     agent's last words. That length is the builder's call. Dave has not
     decided on it.
142. Section 6.7, item 21, covers every permission prompt. ACC still gives
     a plan approval (`ExitPlanMode`) no explanation, because the plan is
     already the agent's own account of what it will do. This is the
     builder's call. Dave has not decided on it.
143. Section 6.7, item 24, lets ACC's explanation arrive late. ACC calls an
     explanation failed after 60 seconds. After a restart, it tries again
     for an open prompt whose explanation was still running. Both are the
     builder's calls. Dave has not decided on them.
144. Section 6.16, item 1, sorts the project groups by name, and the
     conversations in a group by their latest activity. It opens the first
     item that needs Dave when Home opens without a selection. These are the
     builder's calls. Dave has not decided on them.
145. Section 6.9, item 7, uses the `g` key for Next. That key is the builder's
     call. Dave has not decided on it.
146. Section 6.16, item 1, adds the conversation's title to the topic when a
     task has more than one open conversation. Without it, two rows would look
     the same. This is the builder's call. Dave has not decided on it.
147. Section 6.6, item 10, treats `/new` and `/reset` as `/clear`, because
     Claude Code does. This is the builder's call. Dave has not decided on it.
148. Section 6.16, item 1, finds the closing question by its question mark in
     one of the reply's last three paragraphs. The row then shows that
     paragraph and everything after it. This is the builder's call. Dave has
     not decided on it.
149. Section 6.16, item 1, hides the "Active" group while no agent works. The
     newest conversation comes first in it, so rows do not trade places while
     agents work. A postponed conversation stays under "Later" while its agent
     works. These are the builder's calls. Dave has not decided on them.
150. Section 6.9, item 7a, still sends a phone push for a finished reply. Its
     text now says "Result ready to review". Dave turned that push on for
     each project himself, so ACC keeps it. This is the builder's call. Dave
     has not decided on it.
151. The setup screen's first project step uses the same three tabs as
     section 6.16, item 5, and it starts on **New**. This is the builder's
     call. Dave has not decided on it.
152. Section 6.15, item 3b, finds a dev container's own Claude volume by its
     mount at a `.claude` folder or at the container's `CLAUDE_CONFIG_DIR`.
     ACC copies the volume's `projects` folder at most once every 15
     seconds while the container runs. ACC copies once more after the
     container stops, and it keeps that copy until the container starts
     again. Only the first copy holds up the list. Later copies run in the
     background, so the list may lag the container by one refresh. These are
     the builder's calls. Dave has not decided on them.
153. Section 6.13, item 18, starts a recreated branch from the base branch's
     current commit instead of the old one. This is the builder's call. Dave
     has not decided on it.
154. Section 6.13, items 13 to 18, cover every task whose branch ACC creates
     from now on, not only the tasks that start from Home. ACC looks for
     idle tasks once an hour. It does not start a stopped container to check
     a volume project, so that check waits until the container runs. These
     are the builder's calls. Dave has not decided on them.
155. Section 6.16, item 1.6, preselects the project that Dave last started a
     conversation in. "Work in the main checkout" creates no task, so a
     quick question leaves no open task behind. These are the builder's
     calls. Dave has not decided on them.
156. Section 6.11, item 9, stops at 20,000 files in a first commit, and it
     warns about a file over 100 MB. It finds secrets by file name only, so it
     can miss a secret in a file with an ordinary name. These are the
     builder's calls. Dave has not decided on them.
157. Section 6.11, item 9, writes the left-out files to `.git/info/exclude`
     and not to `.gitignore`, so ACC changes none of Dave's files. A clone on
     another machine does not get that list. This is the builder's call. Dave
     has not decided on it.
158. Section 6.11, item 9, makes the first commit from a private copy of the
     files, so a large folder needs about three times its size in free disk
     space inside ACC's container for a moment. Section 6.11, item 10, checks
     for borrowed objects just before a push. An agent that runs at that exact
     moment and knows a commit ID of another project could still have ACC push
     that commit into the agent's own NAS repo. The agent can't read the NAS.
     These are the builder's calls. Dave has not decided on them.
159. ACC's own git never fetches missing files for a partial clone, because the
     repo's settings could name any program for that. The changed files, old
     file versions, and new worktrees of a partial clone can therefore fail
     with an error. This is the builder's call. Dave has not decided on it.
