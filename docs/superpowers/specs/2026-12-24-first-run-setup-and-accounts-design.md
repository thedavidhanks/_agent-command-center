# Agent Command Center: First-Run Setup and Accounts (Phase 8)

Status: approved by Dave on 2026-12-25. Written on 2026-12-24.

This spec adds Phase 8 to ACC. It builds on the main design in
[2026-12-22-agent-command-center-design.md](2026-12-22-agent-command-center-design.md),
which this spec calls "the main spec". The main spec stays the source of
truth for everything that this spec does not change. Section 9 lists the
parts of the main spec that this spec replaces.

## 1. Intent

A new ACC instance starts with placeholder values. Dave can add a project
before the model provider, the Docker connection, or any git account works,
and the add then fails or makes a project that can't run. Phase 8 fixes this
in two ways.

1. A setup screen takes over the web page on a new instance. It walks Dave
   through the required values first and the optional values second. It
   stays up until a project can be added without failing.
2. GitHub, Bitbucket, NAS, and Asana accounts stop being a fixed "personal"
   and "work" pair. Dave can start with one account of each kind and add
   more. Each account can have an optional label. Each project then names
   one version-control account and, optionally, one Asana account.

## 2. Dave's decisions

Dave made these decisions on 2026-12-24 while this spec was written.

1. Phase 8 gets its own spec, this file, rather than edits to the main spec.
2. The agent that builds Phase 8 reports to Dave through ntfy, as section 8
   describes. This is a rule for the build, not a feature of ACC.
3. The required setup steps are the model provider with a working sign-in,
   at least one version-control account (GitHub, Bitbucket, or the local
   NAS), and the first project with the model that will work on it. An
   existing project may already name its model, and setup then uses that.
4. The private defaults file (`ACC_PRIVATE_DEFAULTS`) stays. Its values
   pre-fill the setup fields, and Dave confirms each one.
5. ACC finds the host workspace path and checks Docker by itself, as an
   automatic first step. Dave types nothing for this step.
6. The order is: required steps, then optional steps, then the first
   project.
7. The first-project step can be skipped. Setup is complete once every
   required check passes.
8. GitHub, Bitbucket, the NAS, and Asana all use the same account model:
   any number of accounts, an optional label on each, and one account
   chosen per project.
9. When the build agent asks Dave a question and has no reply yet, it goes
   on with a stated default and records that call (section 8.5).
10. The build agent's ntfy topic is the `NFTY_CHANNEL` value in the repo
     root's git-ignored `.env` file.
11. Dave decided on 2026-12-25 (Q1) that each NAS account's SSH key lives in
    its own folder inside ACC's existing SSH volume. Only ACC's own server
    uses the key, and it can't read a volume that it doesn't mount.
12. Dave decided on 2026-12-25 (Q2) that any project can choose the
    Salesforce add-on. The add-on stays off unless Dave picks it. This
    replaces the main spec's limit to work projects.
13. Dave decided on 2026-12-25 (Q3) that a project whose remote is not on
    GitHub, Bitbucket, or a known NAS can use any version-control account or
    none, like a folder with no remote. The migration keeps such a project's
    old account.
14. Dave decided on 2026-12-25, in his R1 review, that the clone URL picks
    the version-control account when he adds a project by git origin. For
    example, `https://github.com/<login>/<repo>` picks the GitHub account
    with that login. ACC picks it as soon as Dave types the URL. The owner
    map still wins (section 5.5), and Dave can pick another account
    afterwards. When no account matches the owner, the form says so and
    fills in that login for a new account.
15. Dave decided on 2026-12-26 that the New project form has no Remote
    choice. The version-control account that Dave picks decides where ACC
    creates the origin. A GitHub account gets a private repo under its
    login, a Bitbucket account a private repo in its workspace, and a NAS
    account a bare repo on its NAS. The form lists every version-control
    account, grouped by kind, and offers no "None".
16. Dave decided on 2026-12-27 that he can clone a private repo of his own
    account from any address that GitHub or Bitbucket prints. ACC holds a
    token for those hosts and no SSH key. It therefore turns an SSH address
    into the https URL of the same repo, and the preview says so. This
    includes the mixed form `ssh://ssh.bitbucket.org:<workspace>/<repo>.git`.
    The clone keeps the https URL as its origin, so the project's agents
    sign in the same way.
17. Dave decided on 2026-12-27 that the Git origin tab asks for the
    version-control account first, or "None". With an account, Dave then
    picks one of its repos from a list or pastes a URL. With "None", he can
    only paste a URL. The list shows the account's own space: the repos that
    a GitHub login owns, or the repos of a Bitbucket account's workspace.
    Dave pastes the URL of a repo anywhere else.
18. Dave decided on 2026-12-27 that the clone preview checks that the chosen
    account can read the repo. A refusal is a problem that stops the clone
    before ACC creates anything. This replaces the earlier rule that the
    clone preview contacts nothing.

## 3. Concepts

1. **Readiness.** Readiness is a live, server-side answer to the question
   "would adding a project succeed right now?" It consists of the required
   checks in section 4.3. Each check is pass, fail, or not yet checked. A
   check that fails comes with a reason and a fix written for Dave.
2. **Setup complete.** A flag stored in the settings table. It turns true
   the first time every required check passes and Dave leaves the setup
   screen, whether he adds the first project or skips that step.
3. **Account.** A saved sign-in to one service. An account has a kind:
   `github`, `bitbucket`, `nas`, or `asana`. The first three kinds are
   version-control accounts.
4. **Label.** Optional free text on an account, such as "Work", "Personal",
   or "Volunteer". ACC gives a label no meaning. It only shows the label.
5. **Display name.** The label when an account has one. Otherwise, the
   account's own identifier: the GitHub login, the Bitbucket username, the
   NAS `user@host`, or the Asana workspace name. A page shows the kind next
   to the display name wherever the kind isn't clear from context, as in
   "Volunteer (GitHub)".

## 4. The setup screen

### 4.1 When it shows

1. The web app asks the server for setup status on load. The route returns
   the setup-complete flag and the result of each readiness check. It never
   returns a secret.
2. While setup is not complete, every page route shows the setup screen.
   The only exceptions are the browser terminal that a setup step opens
   (main spec section 6.8) and the Settings page sections that a setup step
   links to.
3. The server enforces the same rule. While readiness fails, the routes
   that add, create, or import a project answer 409 with the failing
   checks. The setup screen is a convenience, and the server is the guard.
4. After setup is complete, a required check can fail later, for example
   when Dave removes his only version-control account or the Google sign-in
   expires. ACC then does not bring back the setup screen. It shows a
   "Setup needs attention" banner on every page. The banner names the
   failing check and links to its step. Adding a project stays blocked
   until the check passes again. Existing projects keep working as far as
   the failing check allows.
5. Settings gets a "Run setup again" link that opens the setup screen at any
   time. Running it again never deletes or resets a saved value.

### 4.2 Layout

1. The screen is a stepped flow with a progress list on the left. It shows
   the steps from section 4.3 in order: required steps first, then optional
   steps, then the first project. Each step shows its status: done, needs
   you, failed, or skipped.
2. Dave can go back to any finished step. He can't move past a required
   step until its check passes.
3. A field pre-filled from the private defaults file is marked "From your
   private defaults file". Dave confirms it with Save or changes it first.
   A pre-filled value is not saved until Dave confirms it.
4. A field still holding a ship-time placeholder, such as
   `your-gcp-project`, counts as empty. It never passes a check.
   The step shows only what its current stage needs. Dave decided this on
   2026-12-26. An account that still needs a sign-in or a trusted host key
   has no Check now, and it does not count as failed. Copying ACC's shared
   login is offered only when that login holds the account. Adding another
   account of the kind waits until this one is set up.
5. The front end is designed with the `impeccable` skill (main spec section
   6.16). It reuses the existing form parts, the placeholder tag, and the
   spacing tokens from the Settings and Add project pages.

### 4.3 Steps

**Step 0. System (required, automatic).** ACC runs these checks as soon as
the screen opens. Dave enters nothing. Each failure names its fix.

1. Docker: ACC can reach the Docker socket and run `docker version`.
2. Host workspace path: ACC finds the host path of `/workspace` in this
   order:
   1. The `HOST_WORKSPACE_DIR` environment variable, when it is set.
   2. Otherwise, ACC runs `docker inspect` on its own container and reads
      the `Source` of the mount whose `Destination` is `/workspace`. ACC
      finds its own container through the hostname, which Docker sets to
      the container ID, unless Compose overrides it. The builder confirms
      the lookup on both the dev and daily instances.
   ACC stores the detected value in settings and uses it in the path
   translator (main spec section 6.5) in place of the unset variable. The
   step then proves the path: it starts a short-lived container with no
   network that bind-mounts the translated path read-only, and checks that
   a known file exists in it. This proof works the same way on Windows and
   on macOS, so it needs no host-specific code.
3. Workspace mount: `/workspace` exists in ACC's container and ACC can read
   it.
4. Claude binaries: the Linux Claude binaries that ACC copies into
   containers (main spec architecture item 3) exist for both x64 and arm64.

**Step 1. Model provider (required).**

1. Fields: the Vertex project ID and the region. The region defaults to
   `global`. These are the default provider's values from main spec section
   6.14, item 2, and they are saved in the same settings.
2. Google sign-in: ACC checks the sign-in that the runtimes use, the same
   way the auth monitor does (main spec section 6.8). When it fails, the step
   offers the browser terminal to sign in.
3. The check makes one real, small model call to the default model through
   the saved provider. It passes only when that call returns. The step
   shows the model ID it called.

**Step 2. Version control (required).** Dave adds at least one
version-control account. The step offers three tabs: GitHub, Bitbucket, and
NAS. Section 5.3 describes each kind's fields and checks. Every account form
has the optional label field. The step passes once one account of any of the
three kinds passes its check.

**Step 3. Optional settings.** Each item has Skip and Save. Skipping leaves
the item for the Settings page.

1. More version-control accounts, of any kind.
2. Asana accounts (section 5.3).
3. Phone alerts: the ntfy server, topic, and token (main spec section 6.9,
   items 13 to 18). This is ACC's own phone push. It has nothing to do with
   the build agent's topic in section 8.
4. The owner map: which GitHub or Bitbucket owner suggests which account
   when Dave adds a project (section 5.5).

**Step 4. First project (optional).** The step offers the three ways to
add a project that ACC already has: a new project (main spec section 6.11),
a git origin, or a local folder (main spec section 6.2). It embeds the
existing Add project and New project flows rather than copying them. Those
flows gain an account picker (section 5.4) and keep their model provider
choice (main spec section 6.14). For an existing folder whose dev container
or Claude settings already name a provider, the flow shows the detected
provider and chooses "the project's own setup", as it does today. The step's
"Later" button finishes setup without a project. Either way, Dave lands on
the home page.

## 5. Accounts

### 5.1 Storage

1. A new `accounts` table holds every account. Its columns are:
   1. `id`: a stable short ID that ACC generates. Volume names use it.
   2. `kind`: `github`, `bitbucket`, `nas`, or `asana`.
   3. `label`: text or null, trimmed, at most 40 characters. Two accounts of
      the same kind can't share a label. The comparison ignores case.
   4. `identifier`: the GitHub login, the Bitbucket username, the NAS
      `user@host:port`, or the Asana workspace GID.
   5. `commit_name` and `commit_email`: the git identity for a
      version-control account. Asana accounts leave these null.
   6. Kind-specific settings that are not secret, such as the NAS base path
      and the Asana workspace name, in a JSON column.
   7. `last_check_at` and `last_check_result`.
   8. `created_at`.
2. Secrets never go into SQLite (CLAUDE.md rule 6 and main spec section 10).
   Each kind keeps its secrets outside the database:
   1. GitHub: each account has its own gh config volume, named
      `acc-gh-<id>`. That volume holds only that account's login. The fill
      process in main spec section 6.10, item 1a, still applies, with an
      account ID in place of "personal" or "work".
   2. Bitbucket: each account has its own credential volume, named
      `acc-bitbucket-<id>`. It holds a git credential store with that
      account's API token.
   3. NAS: each account has its own SSH key in the folder `acc-nas-<id>/`
      inside ACC's SSH volume (section 2, item 11). No project container
      mounts it.
   4. Asana: the token file in the data volume (main spec section 6.10,
      item 9) becomes version 2, keyed by account ID.
3. A route never returns a token. A route may say whether a secret is
   configured, and when it was last checked.

### 5.2 Rules

1. Isolation stays as CLAUDE.md rule 1 requires. An ACC container mounts at
   most one version-control account's volume: its project's account. It
   never mounts the volume of another account.
2. Dave can rename or clear a label at any time. A label change touches no
   volume and no project.
3. Dave can't remove an account while a project uses it. Section 10, item
   13, says which volumes a removal keeps. The refusal lists
   those projects. After he moves them to another account or to none, the
   removal deletes the account's row and, after a preview that Dave
   confirms, its volume or its entry in the token file.
4. Two GitHub accounts can't name the same login. Two Bitbucket accounts
   can't name the same username. Two NAS accounts can't name the same
   `user@host:port`. The existing refusal in main spec section 12, item
   117, becomes this general rule: a volume never holds more than one
   login.

### 5.3 Fields and checks for each kind

1. **GitHub.** Fields: login, commit name, commit email, label. ACC fills
   the account's volume from the shared `gh-config` volume, or Dave signs in
   through the browser terminal, as main spec section 6.10, item 1a, says.
   Check: in a short-lived container that mounts only this account's
   volume, `gh auth status` reports the login.
2. **Bitbucket.** Fields: username, API token, commit name, commit email,
   label. Check: an authenticated call to the Bitbucket API that returns
   the username.
3. **NAS.** Fields: host, user, port, base path, credential, commit name,
   commit email, label. Check: a connection to the host, which then lists
   the base path. This is the same check that Settings runs today, per
   account.
4. **Asana.** Fields: token, label, workspace. After the token passes its
   check, ACC lists the token's workspaces and Dave picks one. Check: the
   Asana "me" call succeeds and the chosen workspace is in the list. ACC
   still only reads Asana (CLAUDE.md rule 7).

### 5.4 Projects and accounts

1. The projects table replaces `account` (`personal`, `work`, or `none`)
   with two nullable foreign keys: `vc_account_id` and `asana_account_id`.
   Null means none.
2. The version-control account's kind must match the project's remote: a
   GitHub origin needs a GitHub account, a Bitbucket origin a Bitbucket
   account, and a NAS remote a NAS account. A folder with no remote, or with
   a remote on any other host (section 2, item 13), can use any
   version-control account or none. The server refuses a mismatch.
3. When a conversation starts, ACC fetches the token from the project's
   account and sets the commit identity from that account (main spec
   section 6.10, item 3). A project with no account gets no token and no
   identity override.
4. The Add project, New project, and Project settings pages show a
   "Version control account" picker and an "Asana account" picker. Each
   lists the accounts of the matching kind by display name, plus "None".
   The picker that matches the project's remote suggests an account from
   the owner map. Its "Add account" choice opens the account form inline.
   On the New project page the picker differs (section 2, item 15). It lists
   every version-control account, grouped by kind, and has no "None". The
   picked account's kind decides the remote, so the form has no Remote
   choice and the server reads the remote from the account.
   On the Git origin tab the picker comes first (section 2, item 17). An
   account that Dave picks there stays when he then pastes a URL, unless the
   URL needs an account of another kind.
5. The Bitbucket work identity that main spec section 6.10, item 5, fixes
   for every Bitbucket repo is replaced by each Bitbucket account's own
   commit identity.

### 5.5 Owner map

The `accounts.ownerMap` setting maps a GitHub or Bitbucket owner to an
account ID instead of to "personal" or "work". The private defaults file's
`ownerMap` keeps its current shape. At load, ACC resolves each value against
the accounts' labels, ignoring case, and drops any value that matches no
account.

### 5.6 Migration of an existing instance

Dave's daily instance already holds data. The migration keeps it working
with no manual step.

1. Each configured GitHub identity becomes a GitHub account. The personal
   identity gets the label "Personal" and the work identity gets "Work".
   Each account row records its existing volume name, `gh-config-personal`
   or `gh-config-work`, so ACC copies no data and renames no volume. A new
   account uses the `acc-gh-<id>` name.
2. A configured Bitbucket token becomes a Bitbucket account labeled "Work",
   with the work commit identity. Its row records the existing
   `bitbucket-config` volume.
3. Configured NAS settings become a NAS account with no label.
4. Each Asana token becomes an Asana account labeled "Personal" or "Work".
   The token file moves to version 2.
5. Each project's `personal` or `work` value becomes the matching account's
   ID. ACC refuses to start, and changes nothing, when a project uses an
   account that has no identity configured (section 10, item 14). A project
   gets an account that fits its remote.
6. An instance that has a project and at least one account after the
   migration gets setup complete set to true, so the daily instance never
   sees the setup screen.
7. A placeholder identity, such as `your-personal-login`, never becomes an
   account.
8. The migration runs in one SQLite transaction. The token file move writes
   a temp file and then renames it, as the token store already does.

### 5.7 Private defaults file

1. The file gains an optional `accounts` list. Each entry has a kind, an
   optional label, and that kind's non-secret fields. Setup shows each entry
   as a pre-filled account form that Dave confirms.
2. The current `accounts.personal` and `accounts.work` shape is still read.
   It is treated as two GitHub entries labeled "Personal" and "Work".
3. The file never holds a token. That rule doesn't change.

## 6. Pages

1. **Setup.** New. Section 4 describes it.
2. **Settings.** The GitHub account section and the Bitbucket section give
   way to one **Accounts** section. It groups accounts by kind and shows
   each one's display name, identifier, check status, and the number of
   projects using it. It has Add, Edit label, Check now, and Remove. The NAS
   fields move into NAS accounts. The Asana section moves into Asana
   accounts.
3. **Project settings, Add project, and New project.** They gain the two
   account pickers from section 5.4, item 4.
4. **Home.** Shows the "Setup needs attention" banner from section 4.1,
   item 4, when it applies. The current placeholder warning becomes part of
   that banner.

## 7. Security

Every rule in CLAUDE.md "Rules that code must enforce" still holds. Phase 8
adds these:

1. The setup status route and the account routes return no tokens and no
   full ntfy topic (main spec section 6.9, item 17).
2. The Docker checks in step 0 run with no network, mount read-only, and
   remove their containers when they finish.
3. Writing the detected host path into settings changes a file outside
   `projects/` only inside ACC's own data volume, so it needs no preview.
   Every volume delete in section 5.2, item 3, needs a preview that Dave
   confirms (CLAUDE.md rule 2).
4. The app still listens only on `127.0.0.1`.

## 8. Build process: progress on ntfy

This section is for the agent that builds Phase 8. It is not part of ACC.

### 8.1 The topic

1. The topic is the `NFTY_CHANNEL` value in the repo root's `.env` file.
   The key really is spelled `NFTY_CHANNEL`. A bare topic name means
   `https://ntfy.sh/<topic>`. A value that starts with `https://` is used
   as the full topic URL.
2. The topic's value never appears in a commit, a log, a test, a doc, a
   message to Dave, or command output that the agent echoes. The agent
   reads it from `.env` into a variable and uses only that variable.
3. A topic on the public ntfy server can be read by anyone who knows its
   name. No message carries a token, a secret, a private value (such as the
   Vertex project ID, a GitHub login, or an email address), code, or file
   contents.

### 8.2 Message kinds

Every message the agent sends has a title that starts with `ACC build`. The
agent uses that prefix to tell its own messages apart from Dave's replies.

1. **Questions: Q1, Q2, and so on.** A question asks for a decision that
   this spec doesn't make. Each question carries its number, one or two
   sentences of context, choices lettered A, B, C, and the default it will
   use. Example title: `ACC build Q3`. Example body: `Asana workspace
   picker: A) one workspace per account, B) many. Default A.`
2. **Reviews: R1, R2, and so on.** A review asks Dave to look at something
   built, such as a page or a flow. Each review says what to look at and
   how to reach it, for example "the dev instance on port 4318, Settings,
   Accounts". It never attaches a screenshot, because the topic may be
   public.
3. **Progress reports.** Sent every hour on the hour (section 8.4). Each
   report has a title of the form `ACC build progress 14:00`, followed by:
   what was finished since the last report, what is being worked on now,
   any blocker, and the open Q and R numbers.
4. Numbers count up across the whole build and never repeat, even after a
   context reset. The agent keeps a log in
   `docs/build/phase-8-messages.md` with each Q and R, the time it was
   sent, the default, and Dave's answer. The log never holds the topic.

### 8.3 Checking for Dave's replies every 15 minutes

1. Every 15 minutes the agent polls the topic for new messages:
   `GET <topic URL>/json?poll=1&since=<last message ID>`. The first poll
   uses `since=` the ID of the agent's first message.
2. The agent ignores messages whose title starts with `ACC build`. Every
   other message is from Dave.
3. Dave answers with the number first, such as `Q3 B`, `Q3: use B but...`,
   `R2 ok`, or `R2 change: ...`. A message with no number is a general
   instruction, and the agent follows it like any message from Dave.
4. The agent records each answer in the log, acknowledges it in the next
   message it sends, and acts on it at once.
5. In Claude Code, the agent sets this up with a scheduled task on the cron
   pattern `*/15 * * * *`.

### 8.4 Hourly reports

1. A report goes out at minute 0 of every hour while the build runs, even
   when nothing changed. In Claude Code, the agent uses the cron pattern
   `0 * * * *`.
2. The last message of the build is a report titled `ACC build done`. It
   lists what was built, the test results, and every open Q and R.

### 8.5 While a question waits

1. The agent doesn't stop to wait for an answer. It goes on with the
   default it named in the question.
2. It records each default as a numbered item in section 10 of this spec,
   with the question number, so Dave can confirm or reverse it.
3. When an answer reverses a default, the agent changes course and says in
   the next progress report what it changed.

## 9. Changes to the main spec

When Phase 8 is built, the builder makes these edits to the main spec and
cites this file in each one.

1. Section 6.10: items 1, 1a, 2, 5, and 8 give way to section 5 of this
   spec. Items 3, 4, 6, 7, 9, and 10 stay, with "account" read as an entry
   in the accounts table.
2. Section 6.16: add the Setup page and replace the Settings description
   with section 6 of this spec.
3. Section 8: add Phase 8 with the acceptance checks from section 11 of
   this spec.
4. Section 2: the description of Dave's two GitHub accounts becomes an
   example of labeled accounts.
5. CLAUDE.md "Project status": Phase 8 is built.

## 10. Calls made without Dave's explicit decision

The writer of this spec made these calls. Dave confirms or reverses each.
The build agent adds its own defaults from section 8.5 below them.

1. The Claude binary check is part of step 0, because adding a project
   fails without it. Dave didn't list it.
2. After setup is complete, a failing check shows a banner instead of
   bringing back the setup screen (section 4.1, item 4).
3. Labels are unique within a kind and limited to 40 characters.
4. Migration labels the existing accounts "Personal" and "Work", and labels
   the existing Bitbucket account "Work" (section 5.6).
5. New volumes are named `acc-gh-<id>` and `acc-bitbucket-<id>`. Existing
   volumes keep their names.
6. Each Asana account picks one workspace. A token that can see two
   workspaces needs two accounts.
7. The step 1 check makes one real model call, which costs a little.
8. The build agent's message log lives at
   `docs/build/phase-8-messages.md`.

The build agent made these calls during the build.

9. Moved to section 2, item 13, after Dave's decision on 2026-12-25.
10. Step 0 has one more check. ACC builds its container image, `acc-runner`,
    in the background when it is missing, because sign-in terminals and
    account checks run from it.
11. The development instance needs the Claude binary only for its own
    processor type. The daily instance needs both.
12. The Bitbucket form also asks for the Atlassian email, because Bitbucket's
    API needs it. ACC reads the username from the API.
13. An account that the migration made keeps its login volume or key files
    when Dave removes it, because the development and daily instances share
    them. ACC deletes only a volume or folder that it named for that account.
14. Before the migration changes anything, ACC backs up the database and the
    token files in its data folder. It refuses to start when a project's old
    account can't be found, instead of dropping it.
15. Changing a project's version-control account is refused while an agent
    works in the project or its container is starting.
16. Creating a new project needs a version-control account, because its
    commits need an identity.
17. ACC hands out no login for a project whose remote no longer fits its
    account. The project page says so.
18. A "personal" project with a Bitbucket remote migrates to no account,
    because the old Bitbucket login was the work one.
19. A NAS account also gets a repo list and an access check (section 2,
    items 17 and 18). The list shows the bare repos in the account's base
    path. Both run one read-only SSH command after the host key check.
20. The access check covers only GitHub, Bitbucket, and the NAS accounts.
    ACC contacts no other host before Dave confirms the clone. When a host
    doesn't answer the check, the preview warns and still allows the clone.
21. The repo list stops at 1,000 repos per account and says so.

## 11. Phase 8 acceptance

Phase 8 is done when all of these pass.

1. On a fresh data volume with no private defaults file, the web app shows
   only the setup screen. A direct request to the add-project route answers
   409 and names the failing checks.
2. On a fresh data volume with a private defaults file, every value from
   the file appears pre-filled and marked, and none is saved until Dave
   confirms it.
3. With `HOST_WORKSPACE_DIR` unset, step 0 detects the host path on the dev
   instance and on the daily instance image (`node deploy/smoke-test.mjs`),
   and the bind-mount proof passes.
4. Step 1 fails with a placeholder project ID and passes with a real one
   (`ACC_LIVE=1`).
5. Setup can be finished with only a GitHub account, with only a Bitbucket
   account, and with only a NAS account.
6. Skipping the first-project step lands on the home page. Reloading the
   page doesn't bring back the setup screen.
7. Dave can add a second and a third GitHub account with labels of his
   choosing, such as "Volunteer", and with no label. Each shows its display
   name everywhere it appears.
8. An ACC container for a project that uses the "Volunteer" account mounts
   only that account's volume (`ACC_DOCKER_TESTS=1`). `gh auth token` in it
   returns only that account's token.
9. Removing an account that a project uses is refused and lists the
   project.
10. Migrating a copy of a Phase 7 database keeps every project's account,
    keeps the existing volume names, sets setup complete, and doesn't show
    the setup screen.
11. A project with a GitHub origin can't be saved with a Bitbucket account.
12. `npm test`, `npm run typecheck`, and `npm run test:e2e` pass. The e2e
    suite covers the setup flow from a fresh volume and the account
    pickers.
13. Everything works on x64 and arm64 hosts. No step assumes a Windows path.
14. During the build, Dave received a progress report at every hour on the
    hour, and every Q and R appears in the message log with its answer or
    its default.
