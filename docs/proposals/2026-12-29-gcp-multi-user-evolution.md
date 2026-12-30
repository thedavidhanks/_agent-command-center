# Agent Command Center in the Cloud: A Multi-User Design on GCP

- **Date:** 2026-12-29
- **Status:** Discussion draft. Dave has not approved any part of it.
- **Owner:** Dave Hanks
- **Relation to other specs:** This document proposes a future direction. The
  [main spec](../superpowers/specs/2026-12-22-agent-command-center-design.md)
  stays the source of truth for the app as built. Section numbers such as
  "main spec 6.7" point into that document.

## Summary for readers

Agent Command Center (ACC) is a web app that runs on Dave's own computer. It
lets one person run Claude Code agents across many projects from a browser.
Every project's agents work inside their own Docker container. ACC shows each
agent's questions and permission prompts on one page, and Dave answers them
there.

This document asks a question. What would it take to host ACC on Google Cloud
Platform (GCP), so that other people can sign in and work on their own
projects?

The short answer has four parts.

1. The core idea of ACC moves to the cloud well. Agents still run in one
   sandbox per project. People still answer prompts in a browser. The review,
   judge, and trial features still work, and they get better with more users.
2. The machinery underneath must change. Today ACC controls the computer's
   Docker engine directly. That control equals full control of the machine.
   It is safe only because Dave is the only user. In the cloud, ACC must run
   agents in locked-down sandboxes that it starts through Google Kubernetes
   Engine (GKE) instead.
3. Several features exist only because ACC runs on Dave's own machine. These
   features read Dave's local folders, answer prompts from VS Code sessions on
   his desktop, and hand conversations to VS Code. They must be removed or
   redesigned. An optional "local bridge" can bring some of them back later.
4. Multiple users and cloud hosting bring real gains. The largest gain is that
   Google sign-in expiry stops killing agent turns. Dave's own logs blamed an
   expired sign-in for 82 of 86 killed turns in one week. In the cloud, agents
   reach Vertex AI through a service identity that never expires in that way.
   Dave also gains access from his phone, one shared database across his two
   computers, and agents that keep working while his laptop sleeps.

The document proposes reaching that goal in five stages. Each stage leaves a
working app. Stage 1 changes the local app's internals without changing what
Dave sees. Stage 2 runs ACC on GCP for Dave alone. Stage 3 opens it to invited
users who each keep separate projects. Stage 4 adds teams that share projects.
Stage 5 is optional and connects a user's own computer back to the cloud app.

Dave decided on 2026-12-30 who the other users are. They are colleagues at
Rice who already have access to the same Vertex project that Dave uses.
Section 1.1 explains how that answer narrows the design. Section 11 lists the
decisions that remain.

## 1. The question

Dave asked these questions on 2026-12-29.

1. Which architecture changes would let ACC run as a web app hosted on GCP?
2. How can other users sign in and work with multiple projects?
3. Which features must be removed or redesigned to make that deployment
   effective?
4. What benefits come from multiple users and cloud hosting?

This document answers each question. It proposes no code change. Every
proposal in it needs Dave's decision before anyone builds it.

### 1.1 The users: Rice colleagues who share one Vertex project

Dave decided this on 2026-12-30. The items below are the design's proposed
response to that decision. Where a later section describes a broader option,
this section wins.

1. **Sign-in gets simpler.** IAP admits one Google group of Rice accounts.
   ACC needs no sign-up page and no Identity Platform. IAP's internal-only
   setting requires ACC's GCP project to belong to Rice's Google Cloud
   organization. Dave must confirm that it can.
2. **ACC serves one organization.** The `organizations` table and
   organization-level roles are not needed. ACC needs users, administrators,
   and project members. The catalog and permission bundles can be shared from
   Stage 3.
3. **Claude billing stays where it is.** All model calls go to the shared
   Vertex project, which these colleagues can already use. Vertex sees the
   gateway's service identity instead of each person, so the gateway must
   record who made each call.
4. **Everyone shares one Vertex quota.** Many agents running at once could
   slow or block the other work in that project. The gateway therefore needs
   a limit on concurrent calls as well as a budget for each user.
5. **ACC gets its own GCP project.** The recommendation is to keep the
   cluster, the database, and the secrets out of the shared Vertex project.
   People with broad roles in that project could otherwise reach ACC's data.
   An administrator of the shared project must grant ACC's service identity
   permission to call Vertex there.
6. **Sandbox isolation stays.** Colleagues are trusted, but their agents read
   untrusted web pages, packages, and issues. A malicious page could steer an
   agent. gVisor, network policies, and separate disks therefore remain.
7. **Personal projects stay local.** The cloud app would run on Rice's
   infrastructure, and its administrators could read what it stores. The
   recommendation is that the cloud app holds only Rice work. Dave's personal
   projects and personal GitHub account stay in the local edition.
8. **Rice's tools matter early.** Bitbucket, Asana, and Salesforce support
   belongs in the first multi-user release if these colleagues rely on them.
9. **Separate projects come first.** Dave said on 2026-12-30 that colleagues
   mostly work on separate projects and may need to share projects later.
   Shared projects therefore stay in Stage 4, and Stage 4 waits until someone
   needs it. Stage 3 prepares for sharing in two ways:
   1. Access checks read a project members table from the start. In Stage 3,
      each project has exactly one member, its owner.
   2. Each pod and disk belongs to one user and one project, as section 4.3
      proposes. A second member then gets a new pod and disk, and the first
      member's files don't move.

## 2. Where ACC stands today

### 2.1 What ACC is

ACC is built through Phase 9. It is a Node 22 server with Fastify and
WebSockets, a React front end, and a SQLite database. Agents run through the
Claude Agent SDK. ACC's own Claude calls go to Vertex AI. The test suite has
86 Vitest files and 17 Playwright files.

Main spec section 2 states the founding assumptions. Dave is the only user.
The app runs locally and listens only on `127.0.0.1`. Main spec section 3
lists "access from other computers" and "more than one user" as non-goals.
This proposal reverses both non-goals.

### 2.2 The eight places where ACC assumes one user on one machine

The code depends on its single-user, single-machine setting in eight places.
Appendix A gives the file references for each one.

1. **The Docker socket.** ACC drives the host's Docker engine through its
   socket (`deploy/compose.yaml`, `src/server/runtime/docker.ts`). It builds
   images, starts containers, runs `docker exec` to start Claude, and runs
   `docker cp` to copy the Claude binary in. Main spec 6.5 says that socket
   access equals full control of the host.
2. **Host paths.** ACC bind-mounts the host's `~/workspace` at `/workspace`.
   It translates every path through `HOST_WORKSPACE_DIR`
   (`src/server/paths.ts`). Local folder projects, the indexer, and the git
   service read that mount.
3. **Shared login volumes.** All of Dave's containers share the
   `claude-code-config` and `gcloud-config` volumes. The Claude volume holds
   the conversation records of every project. Dave accepted that exposure on
   2026-12-22 because every container is his (main spec 10, item 3a).
4. **No sign-in to ACC itself.** ACC has no user accounts and no API
   authentication. It relies on the loopback address and on Host and Origin
   header checks (`src/server/security.ts`, `src/server/listen-host.ts`).
5. **Secrets in files and volumes.** GitHub logins live in per-account `gh`
   volumes. Bitbucket and Asana tokens live in JSON files in the data volume.
   The ntfy topic and token live in a file. The NAS SSH key lives in the
   `acc-ssh` volume. None of these is keyed by user.
6. **The outside-session hook.** A hook in Dave's Claude settings sends
   prompts from VS Code sessions to `127.0.0.1:4317` or
   `host.docker.internal:4317` with a shared secret (main spec 6.7, items 6
   to 15).
7. **In-process state.** One server process holds every running SDK
   conversation, every pending prompt, and every WebSocket subscriber in
   memory (`src/server/sessions/manager.ts`, `src/server/prompts/broker.ts`,
   `src/server/routes/ws.ts`). Seven background loops run on in-process
   timers. They cover indexing, the idle-container sweep, the auth monitor,
   sign-in reminders, the hook's stale-prompt check, the judge, and the
   trials advisor.
8. **One database with no owner column.** SQLite holds 32 tables across 15
   migrations. No table has a user or tenant column. The `settings` table has
   one global key space.

Each of these is a sound choice for one person on one computer. Each one
breaks, or becomes unsafe, when strangers share the system.

## 3. What changes when ACC moves to the cloud and gains users

### 3.1 New requirements

The move adds these requirements.

1. A person signs in before ACC shows anything.
2. A user sees only the projects, conversations, prompts, alerts, and
   findings that the user owns or that someone shared with the user.
3. One user's agent cannot read another user's files, tokens, or
   conversation records. This requirement extends ACC's existing rule that one
   project's agents can't read another project's files.
4. One user's agent cannot reach GCP resources, the database, or other
   sandboxes. Agents run arbitrary code, so ACC must treat every agent as
   hostile to every other user.
5. Each user's spending on Claude has a limit that the user or an
   administrator sets.
6. Each user connects that user's own GitHub, Bitbucket, and Asana accounts.
7. Deploying a new server version doesn't kill agent replies in progress.
8. The app keeps working when one server instance fails.

### 3.2 What stays the same

Most of ACC's product ideas carry over unchanged.

1. One sandbox per project still isolates agents.
2. A task still gets a branch and a worktree.
3. The "needs you" list still orders prompts by urgency, and Later still
   postpones them.
4. Permission prompts still carry the agent's description and ACC's own
   explanation (Phase 9).
5. The baseline deny list still blocks `gh pr merge` and pushes to a base
   branch.
6. Warning signs, the judge, proposed changes, agent suggestions, and trials
   still work as designed.
7. Phone push through ntfy still works.

## 4. Target architecture

### 4.1 The parts

```
 Browser (React, also installable as a phone web app)
     |  HTTPS + WebSocket
     v
 Google Cloud Load Balancer + Identity-Aware Proxy (sign-in)
     |
     v
 Control plane (Node, Fastify)  --- Cloud SQL for PostgreSQL
   several replicas, no agent      --- Memorystore (Redis) for events
   processes inside                --- Secret Manager for user tokens
     |                             --- Cloud Tasks / Scheduler for jobs
     |  Kubernetes API (scoped)
     v
 GKE Autopilot cluster
   |-- namespace per user
   |     |-- runner pod per (user, project), in a gVisor sandbox
   |     |     |-- project image (repo dev container or ACC template)
   |     |     |-- ACC runner process (holds the Agent SDK loop)
   |     |     |-- Persistent Disk with the clone and worktrees
   |     |-- trial Jobs, short-lived, no credentials
     |
     v
 Vertex AI (Claude), reached through an ACC model gateway
```

The design has two halves. The **control plane** is the web app, the API, the
database, and the scheduler. It holds no agent process. The **execution
plane** is the set of sandboxes in which agents run. The two halves talk over
an authenticated internal channel.

### 4.2 Control plane

1. The control plane is today's Fastify server with the Docker code replaced
   by a Kubernetes client. Its React front end stays the same.
2. It runs as several replicas in the same GKE cluster, in its own namespace.
   Cloud Run is a reasonable alternative. GKE keeps the internal channel to
   runners simple, because both halves share one private network.
3. A replica keeps no state that another replica needs. Sections 4.5 to 4.9
   move each kind of state out of process.
4. The control plane alone reads user secrets from Secret Manager. It mints
   short-lived tokens and hands them to a runner for one conversation.

### 4.3 Execution plane: where agents run

ACC needs a sandbox per project that can run for hours, keep files between
conversations, and stream input and output both ways. Three GCP options fit.

| Option | How it works | Assessment |
|---|---|---|
| A. A VM per user | Each user gets a Compute Engine VM that runs Docker. The control plane drives each VM's Docker engine. | This option reuses today's Docker code almost unchanged. It costs the most at idle, and a user's projects share one kernel. It suits Stage 2, with Dave as the only user. |
| **B. GKE pods in gVisor** | Each (user, project) pair gets a pod on GKE Autopilot. GKE Sandbox runs the pod under gVisor, which puts a second kernel between the agent and the node. A Persistent Disk keeps the files. | **Recommended for Stage 3 onward.** Pods start and stop per use, so idle cost is low. gVisor gives strong isolation between users. Kubernetes RBAC replaces the all-powerful Docker socket. |
| C. Cloud Run jobs | Each conversation runs as a Cloud Run job. | This option was rejected. A job has a time limit, keeps no disk between runs, and has no simple two-way stream for a live conversation. |

The rest of this document assumes option B, with option A as a stepping stone.

The pod granularity is one pod per user per project. Today one container
serves every task in a project. In a shared project, two users' sessions in
one container could read each other's worktrees, and each could read the
other's `GH_TOKEN` from the process table. A pod per user per project gives
each user a private clone. Teammates share work through the git remote, as
they would without ACC.

### 4.4 The runner: moving the SDK loop into the sandbox

Today the server runs each conversation's Agent SDK `query()` loop in its own
process. The SDK's `spawnClaudeCodeProcess` option then runs the Claude binary
through `docker exec -i` (main spec 6.6). This design ties every live
conversation to one server process. A server restart therefore interrupts
every reply in progress.

The proposal moves the SDK loop into a small **ACC runner** process inside
each pod.

1. The runner hosts `query()` and starts the Claude binary locally inside the
   pod. No `docker exec` is needed.
2. The runner opens an outbound, authenticated connection to the control
   plane. It streams SDK messages up and receives user messages, mode
   changes, model changes, and prompt answers.
3. The SDK's `canUseTool` callback runs in the runner. It sends the prompt to
   the control plane and waits for the answer. The `PreToolUse` baseline
   check also runs in the runner.
4. When the control plane restarts, the runner keeps the agent working. It
   buffers messages and replays them after it reconnects. Main spec 4.2 named
   the lost reply on restart as the cost of its chosen design. This change
   removes that cost.
5. An init container copies the runner and the matching Claude binary into
   the pod. This step mirrors today's `docker cp` of the Claude binary. A
   repo's own dev container image therefore stays unmodified.

Main spec 4.2 rejected "a service in every container" because every repo's
dev container would need an edit. That reason no longer applies. ACC builds
or wraps every image in the cloud, and the init container injects the runner
without touching the repo.

### 4.5 Data

1. **Relational data moves to Cloud SQL for PostgreSQL.** SQLite can't serve
   several replicas. Postgres full-text search replaces FTS5 for project
   search. Postgres row-level security enforces tenant scoping as a second
   check behind the application's own checks.
2. **Message bodies stay in the database at first.** The `messages` table
   will grow fastest. If it grows too large, old message bodies can move to
   Cloud Storage with a pointer left in the row.
3. **Project files live on a Persistent Disk per (user, project).** The disk
   holds the clone, the worktrees, and that user's Claude session records.
   The disk survives pod restarts. The git remote stays the durable copy of
   the code. A daily disk snapshot protects unpushed branches.
4. **Claude configuration becomes per user.** Each (user, project) disk holds
   its own `CLAUDE_CONFIG_DIR`. One user's conversation records are therefore
   never visible to another user's agent. This change also retires Dave's
   accepted exception about the shared `claude-code-config` volume (main spec
   10, item 3a).
5. **A user's personal instructions live in the database.** They replace the
   read-only bind mounts of Dave's global `CLAUDE.md` and
   `style-examples.md`. The runner writes them into the user's Claude config
   at session start.

### 4.6 Identity and access

1. **Sign-in.** Identity-Aware Proxy (IAP) in front of the load balancer
   signs users in with Google accounts. IAP passes a signed identity header
   to the control plane, and the control plane verifies it on every request
   and every WebSocket upgrade. If the users are outside Google Workspace,
   Identity Platform adds other sign-in methods.
2. **Users and roles.** A new `users` table holds each person. An
   `organizations` table and a `memberships` table hold teams and roles from
   Stage 4 on. The roles are owner, member, and viewer.
3. **Authorization in one place.** Every route resolves the caller and checks
   access to the project, conversation, or prompt it touches. The check lives
   in one Fastify hook and one data-access layer, so a new route can't forget
   it.
4. **Browser protections.** The Host and Origin checks in
   `src/server/security.ts` become an allow-list of ACC's public host name.
   State-changing routes add CSRF protection.
5. **Device tokens.** A user can create a personal access token for scripts
   and for the optional local bridge (section 6.4). ACC stores only a hash of
   each token.

### 4.7 Secrets and external accounts

Today's rule says that GitHub tokens are fetched per conversation and never
stored in SQLite. The cloud design keeps that rule and strengthens it.

1. **GitHub becomes a GitHub App.** A user installs ACC's GitHub App on the
   user's own account or organization and links the user's GitHub identity
   through OAuth. For each conversation, the control plane mints an
   installation token that expires within an hour and covers only the
   project's repo. The browser-terminal `gh auth login` flow and the per-account
   `gh` volumes go away.
2. **Commit identity comes from the user.** Commits carry the user's own name
   and email from the linked GitHub identity or from the user's settings.
3. **Bitbucket uses OAuth or a repository access token.** The control plane
   stores it in Secret Manager under the user's ID.
4. **Asana uses OAuth per user.** ACC still only reads Asana.
5. **ntfy settings become per user.** Each user keeps a private topic and
   token in Secret Manager.
6. **The private defaults file goes away.** Deployment settings come from the
   environment, and each user's values come from the user's settings.

### 4.8 Model access through Vertex

ACC already uses Vertex AI, so the cloud move keeps the same model provider.
The change is in how agents get credentials.

1. **No user signs in to gcloud.** Today each container needs a gcloud login
   that expires every 16 hours. In the cloud, a service identity reaches
   Vertex through Workload Identity. Sign-in reminders for Vertex therefore
   disappear.
2. **Agents hold no Google credentials.** An agent can run any command, so a
   credential inside the pod would let it call any API that the credential
   allows. The proposal routes every model call through an **ACC model
   gateway** in the control plane instead. The gateway adds the real
   credentials, counts tokens per user, and refuses calls past the user's
   budget. Claude Code supports a custom Vertex base URL for this kind of
   gateway. The builder must confirm the exact variables against the Claude
   Code version in use.
3. **Billing has two possible models.** Under the first model, all usage
   bills to one ACC project, and ACC enforces per-user budgets. Under the
   second model, each user or team names its own Vertex project and grants
   ACC's service identity access. Section 11 asks Dave to choose.

### 4.9 Real-time events across replicas

1. Today an in-memory event bus sends every event to every open browser.
2. In the cloud, a runner sends events to whichever replica it is connected
   to. That replica writes durable events to Postgres and publishes them on a
   Redis channel named for the conversation and the user.
3. Each replica subscribes only to the channels of its own connected users.
   A browser therefore receives only its own user's events, whichever
   replica serves it.
4. A prompt answer follows the reverse path. The control plane records the
   answer and publishes it on the runner's channel.

### 4.10 Background work

The seven in-process timers move to Cloud Scheduler and Cloud Tasks. Each job
runs once per schedule, on any replica, with a lease in Postgres so that two
replicas never run the same job.

1. The indexer runs when a project is added or changed, per project.
2. The idle sweep stops runner pods. Section 4.3 sets the idle policy.
3. The auth monitor checks only third-party tokens, such as Bitbucket and
   Asana, because Vertex no longer needs a sign-in.
4. The judge and the correction classifier run as queued tasks.
5. The trials advisor runs weekly per user or per team.
6. The hook's stale-prompt check runs only if the local bridge exists.
7. Sign-in reminders disappear for Vertex.

### 4.11 Network and sandbox security

This section matters most. A multi-user ACC runs code that strangers'
agents write. A single gap lets one user reach another.

1. Runner pods run under gVisor on a node pool that holds no control-plane
   pod.
2. Each user's pods live in that user's own namespace. A Kubernetes network
   policy blocks traffic between namespaces and from runner pods to the
   control plane's database, Redis, and internal services.
3. Runner pods can't reach the GCE metadata server. Their Kubernetes service
   account has no token mounted and no Google identity.
4. Runner pods reach the internet through a NAT gateway. Egress stays open by
   default, because agents need package registries and git hosts. An egress
   proxy can log destinations, and a team can restrict them.
5. Each pod has CPU, memory, and disk limits. Each user has a quota on
   running pods. These limits stop one user's runaway agent or crypto miner
   from starving others.
6. The control plane's Kubernetes role may create pods only in user
   namespaces, and only from ACC's approved pod template. It can't create
   privileged pods or mount host paths.
7. Every prompt answer, permission rule change, shared project, and secret
   access writes an audit event.

### 4.12 Environments and operations

1. Separate GCP projects hold development, staging, and production. They
   replace the daily and development instances on ports 4317 and 4318 (main
   spec 6.17).
2. Cloud Build builds the control plane image, the runner, and the project
   images. Artifact Registry stores them.
3. Repo dev container images are built in Cloud Build with the devcontainer
   CLI, then cached in Artifact Registry. This replaces both the VS Code
   build path and the devcontainer CLI path spike (main spec 6.5).
4. The runner image targets one CPU architecture. Today's image carries
   Claude binaries for x64 and arm64 because Dave's two computers differ. The
   cloud cluster can standardize on one.
5. Cloud Logging and Cloud Monitoring collect logs and metrics. Logs must
   never carry tokens, prompts, or tool input, which matches today's push
   rule.
6. Cloud SQL point-in-time recovery replaces the external `acc-data` volume
   as the backup of record.

## 5. Multi-user concepts and data model

### 5.1 New concepts

1. **User.** A person who signs in. A user owns projects, conversations,
   accounts, settings, and personal instructions.
2. **Organization.** A team that shares projects, a catalog, permission
   bundles, and a budget. A single user works in a personal organization.
3. **Membership.** A user's role in an organization.
4. **Project member.** A user who can see and work in a shared project.
5. **Recipient.** The user whom an alert or prompt targets. Today every alert
   targets Dave.

### 5.2 Who answers a prompt

A prompt goes to the user who started the conversation. In a team project,
the project's owner can also allow other members to answer prompts as backup.
When two people answer the same prompt, the first answer wins, and the second
person sees who answered.

### 5.3 Changes to the schema

1. New tables hold users, organizations, memberships, project members,
   personal access tokens, audit events, and per-user settings.
2. `projects` gains an owning organization and a creator.
3. `conversations` gains the user who started it. `prompts` gains the user
   who answered it.
4. `alerts` gains a recipient. Each user's "needs you" list filters on it.
5. `accounts` gains an owning user. A personal GitHub account is never shared
   with a team.
6. `catalog_items` and `permission_bundles` gain an owning organization.
7. `settings` splits into three scopes: deployment, organization, and user.
8. `usage_records` gains the user, so budgets and reports work per user.
9. Tables that hang off a project or a conversation, such as `messages`,
   `findings`, and `warning_signs`, inherit their scope through that parent.
   Row-level security still checks them directly.

## 6. Feature disposition

### 6.1 Summary table

Every current feature falls into one of four groups.

| Feature | Disposition | What happens |
|---|---|---|
| Projects added by git origin (Repo tab) | Keep | This becomes the main way to add a project. |
| New project from the form (New tab) | Keep, redesign | Projects live on the user's disk instead of in ACC's `projects/` folder. |
| Projects added from a local folder (Local tab) | Remove | The cloud can't see a user's computer. The local bridge can restore it. |
| NAS as a git remote | Remove | A home NAS is not reachable from GCP. A generic SSH remote with a deploy key could replace it. |
| Conversations, modes, models, slash commands | Keep | The runner hosts them instead of the server. |
| Permission prompts, explanations, baseline deny list | Keep | They run in the runner and the control plane. |
| Tasks, branches, worktrees | Keep | They live on the per-user disk. |
| Changed files, diffs, file tree | Keep, redesign | The control plane reads them through the runner, as volume projects already do (main spec 6.13, item 9a). |
| ACC containers from templates | Keep, redesign | Templates become runner images in Artifact Registry. |
| Repo dev containers | Redesign | Cloud Build builds them. Features that need Docker inside the container may not work under gVisor. |
| Capability check | Redesign | Most items go away, because ACC controls the mounts. The check keeps the architecture and tool items. |
| Idle container stop | Keep, redesign | Runner pods scale to zero. The disk stays. |
| Vertex sign-in alerts and reminders | Remove | Workload Identity and the model gateway replace them. |
| Browser terminal for sign-in | Redesign | GitHub moves to OAuth. The terminal remains for tools such as `sf`, limited to the project's owner and audited. |
| GitHub accounts in login volumes | Redesign | A GitHub App with per-conversation tokens replaces them. |
| Bitbucket and Asana accounts | Redesign | They use per-user OAuth and Secret Manager. |
| Outside-session hook | Remove, then optional | It can return through the local bridge with a personal access token. |
| Importing host conversations | Remove | The local bridge could upload them. |
| Continue in VS Code and Bring back | Redesign | Section 6.3 describes the options. |
| Catalog of plugins and bundles | Keep, redesign | The catalog becomes per organization. An organization's admin approves items. |
| Project settings and file previews | Keep | Previews still guard every change to a repo's files. |
| Warning signs, judge, Review page | Keep | Data from more users helps. Findings stay private to their project's members. |
| Proposed changes to global `CLAUDE.md` | Redesign | ACC now owns each user's personal instructions, so it can apply the change after a preview. |
| Agent suggestions and trials | Keep | Trials become Kubernetes Jobs. |
| Phone push through ntfy | Keep | Each user keeps a private topic. Web Push becomes possible. |
| First-run setup | Redesign | Docker and host-path checks go away. Setup becomes account linking. |
| Daily and development instances | Remove | Separate GCP environments replace them. |
| Settings, About page | Keep, redesign | Settings split into deployment, organization, and user scopes. |
| Viewing, converting, and printing files | Keep as unbuilt | Nothing changes. They still wait for Dave to ask. |

### 6.2 Local folder projects and the NAS

Main spec 6.2 already moved ACC toward git-origin projects. Dave decided on
2026-12-23 that a cloned project lives in its own volume and that ACC needs no
access to `~/workspace`. The cloud design completes that move. A project
always starts from a git remote or from the New form.

The NAS remote can't work from GCP without a VPN into Dave's home network.
The proposal drops it. A generic "SSH git remote" choice could replace it.
That choice would use a deploy key that ACC generates and stores in Secret
Manager.

### 6.3 Continue in VS Code

Today ACC opens VS Code inside the same container through a `vscode://`
link. The cloud has three options.

1. **Cloud Workstations.** ACC opens a browser-based VS Code that attaches to
   the user's project disk. The user can then run `claude --resume` there.
   This option keeps the feature but adds cost and complexity.
2. **VS Code Remote Tunnels.** The runner starts a tunnel, and the user's own
   VS Code connects to the pod. This option keeps the user's own editor. The
   tunnel needs a GitHub or Microsoft sign-in, and it opens a new path into
   the sandbox.
3. **Hand off through git.** ACC pushes the task branch after the user
   confirms, and it offers the session record for download. The user
   continues locally. This option is simple, but the resumed session can't
   come back.

The recommendation is option 3 for Stage 2 and option 1 when a team asks for
it.

### 6.4 The local bridge (optional, Stage 5)

Some removed features have value for users who still work on their own
computers. A **local bridge** could restore them. The bridge works like a
self-hosted CI runner.

1. A user installs a small program on the user's own computer and signs it
   in with a personal access token.
2. The program connects out to ACC. ACC never connects in.
3. The program can register local folders as projects. Their runners run in
   Docker on the user's computer, as today's ACC containers do.
4. The program can forward outside-session prompts from the user's VS Code
   sessions. The hook's existing safety rule still applies. A fault exits
   with code 0 and no output.

The bridge keeps today's local strengths without exposing the cloud to the
user's machine.

## 7. The rules that code must enforce, revisited

The project's CLAUDE.md lists seven rules. Each rule changes as follows.

1. **Isolation between projects** becomes isolation between projects and
   between users. gVisor pods, per-user namespaces, per-user disks, and
   network policies enforce it.
2. **No edit outside `projects/` without a preview** becomes "no edit to a
   user's repo, settings, or instructions without that user's confirmed
   preview."
3. **No `gh pr merge` and no push to a base branch** stays unchanged. The
   GitHub App's permissions can also leave out merge rights.
4. **The hook exits with code 0 on any fault** applies only to the local
   bridge.
5. **The app listens only on `127.0.0.1`** becomes "the app is reachable only
   through IAP over HTTPS." Runner pods accept no inbound connection.
6. **Tokens are fetched per conversation and never stored in SQLite** stays.
   Tokens live in Secret Manager. Installation tokens expire within an hour.
7. **ACC never writes to Asana** stays unchanged.

Dave accepted three security exceptions because he was the only user. The
cloud design must remove all three.

1. The shared `claude-code-config` volume goes away. Section 4.5 explains
   how.
2. The repo dev container that holds both GitHub accounts goes away, because
   ACC mounts no `gh` volume.
3. The hook secret that any container could read goes away, because personal
   access tokens replace it.

## 8. Benefits

### 8.1 Benefits of hosting in the cloud

1. **Expired Google sign-ins stop killing agents.** Main spec 6.8 reports
   that an expired Google sign-in caused 82 of 86 killed turns in one week.
   One missed sign-in left ten sessions dead for 8.4 hours. Workload Identity
   removes that failure. This gain serves Dave's top priority, which is less
   of his time per task.
2. **Dave can work from anywhere.** He can answer a prompt from his phone in
   the full app, not only read a push.
3. **Agents keep working while Dave's computer sleeps.** Docker Desktop no
   longer needs to run.
4. **One database serves both of Dave's computers.** Main spec 6.17 says that
   the desktop and the MacBook share no data today. The cloud removes that
   split.
5. **Server updates stop interrupting replies.** The runner design keeps
   agents working through a control-plane deploy.
6. **Parallel work scales.** Many tasks and trials can run at once without
   competing for one laptop's CPU and memory.
7. **Operations get simpler for Dave.** Managed backups, logs, and monitoring
   replace the compose file, the external volumes, and the smoke test.
8. **The arm64 and x64 split goes away.** The cluster standardizes on one
   architecture.
9. **Webhooks become possible.** A public endpoint can receive GitHub and
   Asana webhooks. A labeled issue could start a task, and a pull request
   review comment could wake its task's agent.

### 8.2 Benefits of multiple users

1. **A shared, reviewed catalog saves work.** One person vets a plugin, a
   skill, or a permission bundle, and the whole team uses it.
2. **The improvement loop learns faster.** The Review page says "too few
   conversations to tell" until each side has 10 conversations (main spec
   6.19, item 21). More users reach that threshold sooner. The advisor sees
   more helper calls, so its agent suggestions carry stronger evidence.
3. **Good agents spread.** An agent that passes a trial for one person can
   join the organization's catalog for everyone.
4. **Teammates can back each other up.** A teammate can answer a prompt when
   its owner is away. Work can pass from one person to another inside the
   same project.
5. **Cost becomes visible per person and per project.** The usage records
   already capture tokens and cost. With a user column, a team lead sees
   spend by person, project, and model.
6. **Team rules reach everyone.** An ACC project rule applies to every
   member's sessions in that project.
7. **Security improves for Dave too.** Removing the three accepted exceptions
   makes Dave's own projects safer.

## 9. Costs, risks, and trade-offs

1. **Running cost rises.** Cloud SQL, the load balancer, Redis, the cluster's
   control plane, and disks cost money even when idle. Claude tokens will
   still dominate the bill for active users. The builder should price the
   design in the GCP pricing calculator before Stage 2.
2. **Hosting other people's agents is a security responsibility.** A
   sandbox escape or a policy gap would expose one user's code or tokens to
   another user. Stage 3 needs an independent security review before
   colleagues use it.
3. **Data leaves people's computers.** Today code stays on Dave's machine,
   apart from what goes to Vertex. In the cloud, code and conversations live
   in GCP. Rice's data policies likely apply, because the users do Rice
   work. Dave should check them before Stage 2, because Stage 2 already
   stores his work there.
4. **Rice must approve the hosting.** ACC would be an internal tool, so the
   concern about offering Claude to outsiders mostly goes away. Dave still
   needs approval from whoever owns the shared Vertex project and from the
   Rice staff who review security for hosted services.
5. **Some local workflows disappear.** Users who rely on local folders, VS
   Code handoff, or outside-session answers lose them until the local bridge
   exists.
6. **The change is large.** The Docker layer, the database layer, the
   session manager, the account system, and the security layer all change.
   About 36 of the 86 Vitest files test Docker, host paths, volumes, local
   accounts, the hook, or the terminal. They need cloud equivalents.
7. **Two editions may cost double.** If ACC keeps a local edition alongside
   the cloud edition, every feature must work in both. Section 11 asks Dave
   to choose.
8. **Latency rises slightly.** Each prompt answer crosses the internet. The
   browser terminal adds a round trip per keystroke.

## 10. Evolution plan

Each stage ends with a working app and a set of checks. A stage starts only
after Dave approves it.

### Stage 1: Build seams inside the local app

This stage changes the local app's internals. Dave sees no change.

1. A `Runtime` interface hides Docker behind start, stop, exec, and file
   operations. Today's Docker code becomes its first implementation.
2. The runner protocol from section 4.4 runs locally. The runner runs inside
   each ACC container and connects back to the local server.
3. A data-access layer hides SQLite behind queries that also work on
   Postgres.
4. A `SecretStore` interface hides today's token files and volumes.
5. A job scheduler interface replaces the seven direct timers.
6. Every table gains its owner columns. One built-in user, Dave, owns every
   row.
7. An authentication hook runs on every route. Its local version always
   returns Dave.

Done when:

1. The whole test suite passes.
2. Dave's daily instance runs a week with no visible change.
3. Restarting the local server doesn't interrupt a reply in progress.

### Stage 2: ACC on GCP for Dave alone

1. One GKE Autopilot cluster runs the control plane and runner pods.
2. Cloud SQL, Memorystore, Secret Manager, and IAP are in place. IAP admits
   only Dave.
3. The GitHub App replaces the `gh` volumes.
4. Vertex runs through Workload Identity and the model gateway.
5. Only Repo and New projects exist.
6. ntfy push works with Dave's existing topic.

Done when:

1. Dave runs a real task from his phone, from start to a pushed branch.
2. A test proves that an agent can't reach the metadata server, Cloud SQL,
   or Redis.
3. A control-plane deploy during a reply doesn't stop the reply.
4. A full day passes with no Vertex sign-in alert.

### Stage 3: Invited users with separate projects

1. IAP admits one Google group of Rice colleagues.
2. Every route enforces tenant scope, and Postgres row-level security backs
   it up.
3. Each user gets a namespace, network policies, quotas, and a budget.
4. Each user links that user's own GitHub, Bitbucket, Asana, and ntfy
   accounts.
5. Audit events record sensitive actions.
6. A reviewer who did not build ACC tests the isolation.

Done when:

1. A test user can't see another user's projects through the API, the
   WebSocket, search, or the Review page.
2. A test agent can't read another user's disk, tokens, or session records.
3. A user who reaches the budget gets a clear refusal, and other users keep
   working.
4. That reviewer finds no high-severity issue that is still open.

### Stage 4: Shared projects, when someone needs them

1. A project's owner can add members and give each one a role.
2. A project can have members. Each member gets a private pod and disk for
   that project.
3. A project's rules and findings are visible to all of its members. The
   catalog and permission bundles are already shared from Stage 3.
4. Backup answerers can answer prompts.
5. Usage reports show spend by person and project.

Done when:

1. Two members work on one project at once without seeing each other's
   tokens.
2. A rule that one member applies reaches the other member's next session.
3. A backup answerer answers a prompt, and the agent continues.

### Stage 5 (optional): The local bridge

1. The bridge program connects a user's computer to ACC.
2. Local folder projects return for that user.
3. Outside-session prompts from the user's VS Code reach ACC.

Done when:

1. A prompt from a VS Code session on Dave's desktop appears in the cloud app,
   and his answer closes the dialog.
2. Stopping the bridge leaves the VS Code dialog open and unchanged.

## 11. Decisions for Dave

Each decision has a recommendation. Dave's answer changes what gets built.

1. **Who are the other users?** Decided. Dave said on 2026-12-30 that they
   are Rice colleagues who have access to the same Vertex project.
2. **Who pays for Claude?** The recommendation is the shared Vertex project,
   with a budget and a concurrency limit for each user. The owner of that
   project must agree.
3. **Does a local edition continue?** The recommendation is yes, because
   Dave's personal projects should not move to Rice's infrastructure. The
   cost is that one codebase must support a local mode and a cloud mode.
4. **Which execution option does Stage 2 use?** The options are a VM per
   user (option A) or GKE pods from the start (option B). The recommendation
   is option B from the start, because Stage 3 needs it anyway and option A
   would be thrown away.
5. **How long does an idle disk live?** The recommendation is that a runner
   pod stops after 30 minutes idle, which matches today's rule, and that a
   disk lives 30 days after its last use. ACC warns the user before it
   deletes a disk with unpushed branches.
6. **Which VS Code handoff option does ACC offer?** The recommendation is the
   git handoff first (section 6.3, option 3).
7. **Is the NAS remote dropped or replaced by a generic SSH remote?** The
   recommendation is a generic SSH remote, built only when someone asks.
8. **Is the agent's internet access open or restricted?** The
   recommendation is open egress with destination logging, and an
   organization setting to restrict it.
9. **Does a team project allow backup answerers?** The recommendation is yes,
   off by default, turned on by the project's owner.

## 12. Summary

ACC can become a multi-user web app on GCP. Its product ideas survive the
move. Agents still run in an isolated sandbox per project. Users still answer
every prompt in one place, and each permission request still explains
itself. ACC still measures agents and proposes ways to improve them.

The foundation must change. A Kubernetes sandbox per user and project
replaces the Docker socket. A runner inside each sandbox replaces the server's
direct control of Claude. Postgres, Redis, Secret Manager, and IAP replace
SQLite, in-memory state, token files, and the loopback address.

Five features tied to Dave's own machine leave the cloud app.

1. Local folder projects leave.
2. The NAS remote leaves.
3. Answers to outside sessions leave.
4. The import of host conversations leaves.
5. The direct VS Code handoff leaves.

A later local bridge can bring most of them back for users who want them.

The gains are concrete. Agents stop dying when a Google sign-in expires.
Dave works from any device against one database. Agents keep running when his
computer sleeps. Teams share a reviewed catalog, back each other up on
prompts, and give the improvement loop more data.

The work proceeds in five stages. Stage 1 can start inside the local app with
no visible change, and it makes every later stage cheaper. Before Stage 2
begins, Dave needs Rice's approval for the hosting and for the shared use of
the Vertex project.

## Appendix A: Single-user coupling in the code

These references come from a read of the code on 2026-12-29.

1. **Docker socket and CLI.**
   1. `deploy/compose.yaml` bind-mounts `/var/run/docker.sock` into the app
      container.
   2. `src/server/runtime/docker.ts` wraps the Docker CLI.
   3. `src/server/sessions/docker.ts` and `src/server/sessions/spawn.ts` start
      Claude with `docker exec`.
   4. `src/server/sessions/binary.ts` copies the Claude binary into each
      container.
   5. `src/server/terminal/engine.ts` opens TTY sessions over the Docker
      Unix socket.
2. **Host paths.**
   1. `src/server/paths.ts` translates paths through `HOST_WORKSPACE_DIR`.
   2. `src/server/config.ts` sets the host conversation records folder,
      `/host/claude-projects`.
   3. `src/server/history/listing.ts` reads host conversation records.
3. **Credentials.**
   1. `src/server/accounts/gh-volumes.ts` manages per-account GitHub volumes.
   2. `src/server/accounts/token-file.ts` keeps Bitbucket and Asana tokens in
      JSON files in the data folder.
   3. `src/server/push/store.ts` keeps the ntfy settings in a file.
   4. `src/server/creation/nas.ts` uses the SSH key in the `acc-ssh` volume.
   5. `src/server/settings.ts` reads the private defaults file.
4. **Local-only access.**
   1. `src/server/security.ts` allows only loopback Host and Origin headers,
      plus `host.docker.internal` for hook routes with a valid secret.
   2. `src/server/listen-host.ts` refuses to start unless the port is
      published only on the host's loopback address.
5. **The outside-session hook.**
   1. `src/server/hook/install.ts` writes the hook into the shared Claude
      config.
   2. `src/server/hook/service.ts` holds the shared secret and the
      stale-prompt timer.
6. **In-process state.**
   1. `src/server/sessions/manager.ts` holds every running conversation.
   2. `src/server/prompts/broker.ts` holds every pending prompt in a map.
   3. `src/server/routes/ws.ts` sends every event to every open browser.
   4. Timers run in `src/server/indexing/indexer.ts`,
      `src/server/runtime/manager.ts`, `src/server/auth/reminders.ts`,
      `src/server/hook/service.ts`, `src/server/review/service.ts`,
      `src/server/trials/index.ts`, and `src/server/history/service.ts`.
7. **Database.**
   1. `src/server/db/index.ts` opens SQLite in WAL mode and runs the
      migrations.
   2. `src/server/db/migrations/` holds 15 migrations that create 32 tables.
      No table has a user column.

## Appendix B: GCP services in this design

| Need | GCP service | Replaces |
|---|---|---|
| Sign-in | Identity-Aware Proxy, optionally Identity Platform | The loopback address and header checks |
| Web entry point | External HTTPS Load Balancer, Cloud Armor | Port 4317 on `127.0.0.1` |
| Control plane | GKE Autopilot, or Cloud Run as an alternative | The `acc-daily` compose service |
| Agent sandboxes | GKE Autopilot with GKE Sandbox (gVisor) | ACC containers through the Docker socket |
| Project files | Persistent Disk per (user, project) | Docker volumes and the `/workspace` bind mount |
| Database | Cloud SQL for PostgreSQL | SQLite in the `acc-data` volume |
| Search | Postgres full-text search | SQLite FTS5 |
| Live events | Memorystore for Redis | The in-memory event bus |
| Scheduled and queued work | Cloud Scheduler, Cloud Tasks | In-process timers |
| Secrets | Secret Manager | Token files and login volumes |
| Model access | Vertex AI through Workload Identity and an ACC gateway | gcloud logins in `gcloud-config` |
| Image builds | Cloud Build, Artifact Registry | `docker build` and VS Code builds |
| Logs and metrics | Cloud Logging, Cloud Monitoring | Container logs on Dave's machine |
| Backups | Cloud SQL backups, disk snapshots | External volumes |
