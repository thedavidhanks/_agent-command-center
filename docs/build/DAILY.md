# Running the daily instance

The daily instance is the copy of ACC that Dave uses every day (spec section 6.17).
It runs as a Docker Compose service, so VS Code does not need to be open.
Docker Desktop starts it whenever Docker Desktop starts.

The files live in `deploy/`.

1. `deploy/compose.yaml` defines the service `acc-daily`.
2. `deploy/Dockerfile` builds the image `agent-command-center:daily`.
3. `deploy/entrypoint.sh` opens the Docker socket to the `vscode` user and then starts the server.
4. `deploy/.env.example` holds the machine-specific values. Dave copies it to `deploy/.env`.
5. `deploy/claude-bins.mjs` puts the Claude binaries for every Linux platform into the image.
6. `deploy/smoke-test.mjs` tests the image and the compose file without touching the real instance.

Run every command below from the repo root.
On Windows, use PowerShell on the host.
On macOS, use Terminal on the host.
Docker Desktop ships `docker compose` on both machines.

## Before the first start

Do these steps once on each machine.

1. Copy `.env.example` to `.env` at the repo root and fill in its values.
   The dev container does not start without this file.
   `.env.example` explains each value, and the [README](../../README.md) has the full setup steps.
   This file is separate from `deploy/.env` in step 4.
2. Open this repo's dev container in VS Code once.
   The dev container creates the four shared volumes `gcloud-config`, `gh-config`, `claude-code-config`, and `acc-ssh`.
   It also creates `CLAUDE.md`, `style-examples.md`, and `projects` under the host's `~/.claude` folder when they are missing.
   Its `login.sh` signs in to the GitHub accounts and the Google account that `.env` names.
   It skips a sign-in when `.env` does not name the account.
3. Create the daily instance's data volume with this command:

   ```sh
   docker volume create acc-data
   ```

   The command changes nothing when the volume already exists.
4. Copy `deploy/.env.example` to `deploy/.env`.
5. Edit `deploy/.env` for the machine.
   1. On the Windows desktop, use `HOST_WORKSPACE_DIR=C:\Users\<account>\workspace` and `HOST_USERPROFILE=C:\Users\<account>`.
   2. On the MacBook, use `HOST_WORKSPACE_DIR=/Users/<account>/workspace` and `HOST_USERPROFILE=/Users/<account>`.
   3. Set `TZ` to the zone for the sign-in reminders, such as `America/Chicago`.
   4. Optional: set `ANTHROPIC_VERTEX_PROJECT_ID` to the Google Cloud project that runs Claude.
      The setup screen then shows it already filled in. Without it, enter the project on that screen.
      A project saved in ACC wins over the private defaults file in step 6, and that file wins over `deploy/.env`.
   5. Write each value without quotes or in single quotes.
      Double quotes break Windows paths, because compose reads `\n` inside them as a line break.

Git ignores `deploy/.env`, so each machine keeps its own copy.

6. Optional: write a private defaults file. The setup screen then shows its
   values already filled in, and ACC saves each one only when Dave confirms it.
   The repo's code ships only placeholders, because the repo is public.

   ```sh
   docker run --rm -i -v acc-data:/data busybox sh -c 'cat > /data/private-defaults.json' <<'JSON'
   {
     "accounts": [
       { "kind": "github", "label": "Personal", "login": "your-personal-login", "commitName": "Your Name", "commitEmail": "you@example.com" },
       { "kind": "nas", "host": "your-nas-host", "user": "your-nas-user", "port": 22, "basePath": "/volume1/git-workspace", "commitName": "Your Name", "commitEmail": "you@example.com" }
     ],
     "ownerMap": { "your-personal-login": "Personal" },
     "vertexProjectId": "your-gcp-project"
   }
   JSON
   ```

   The file lives in the `acc-data` volume, never in the repo. It never holds
   a token. The older shape with `accounts.personal` and `accounts.work` still
   works. See "Private defaults file" in `docs/build/DEVELOPING.md`.

## First start

```sh
docker compose -f deploy/compose.yaml up -d --build
```

1. The first build downloads about 2 GB and takes several minutes.
2. The four Claude binaries make up about 1.3 GB of the image.
3. Later builds reuse the cached layers. They rebuild only what changed.

Open `http://127.0.0.1:4317` in the browser.
The command below shows whether Docker counts the server as healthy:

```sh
docker ps --filter name=acc-daily
```

The STATUS column says `healthy` once `/api/health` answers.

A new instance shows only the setup screen. It walks Dave through the system
checks, the model provider, and one version control account. Optional steps
and the first project follow, and both can be skipped (Phase 8 spec, section 4).
The first system check may build ACC's container image, which takes a few minutes.

The same compose command also works from a terminal in the dev container.
The dev container already sets `HOST_WORKSPACE_DIR` and `HOST_USERPROFILE`, and those shell values win over `deploy/.env`.
They point at the same folders, so the result is the same.

## Update after a git pull

```sh
git pull
docker compose -f deploy/compose.yaml up -d --build
```

### The first update to Phase 8

Phase 8 converts the stored accounts once, at its first start. The older
version can't read the converted data, so make a backup first. These commands
stop the daily instance, copy its data volume, and start the new version:

```sh
docker compose -f deploy/compose.yaml stop
docker volume create acc-data-backup
docker run --rm -v acc-data:/from:ro -v acc-data-backup:/to busybox cp -a /from/. /to/
docker compose -f deploy/compose.yaml up -d --build
```

1. ACC also makes its own backup of the database and the token files in its
   data folder before it changes anything.
2. The old "personal" and "work" accounts become accounts with the labels
   "Personal" and "Work". They keep their login volumes.
3. ACC refuses to start when a project uses an account that it can't find,
   for example because the private defaults file is missing. Nothing has
   changed at that point. `docker logs acc-daily` names the file and the fix.
4. An instance that already has a project and an account skips the setup screen.
5. The backup volume holds tokens. Delete it with
   `docker volume rm acc-data-backup` once the new version works.

Compose builds a new image and replaces the container.
The replacement stops the server for a few seconds.
A conversation that was replying at that moment becomes "interrupted" (spec section 6.6, item 9).
Dave can resume it with one click.
Update when no agent is in the middle of a reply.

## Logs

```sh
docker compose -f deploy/compose.yaml logs -f
```

The command `docker logs -f acc-daily` shows the same output.
The entrypoint's messages start with `acc-entrypoint:`.

## Stop and start

1. `docker compose -f deploy/compose.yaml stop` stops the server.
   It stays stopped, even after Docker Desktop restarts, until Dave starts it again.
2. `docker compose -f deploy/compose.yaml start` starts it again.
3. `docker compose -f deploy/compose.yaml down` removes the container and its network.
   The database stays, because every volume in `compose.yaml` is external.
   Compose never removes an external volume, even with `down -v`.

## A shell inside the container

```sh
docker exec -it acc-daily bash
```

The shell runs as `vscode`, the same user as the server.

## How the daily and development instances differ

| Item | Daily instance | Development instance |
|---|---|---|
| Where it runs | The compose service `acc-daily` | The dev container that VS Code opens |
| When it runs | Whenever Docker Desktop runs, until Dave stops it | While Dave runs `npm start` or `npm run dev` in the dev container |
| Port | 4317 | 4318, plus 5173 for Vite |
| Data volume | `acc-data` | `acc-data-dev` |
| Database file | `acc-daily.db` | `acc-dev.db` |
| Code | The code that was built into the image | The working tree in the dev container |
| Containers it creates | `acc-<slug>` | `acc-dev-<slug>` |
| Outside-session hook | Receives prompts by default | Receives prompts only when Dave points the hook at 4318 |

1. Each instance labels the containers that it creates with its own name.
   An instance never stops or removes the other instance's containers (spec section 6.17, item 4).
2. Each instance has its own hook secret (spec section 6.17, item 4a).
3. Rebuilding the dev container does not touch the daily instance (spec section 6.17, item 5).
   The daily instance has its own container, its own image, and its own volume.
4. Each machine runs its own pair of instances (spec section 6.17, item 6).
   The desktop and the MacBook share no database and don't sync.

## Why the server binds 0.0.0.0 inside the container

The app listens only on `127.0.0.1` (spec section 10, item 1).
Docker forwards a published port to the container's own network interface, not to its `127.0.0.1`.
Inside the container the server must therefore bind `0.0.0.0`.

Three locks keep the app reachable only from Dave's machine.

1. `compose.yaml` publishes the port as `127.0.0.1:4317:4317`, so the host accepts connections only on its loopback address.
2. The server binds `0.0.0.0` only when `ACC_LISTEN_HOST=0.0.0.0`, `ACC_PUBLISHED_ON_HOST_LOOPBACK=1`, and a container marker file are all present.
3. Before it listens, the server runs `docker inspect` on its own container.
   It refuses to start when any binding of its port uses an address other than `127.0.0.1` or `::1`.
   It also refuses when the container uses the host network or publishes all ports.

Other containers reach the daily instance through `http://host.docker.internal:4317` (spike 2).

## Troubleshooting

1. "bind source path does not exist" means a path in `deploy/.env` is wrong.
   It can also mean that one of the three items under `~/.claude` is missing.
   Opening the dev container once creates them.
2. "external volume ... not found" means a volume is missing.
   Run `docker volume create acc-data`, or open the dev container once for the shared volumes.
3. "Refusing to listen on 0.0.0.0" means the port is published beyond `127.0.0.1`.
   Restore the `ports` line in `compose.yaml`.
4. When `docker ps` fails inside the container, the log shows the entrypoint's socket messages.
   The socket proxy writes its own log to `/tmp/acc-docker-proxy.log` in the container.

## Testing changes to the deploy files

Run the smoke test from a terminal in the dev container:

```sh
export PATH=/usr/local/share/nvm/versions/node/v22.24.0/bin:$PATH
node deploy/smoke-test.mjs
```

The test builds `acc-test-daily:test` and runs it as the compose project `acc-test-daily` on `127.0.0.1:4397`.
It uses five empty `acc-test-*` volumes and a fixture workspace in `projects/acc-test-daily/`.
It never mounts Dave's volumes, and it never calls Vertex.
It removes everything that it created when it ends.
`docs/build/DEVELOPING.md` lists its checks.
