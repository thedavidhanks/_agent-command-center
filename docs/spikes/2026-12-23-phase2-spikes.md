# Phase 2 research spikes, 2026-12-23

An agent ran these spikes on Dave's Windows desktop (x86_64) from inside
ACC's own dev container. Docker was the host's Docker Desktop 29.8.1 through
the socket. The devcontainer CLI was 0.93.0. The Agent SDK was
`@anthropic-ai/claude-agent-sdk@0.3.357`, which bundles Claude Code 2.1.357.

Each finding says how it was established.

1. **Ran** means the agent ran it and saw the result.
2. **Read** means the agent read it in types, docs, or code and did not run it.
3. **Memory** means neither. A builder must check it before relying on it.

Every container and image that the spikes created carried the label
`acc.test=true` and was removed afterwards. No Docker object of Dave's was
started, stopped, changed, or removed. The `gcloud-config` volume was mounted
read-only. No GitHub writes happened. The Vertex spend was about 20 tiny
calls, under one US dollar in total.

The helper scripts are in `docs/spikes/scripts/`:

1. `devcontainer-up-host.mjs` builds a repo dev container from inside ACC's
   container with host paths (spike 1).
2. `sdk-docker-exec.mjs` runs an SDK query through `docker exec -i` into
   another container (spikes 3 and 4).
3. `permission-hook-probe.cjs` is a probe `PermissionRequest` hook (spike 7).

## Spike 1: path translation (spec 6.5, 11.4)

**Result: fix 1 works when ACC substitutes the host values itself.** The
spec's fix 1 as written works only in part. The helper script makes it work
fully for image-based and Dockerfile-based dev containers. Fix 2, the host
helper, is not needed on Windows. Compose-based dev containers remain
unsolved.

### What the agent ran

The agent made a scratch project with a `devcontainer.json` that used
`${localWorkspaceFolder}` in a bind mount, `${localEnv:USERPROFILE}`, and the
home form `${localEnv:USERPROFILE:/Users/}${localEnv:USER}` from spec 7.3.

1. **Baseline (Ran).** A plain `devcontainer up --workspace-folder <container
   path>` failed. Docker Desktop answered `bind source path does not exist:
   /workspace/...`. The failure is loud, so ACC will never silently mount an
   empty folder. By default the CLI also mounted the Git root (the worktree)
   rather than the project folder.
2. **Spec fix 1 as written (Ran).** The agent passed `--override-config` with
   a host-path `workspaceMount`, set `USERPROFILE` and `APPDATA` to host
   values, and unset `USER`. The workspace mount and every `${localEnv:...}`
   value resolved correctly. The bind mount in `mounts` still failed, because
   the CLI resolved `${localWorkspaceFolder}` to the container path. The
   override file replaces the repo's config. It does not merge with it, and
   the CLI substitutes variables in the override from its own environment.
3. **Fix 1 with pre-substitution (Ran, worked).** The helper script reads the
   repo's `devcontainer.json` (JSONC) and replaces the local variables with
   host values. It then writes the result to `/tmp` and passes it as the
   override. The container came up with both mounts on the correct host
   folders. A file written inside the container appeared in ACC's view of
   the project folder, and the reverse also worked. A second run found the
   stopped container by its labels and ran `docker start` on it instead of
   building a new one.
4. **Dockerfile-based config (Ran, worked).** A config with
   `build.dockerfile`, JSONC comments, a trailing comma, and a read-only bind
   of `<home>/.claude/CLAUDE.md` built and mounted correctly. Docker Desktop
   accepted the mixed-slash source `C:\Users\example/.claude/CLAUDE.md`.

### The command that worked

```sh
HOST_USERPROFILE='C:\Users\example' node docs/spikes/scripts/devcontainer-up-host.mjs \
  /workspace/<project> 'c:\Users\example\workspace\<project>'
```

The script then runs this CLI command:

```sh
devcontainer up \
  --workspace-folder /workspace/<project> \
  --override-config /tmp/acc-override-XXXX/devcontainer.json \
  --mount-workspace-git-root false \
  --id-label 'devcontainer.local_folder=c:\Users\example\workspace\<project>' \
  --id-label 'devcontainer.config_file=c:\Users\example\workspace\<project>\.devcontainer\devcontainer.json'
```

The script does these things to the config before it writes the override:

1. It replaces `${localWorkspaceFolder}` with the host path.
2. It replaces `${localWorkspaceFolderBasename}` with the host folder's name.
3. It replaces `${localEnv:VAR}`, `${localEnv:VAR:default}`, and `${env:...}`
   from a host environment. On Windows that environment has `USERPROFILE`,
   `HOME`, and `APPDATA`, and it has no `USER`. On macOS it has `USER` and
   `HOME` and no `USERPROFILE`.
4. It leaves `${containerEnv:...}`, `${containerWorkspaceFolder}`, and
   `${devcontainerId}` for the CLI.
5. It sets `workspaceMount` to `source=<host path>,target=/workspaces/<name>,type=bind,consistency=cached`
   and `workspaceFolder` to `/workspaces/<name>`, unless the config sets its
   own. That matches what VS Code does for a repo at its Git root.
6. It turns `build.dockerfile`, `build.context`, `dockerFile`, `context`, and
   local feature paths into absolute container paths. The override lives in
   `/tmp`, and the CLI resolves relative paths from the override's folder.

### Labels

1. The CLI sets exactly the `--id-label` values as labels (Ran). With the two
   labels above, the container carries the same `devcontainer.local_folder`
   and `devcontainer.config_file` values that VS Code writes. ACC's runtime
   manager can then find it by the same label.
2. Without `--id-label`, the CLI writes the container path into
   `devcontainer.local_folder` (Read, CLI help: "If no --id-label is given,
   one will be inferred from the --workspace-folder path"). ACC must
   therefore always pass both labels.
3. VS Code writes a lowercase drive letter, for example
   `c:\Users\example\workspace\_agent-command-center` (Ran, `docker inspect`).
   ACC's label lookup must compare Windows paths case-insensitively and
   normalize slashes.
4. VS Code finds an existing container by these two labels (Memory). The
   spike could not open VS Code, so it did not prove that VS Code reuses a
   container that the CLI built. An extra label such as `acc.test=true` does
   not change that lookup, because VS Code filters only on its own labels.

### Variables that resolved wrongly

1. `${localWorkspaceFolder}` resolved to the container path in every place
   except a `workspaceMount` in the override.
2. `${localEnv:HOME}` resolved to `/home/vscode` unless the CLI's `HOME` was
   changed.
3. The spec 7.3 home form resolved to `C:\Users\examplevscode` when `USER` was
   left set to the container's `vscode`. ACC must unset `USER` when it
   emulates a Windows host.
4. Setting the CLI's own `HOME` to a Windows path is a bad idea. The docker
   CLI reads `$HOME/.docker/config.json`. The helper therefore changes only
   the substituted values and leaves the process's `HOME` alone.

### Limits that remain

1. **Compose-based configs are not handled.** Docker Compose resolves
   relative bind paths in the compose file from ACC's container. ACC should
   fall back to fix 3 (Dave opens the project once in VS Code) for these.
2. **`initializeCommand` runs inside ACC's container, not on the host.** A
   repo whose `initializeCommand` assumes `cmd.exe` or a macOS shell will
   fail or misbehave. ACC should show the command and ask Dave before it
   builds such a repo, or fall back to fix 3.
3. **macOS was not tested.** The same script should work with
   `HOST_USER=<account>` and a `/Users/...` host path. The Mac must confirm.
4. The CLI builds a `vsc-<name>-<hash>-uid` image to match the user's UID.
   ACC never removes those images today. That is the same as VS Code.

### Fix 2, if it were needed

A host helper would need the parts below. The spike shows that ACC does not
need them on Windows.

1. The helper would be a small HTTP server that listens on the host's
   `127.0.0.1` and starts when Dave logs in.
2. The host would need Node and the devcontainer CLI. The Windows host has
   Node 22 but has no devcontainer CLI today (CLAUDE.md, environment
   constraints).
3. The helper would offer one endpoint. The endpoint would take a project
   path, check that the path is under `~/workspace`, run `devcontainer up`,
   and return the CLI's JSON result.
4. Every request to the helper would carry a shared secret, as the hook's
   requests do.

## Spike 2: reaching the app from containers (spec 11.8)

**Result: a container reaches a port published on the host's `127.0.0.1`
through `host.docker.internal` (Ran).**

1. A throwaway server container was published with `-p 127.0.0.1:4399:4399`.
   A second throwaway container fetched `http://host.docker.internal:4399/`
   and got the page. ACC's own dev container got it too.
2. `host.docker.internal` resolved to `192.168.65.254` inside containers.
3. A server inside ACC's dev container on an unpublished port was **not**
   reachable through `host.docker.internal` (Ran).
4. That server was reachable from another container on the default bridge
   through the dev container's bridge IP, `172.17.0.2` (Ran). That IP is not
   stable, and the default bridge has no DNS names.
5. A container started with `--network container:<dev container>` reached the
   server on `127.0.0.1` (Ran). That shares the network namespace, which is
   too broad for project containers.

**What the daily compose service should do.** It should publish
`127.0.0.1:4317:4317`. Hooks in dev containers then use
`http://host.docker.internal:4317`, as spec 6.7 item 15 says. No shared
network is needed for the daily instance.

**What the development instance should do.** Its port 4318 is only
forwarded by VS Code, so project containers can't reach it through
`host.docker.internal`. ACC should create a user-defined network named
`acc-dev-net`, connect the dev container to it, and attach `acc-dev-<slug>`
containers to it. Hooks then call `http://<dev container name>:4318`. An
alternative is to add `-p 127.0.0.1:4318:4318` to the dev container's
`runArgs`. The agent did not test either option, because both change Dave's
running container.

## Spike 3: Claude binary and `spawnClaudeCodeProcess` (spec 6.6, 11.19)

**Result: an SDK query ran in a separate container through `docker exec -i`
and answered through Vertex (Ran).**

### Package names and binary paths (Ran)

The SDK lists eight platform packages in `optionalDependencies`, all at the
SDK's version. npm installs only the one that matches the machine.

| Package | Binary path in package | ELF interpreter |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk-linux-x64` | `claude` | `/lib64/ld-linux-x86-64.so.2` |
| `@anthropic-ai/claude-agent-sdk-linux-arm64` | `claude` | `/lib/ld-linux-aarch64.so.1` |
| `@anthropic-ai/claude-agent-sdk-linux-x64-musl` | `claude` | `/lib/ld-musl-x86_64.so.1` |
| `@anthropic-ai/claude-agent-sdk-linux-arm64-musl` | `claude` | (not inspected) |

1. Each binary is about 310 to 350 MB unpacked and about 160 MB as a tarball.
   All four Linux binaries add about 1.3 GB to the app's image.
2. The SDK's `manifest.json` holds the Claude Code version (`2.1.357`) and a
   SHA-256 checksum for each platform. The linux-x64 checksum matched the
   installed binary. ACC should read the version from this file for the
   `/tmp/acc/claude-<version>` name and verify the copy with `sha256sum`.
3. The musl x64 binary ran `--version` on plain Alpine 3.23 with no extra
   packages (Ran).

### Installing other architectures (Ran)

1. `npm install --os=linux --cpu=arm64 --libc=glibc <package>` failed with
   `EBADPLATFORM` on npm 10.9.9. Those flags do not override the check for a
   package named directly.
2. `npm install --force @anthropic-ai/claude-agent-sdk-linux-arm64@0.3.357`
   installed it on x64.
3. `npm pack @anthropic-ai/claude-agent-sdk-linux-arm64@0.3.357` downloaded
   the tarball, which holds `package/claude`.
4. The recommended Dockerfile step uses `npm pack` for each Linux platform
   and extracts `package/claude` into `/opt/acc/claude/<platform>/claude`.
   The SDK version must come from the app's lockfile, so the binaries always
   match the SDK.

### Choosing the binary for a container (Ran)

1. `docker exec <c> uname -m` gives `x86_64` or `aarch64`.
2. `docker exec <c> sh -c 'ls /lib/ld-musl-* 2>/dev/null'` finds musl.

### `spawnClaudeCodeProcess` (Read, sdk.d.ts lines 2910 and 11642 to 11740)

```ts
spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;

interface SpawnOptions {
  command: string;        // the local binary path, which ACC ignores
  args: string[];         // CLI flags, which ACC keeps
  cwd?: string;           // the session cwd, which ACC passes as -w
  env: { [k: string]: string | undefined };
  signal: AbortSignal;    // fires after stdin EOF and a ~2 s grace window
}
interface SpawnedProcess {   // a Node ChildProcess satisfies it
  stdin: Writable; stdout: Readable;
  readonly killed: boolean; readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on/once/off('exit', (code, signal) => void); on/once/off('error', (err) => void);
}
```

The SDK passed these arguments (Ran):
`--output-format stream-json --verbose --input-format stream-json --max-turns=6 --model=claude-sonnet-5-6 --permission-prompt-tool=stdio --setting-sources=user,project,local --permission-mode=default`.

The SDK added these keys to the `env` that the app passed (Ran):
`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_AGENT_SDK_VERSION`,
`CLAUDE_CODE_SDK_READS_SESSION_STATE`, and `BUN_ENABLE_CRASH_REPORTING`.

### The prototype (Ran, worked)

The throwaway container used `mcr.microsoft.com/devcontainers/base:bookworm`
as user `vscode`, with `gcloud-config` mounted read-only at
`/home/vscode/.config/gcloud` and nothing else of Dave's. ACC's container
copied the binary with `docker cp` to `/tmp/acc/claude-2.1.357`. The copy
took 17 seconds through Docker Desktop, so ACC should copy only when the
file is missing. `docker cp` kept UID 1000 and mode 755.

The spawn function in `sdk-docker-exec.mjs` does these things:

1. It builds `docker exec -i -u vscode -w <cwd> -e NAME ... <container> /tmp/acc/claude-<version> <args>`.
2. It writes `-e NAME` without a value. Docker then reads the value from
   the docker process's own environment, so no secret appears on a command
   line.
3. It passes only the variables whose names start with an allowed prefix.
   This is a prefix filter, not an exact list. The prefixes are
   `CLAUDE_CODE_`, `CLAUDE_AGENT_SDK`, `ANTHROPIC_`, `CLOUD_ML_`, `ACC_`,
   `VERTEX_`, `DISABLE_`, `MCP_`, and `BUN_`. They cover the provider
   variables, `ACC_MANAGED`, and the four keys that the SDK adds. The
   recorded run predates the `BUN_` prefix, so that run dropped
   `BUN_ENABLE_CRASH_REPORTING` and still worked. The production code should
   use an exact allow-list instead, because a prefix such as `CLAUDE_CODE_`
   also lets through variables that ACC did not mean to send. The app
   should build the SDK's `env` option from scratch, not from
   `process.env`. When the agent first spread `process.env`, about 20
   unrelated `CLAUDE_CODE_*` variables leaked from the agent's own session.

The tiny prompt returned `pong` from `claude-sonnet-5-6` through Vertex. The
session's records landed in the container at
`~/.claude/projects/-workspaces-demo/<session>.jsonl`.

### How callbacks behave over the transport (Ran)

1. `canUseTool` ran in ACC's process. It received the tool name, the input,
   `suggestions`, and `toolUseID`. Allowing ran the command in the
   container.
2. An SDK `PreToolUse` hook callback also ran in ACC's process. It fired
   before `canUseTool` and saw the full command and the container's `cwd`.
   Spec 6.7 item 18 can therefore rely on it.
3. Claude Code allowed a read-only command such as `echo` without calling
   `canUseTool`. ACC can't assume every Bash call reaches the broker.
4. **Killing the `docker exec` client does not kill the process inside the
   container (Ran).** A process started through `docker exec -i` kept
   running after its client got `SIGTERM`. Closing stdin does end Claude
   cleanly, and that is the SDK's normal shutdown path. For a forced stop,
   `kill()` must also stop the process inside the container. One way is to
   start the binary through `sh -c 'echo $$ > /tmp/acc/pids/<id>; exec /tmp/acc/claude-<v> "$@"'`
   and then run `docker exec <c> kill <pid>`.
5. The SDK warns about a deprecation when a custom spawn is used with inline
   `settings` and `settingsDelivery` unset (Read, sdk.d.ts line 2695). ACC
   should set `settingsDelivery: 'initialize'`.
6. `CLAUDE_CODE_SUBAGENT_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL` passed
   through the env reached Claude. The `modelUsage` of one result listed
   `claude-haiku-4-5@20251001` for Claude's own small background call.

## Spike 4: `AskUserQuestion` answers and "allow always" (spec 6.7, 11.5)

**Result: the control center's format is correct (Ran).**

1. `canUseTool` received `toolName: "AskUserQuestion"` and this input:

   ```json
   {"questions":[{"question":"Which color do you prefer?","header":"Color",
     "options":[{"label":"Red","description":"The color red"},
                {"label":"Blue","description":"The color blue"}],
     "multiSelect":false}]}
   ```

2. The broker returned the original input with an added `answers` map, keyed
   by the exact question text:

   ```js
   { behavior: 'allow', updatedInput: { ...input, answers: { 'Which color do you prefer?': 'Blue' } } }
   ```

3. The tool result read `Your questions have been answered: "Which color do
   you prefer?"="Blue"`, and the agent replied `Blue`.
4. A multi-select answer is one string with the labels joined by `", "`
   (Read, `AskUserQuestionOutput` in sdk-tools.d.ts and the control center's
   `hook.py` line 106). The input type also accepts an optional
   `annotations` map keyed by question text, with `notes` for free text.
5. **"Allow always" (Ran).** The broker returned this:

   ```js
   { behavior: 'allow', updatedInput: input,
     updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch:*' }],
                            behavior: 'allow', destination: 'session' }] }
   ```

   The second `touch` in the same session ran without a new `canUseTool`
   call. No `.claude/` folder appeared in the project.
6. **Claude Code's own suggestion writes a project file.** The `suggestions`
   for a Bash prompt were `addRules` with `destination: "localSettings"`,
   plus `addDirectories` and `setMode: acceptEdits` for the session. Passing
   a suggestion unchanged would write `.claude/settings.local.json` in the
   project. ACC must rewrite the destination to `"session"`, as spec 6.7
   item 3 requires.
7. `PermissionUpdate` also has `replaceRules`, `removeRules`, `setMode`,
   `addDirectories`, and `removeDirectories`. Destinations are
   `userSettings`, `projectSettings`, `localSettings`, `session`, and
   `cliArg` (Read, sdk.d.ts line 2997).
8. A deny result needs `message` (Read, `PermissionResult` in sdk.d.ts line
   2975). It also takes an optional `interrupt`.

## Spike 5: Vertex model IDs (spec 11.15)

**Result: these IDs answered in `your-gcp-project`, region `global` (Ran,
`rawPredict` with `max_tokens: 5`).**

| ID | Result |
|---|---|
| `claude-opus-5-5` | works |
| `claude-opus-4-8` | works |
| `claude-sonnet-5-6` | works |
| `claude-sonnet-5-5` | works |
| `claude-sonnet-5` | works |
| `claude-sonnet-4-6` | works |
| `claude-haiku-4-5` | works, reported as `claude-haiku-4-5-20251001` |
| `claude-haiku-4-5@20251001` | works |
| `claude-fable-5` | works |
| `claude-haiku-5`, `claude-haiku-5-5`, `claude-haiku-5-0`, `claude-haiku-5-6`, `claude-haiku-4-6`, `claude-haiku-4-7` | 404, not found |
| `claude-sonnet-4-5` | 404, not found |

The recommended settings defaults are these:

1. Opus is `claude-opus-5-5`.
2. Sonnet is `claude-sonnet-5-6`.
3. Haiku is `claude-haiku-4-5`. No Haiku 5 model exists in the project.

An organization policy blocks Vertex web search for Opus in this project.
The agent saw this
when its own `WebSearch` tool failed. ACC agents that try web search will
get the same error.

## Spike 6: hook language (spec 11.7)

**Result: write the hook in Node, as one dependency-free CommonJS file
(Ran).** Every one of Dave's 26 dev container images has `node` and `curl`.

| Tool | Images that have it |
|---|---|
| `node` | 26 of 26. Versions run from v20.19.2 to v26.15.1. |
| `curl` | 26 of 26. |
| `python3` with `json` and `urllib` | 25 of 26. |

1. ACC's own image, built on `devcontainers/base:bookworm`, has `python3`
   without the `json` module. Debian's `python3-minimal` lacks most of the
   standard library. A Python hook would therefore fail in ACC containers
   unless `acc-runner` adds full Python.
2. `node` is on the `PATH` of a non-login `sh -c` in every image. Claude Code
   runs command hooks that way.
3. The Windows host has Node 22. Whether the MacBook has Node is unknown, so
   the settings page should check `node --version` before the host install.
4. An HTTP hook is an option that needs no interpreter (Read, settings
   schema). Claude Code supports `{"type":"http","url":...,"headers":...,"timeout":...}`,
   which POSTs the hook input JSON. The agent did not test whether a failed
   connection leaves the dialog alone. It did not test whether the server
   can hold the request open. The transcript check of spec 6.7 item 11.2
   would also move into the server. A command hook in Node remains the
   safer choice.

The images also showed a problem for capability check item 2 in spec 6.4
(Ran, `devcontainer.metadata` labels). Eleven of Dave's repo dev containers
use `remoteUser: node`, whose home is `/home/node`. They include
`chore-planner` and `demo-app`. All of them fail the check, so ACC will
offer each one an ACC container. The runtime manager can list them from the
`devcontainer.metadata` labels on Dave's machine.

Git in Dave's images ranges from 2.39.5 to 2.56.1. Six images have git
older than 2.48, so spec 11.12 matters in practice.

## Spike 7: `PermissionRequest` hook rules (spec 11.9)

**Result: the timeout is in seconds, and a timed-out hook gets `SIGTERM`
while the normal permission flow continues (Ran).**

1. **Unit (Read).** The settings schema says "Timeout in seconds for this
   specific command". It requires a value above 0 and states no maximum.
2. **Timeout behavior (Ran).** A hook with `"timeout": 5` that slept 20
   seconds got `SIGTERM` at 5 seconds. Claude Code then fell back to its
   normal permission handling. In `-p` mode that denied the call. In an
   interactive session the dialog stays open (Read, control center docs).
3. **Default (Ran).** A hook with no `timeout` that slept 75 seconds
   finished and its answer was used. The default is therefore longer than 60
   seconds. A second hook that slept 660 seconds got `SIGTERM` at exactly
   600 seconds, and the call fell back to normal handling. The default is
   therefore 600 seconds (10 minutes). That is too short for Dave, so the
   hook must set its own `timeout`.
4. **Maximum (Read).** The control center registers `"timeout": 259200`
   (3 days), and Claude Code 2.1.325 accepted it
   (`work-session-tools/docs/2026-11-16-resume-killed-turns-design.md`). ACC
   should copy that value and make the hook end itself a minute earlier.
5. **Input JSON (Ran).** Claude Code sent this for a Bash call:

   ```json
   {"session_id":"f45ed7c1-...","transcript_path":"/home/vscode/.claude/projects/-work/f45ed7c1-....jsonl",
    "cwd":"/work","prompt_id":"9260ff84-...","permission_mode":"default","effort":{"level":"medium"},
    "model":"claude-sonnet-5-6","context_window":{"context_window_size":1000000},
    "hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"touch allowed.txt"},
    "permission_suggestions":[{"type":"addDirectories","directories":["/work"],"destination":"session"},
                              {"type":"setMode","mode":"acceptEdits","destination":"session"}]}
   ```

   The input has no tool use ID. Inside a subagent it also has `agent_id`
   and `agent_type` (Read).
6. **Output JSON (Ran for allow and deny).**
   1. Allow: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`.
      The command ran.
   2. Deny: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Denied by probe"}}}`.
      The agent saw the message as the error.
   3. Answer a question:
      `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{...tool_input,"answers":{"<question text>":"<label>"}}}}}`.
      This form is Read from the control center's working `hook.py`. The
      agent could not run it, because `AskUserQuestion` does not exist in
      `-p` mode. The same `answers` shape did work through `canUseTool`.
   4. The allow decision also takes `updatedPermissions`. The deny decision
      also takes `interrupt` (Read).
7. **`onFailure` (Read, settings schema).** Each command or HTTP hook
   accepts `onFailure`, which defaults to `'continue'`. With `'block'`, a
   hook that fails to start, times out, or prints bad JSON counts as a
   blocking error. The outside-session hook must never set `'block'`,
   because a fault must never stop or change a dialog (CLAUDE.md rule 4,
   spec 6.7 item 12).
8. **Exit 0 with no output** leaves the decision to Claude Code (Read,
   control center). The hook must therefore print nothing on any fault.
9. Claude Code does not stop the hook when Dave answers the dialog in VS
   Code (Read, `answer_from_the_page.py`). The hook must watch the
   transcript and exit by itself, as spec 6.7 item 11.2 says.

## Spike 8: resume and `vscode://` links (spec 11.13, 11.14)

**`claude --resume <id>` keeps the session ID (Ran).** The agent resumed a
session with `claude -p --resume 50bc15b5-... --output-format json`. The
result had `session_id` `50bc15b5-...`, and the agent remembered the earlier
answer. The help text agrees: `--fork-session` creates "a new session ID
instead of reusing the original". In the SDK, `resume: <id>` keeps the ID
unless `forkSession: true` is set (Read).

**`vscode://` links (Read from a GitHub issue, and Memory).** The Dev
Containers extension runs on Dave's Windows host. It is not installed in
this container, so the agent could not read its code or test a link.

1. Open a folder in a dev container:
   `vscode://vscode-remote/dev-container+<hex>/<folder in container>`.
   `<hex>` is the UTF-8 hex of the host folder path, for example of
   `c:\Users\example\workspace\demo-app` (Read,
   microsoft/vscode-remote-release issue 2133). Newer versions also accept
   the hex of a JSON object such as
   `{"hostPath":"<host path>","configFile":{"$mid":1,"path":"<config path>","scheme":"file"}}`
   (Memory). ACC must use the host path, never a path inside ACC's
   container.
2. Attach to a running container:
   `vscode://vscode-remote/attached-container+<hex>/<folder in container>`.
   `<hex>` is the UTF-8 hex of `{"containerName":"/acc-<slug>"}`, with the
   leading slash that Docker uses (Read, same issue).
3. The `vscode://vscode-remote/<authority>/<path>` form is VS Code's URL
   handler for remote folders (Memory). Recent VS Code versions may ask
   Dave to confirm before they open the link (Memory).
4. Opening a dev container through such a link ignores the config's
   `workspaceFolder`, so ACC must put the folder in the path (Read, same
   issue).
5. Dave must test both links once on the desktop before the feature ships.

## Spike 9: per-helper usage (spec 11.16)

**Result: ACC can read helper usage from task system messages and from the
Agent tool's result (Read, sdk.d.ts and sdk-tools.d.ts).**

1. `parent_tool_use_id: string | null` is on `SDKAssistantMessage`,
   `SDKPartialAssistantMessage`, `SDKUserMessage`, `SDKUserMessageReplay`, and
   `SDKToolProgressMessage`. A non-null value marks a helper's message. By
   default a helper's own text is not forwarded. `forwardSubagentText: true`
   turns it on.
2. The result message (`SDKResultSuccess` or `SDKResultError`) carries
   `duration_ms`, `duration_api_ms`, `num_turns`, `total_cost_usd`, `usage`,
   and `modelUsage`. Its `usage` covers only the main loop. Its
   `modelUsage: Record<model, ModelUsage>` covers every model and is the
   field to store. `ModelUsage` has `inputTokens`, `outputTokens`,
   `cacheReadInputTokens`, `cacheCreationInputTokens`, `costUSD`, and more.
   The live run confirmed `modelUsage` lists each model separately (Ran).
   In streaming-input sessions, `total_cost_usd` and `modelUsage` are
   running totals across turns (Read, sdk.d.ts lines 7040 to 7050). ACC must
   read the latest result message and must never sum them across results.
   A resumed session's first result already includes the earlier turns.
   `usage` is per turn and covers only the main loop.
3. Helper lifecycle messages are `type: 'system'` with these subtypes:
   1. `task_started` has `task_id`, `tool_use_id`, `description`,
      `subagent_type`, and `prompt`.
   2. `task_progress` has `task_id`, `tool_use_id`, and
      `usage: {total_tokens, tool_uses, duration_ms}`.
   3. `task_updated` has a `patch` with `status`.
   4. `task_notification` has `task_id`, `tool_use_id`,
      `status: completed | failed | stopped`, `summary`, and
      `usage: {total_tokens, tool_uses, duration_ms}`.
4. The Agent tool's result (`AgentOutput` with `status: "completed"`) has
   `agentType`, `resolvedModel`, `totalTokens`, `totalDurationMs`,
   `totalToolUseCount`, and a full `usage` object with input, output, and
   cache tokens. It reaches ACC as the `tool_use_result` of the user message
   that answers the Agent tool call. This is the best source for spec 6.20
   item 12, because it has the model and the split token counts.
5. The `SubagentStart` hook input carries only `agent_id` and
   `agent_type`. The `SubagentStop` hook input also carries
   `agent_transcript_path` (Read, sdk.d.ts lines 11796 to 11812).

ACC should join these on `tool_use_id`. The Agent tool call's ID equals the
helper messages' `parent_tool_use_id` and the task messages' `tool_use_id`.
The `tool_use_id` field is optional on every `task_*` message. The join
must therefore tolerate its absence. A task message without it can still be
matched to other task messages through `task_id`.

## Proposed spec updates

Dave must approve each of these before anyone edits the spec.

1. **Section 6.5 item 3.** Replace the list of fixes with the chosen fix. ACC
   reads the repo's `devcontainer.json`, substitutes the local variables with
   host values, and passes the result through `--override-config`. It also
   passes `--mount-workspace-git-root false` and both VS Code labels through
   `--id-label`. Compose-based configs and configs with an
   `initializeCommand` fall back to "open it once in VS Code." Record that the
   host helper is not needed on Windows and that macOS is untested.
2. **Section 6.4, first list, item 1.** Add that the label match compares
   Windows paths without regard to case or slash direction, because VS Code
   writes a lowercase drive letter.
3. **Section 6.6 item 2.** Add that the spawn function passes only an
   allow-list of variables, each as `-e NAME` without a value. Add that a
   forced stop must also kill the process inside the container, because
   killing `docker exec` does not.
4. **Section 6.6 item 3.** Name the four Linux packages from spike 3. Say
   that the image gets the other binaries through `npm pack` at the SDK's
   locked version. Add that ACC verifies the copy against the SDK's
   `manifest.json` checksum and copies only when the file is missing.
5. **Section 6.7 item 3.** Add that ACC rewrites the destination of Claude
   Code's suggested rule to `session`, because the suggestion would write
   `.claude/settings.local.json`.
6. **Section 6.7 item 4.** Replace "The builder must confirm that format"
   with the confirmed format: `answers` maps each exact question text to the
   chosen label, and multiple labels join with `", "`.
7. **Section 6.7 item 15.** Add that the development instance needs a shared
   Docker network (`acc-dev-net`) or a published `127.0.0.1:4318`, because
   containers can't reach a port that VS Code forwards.
8. **Section 6.20 item 10.** Record the default model IDs:
   `claude-opus-5-5`, `claude-sonnet-5-6`, and `claude-haiku-4-5`.
9. **Section 6.4, "A project with both kinds of container."** Note that 11
   of Dave's repo dev containers use the `node` user and will fail check
   item 2.
10. **Section 11.** Mark items 4, 5, 7, 9, 14, 15, 16, and 19 as settled by
    this file. Mark item 8 as settled for the daily instance only. The spike
    tested only the daily instance's path, a port published on the host's
    `127.0.0.1`. The development instance's options, a shared network or a
    published `127.0.0.1:4318`, remain untested. Item 13 (links) still
    needs one test on Dave's desktop.
11. **Section 11.7.** Record the choice: the hook is one dependency-free Node
    file, and the settings page checks for Node on the Mac.
12. **Section 11.9.** Record the choice: the hook registers
    `"timeout": 259200` and ends itself one minute earlier.
