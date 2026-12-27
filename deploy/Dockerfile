# syntax=docker/dockerfile:1
#
# Image for the daily instance of Agent Command Center (ACC).
# Spec sections 6.17, 6.6 item 3, and 7. docs/build/DAILY.md explains how to
# run it, and docs/build/DEVELOPING.md explains how it relates to the dev
# container.
#
# Build it from the repo root. compose.yaml does this:
#   docker build -f deploy/Dockerfile -t agent-command-center:daily .
#
# Relation to the dev container image (spec section 6.17, item 2):
#   1. Both start from mcr.microsoft.com/devcontainers/base:bookworm with the
#      user vscode. The base image ships git 2.48 or later.
#   2. Both install the gcloud CLI the same way, and both create the same
#      volume mount targets as vscode.
#   3. The dev container gets Node 22, the GitHub CLI, and the Docker CLI from
#      dev container features. Only the devcontainer CLI or VS Code can apply
#      features, so this file installs the same tools with plain steps.
#   4. This image adds the built app, all four Linux Claude binaries, and an
#      entrypoint that opens the Docker socket to vscode.
#   5. It leaves out the Claude Code dev container feature. ACC copies its own
#      Claude binary into each project container instead.
#
# Nothing below names an architecture. Every base image publishes amd64 and
# arm64, apt picks the matching packages, and the Claude step fetches every
# Linux binary on both.

ARG BASE_IMAGE=mcr.microsoft.com/devcontainers/base:bookworm
ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------------------
# Node 22, shared by the stages below and copied into the final image.
FROM ${NODE_IMAGE} AS node

# ---------------------------------------------------------------------------
# The SDK version. It comes from package-lock.json, so the Claude binaries
# always match the SDK that npm installs. Until the SDK is a dependency, the
# build argument supplies it. This stage writes one small file. The next
# stage copies only that file, so a lockfile change that keeps the SDK
# version does not download the binaries again.
FROM node AS sdk-version
ARG CLAUDE_AGENT_SDK_VERSION=0.3.357
COPY package-lock.json deploy/claude-bins.mjs /src/
RUN node /src/claude-bins.mjs version /src/package-lock.json "${CLAUDE_AGENT_SDK_VERSION}" > /sdk-version

# ---------------------------------------------------------------------------
# The four Linux Claude binaries, each checked against the SDK's manifest.
FROM node AS claude-bins
COPY deploy/claude-bins.mjs /usr/local/lib/acc/claude-bins.mjs
COPY --from=sdk-version /sdk-version /sdk-version
RUN node /usr/local/lib/acc/claude-bins.mjs fetch "$(cat /sdk-version)" /opt/acc/claude-bin \
    && npm cache clean --force

# ---------------------------------------------------------------------------
# The commit that the image comes from, for the About section on the settings
# page (spec section 6.16, item 7). The base image has git. Only this stage
# sees .git, so the repo history never reaches the final image. A worktree's
# .git is a pointer file that git cannot follow here, so the stage writes an
# empty file, and the About section then shows "unknown".
FROM ${BASE_IMAGE} AS git-info
COPY .git /repo/.git
RUN git -c safe.directory='*' -C /repo log -1 --format='%H%n%cI' > /git-info 2>/dev/null || : > /git-info

# ---------------------------------------------------------------------------
# The app. npm ci follows the repo's .npmrc, which skips install scripts
# (docs/build/DEVELOPING.md, "Installing").
FROM node AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.base.json tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY scripts ./scripts
COPY src ./src
COPY deploy/claude-bins.mjs /usr/local/lib/acc/claude-bins.mjs
COPY --from=sdk-version /sdk-version /opt/acc/claude-bin/sdk-version
# Build with the commit from the git-info stage, drop the dev dependencies, and replace npm's own copy of the Claude
# binary with a link to the checked copy. The link saves about 330 MB.
COPY --from=git-info /git-info /git-info
RUN ACC_BUILD_COMMIT="$(sed -n 1p /git-info)" ACC_BUILD_COMMIT_DATE="$(sed -n 2p /git-info)" npm run build \
    && npm prune --omit=dev \
    && node /usr/local/lib/acc/claude-bins.mjs link-installed /app/node_modules /opt/acc/claude-bin \
    && npm cache clean --force

# ---------------------------------------------------------------------------
# The daily image.
FROM ${BASE_IMAGE}

# The devcontainers base images have shipped a Yarn apt repository whose
# signing key expired. Nothing here uses Yarn, so remove the source.
RUN rm -f /etc/apt/sources.list.d/yarn.list

# Install these from their vendors' apt repositories:
#   1. The gcloud CLI, as in .devcontainer/Dockerfile.
#   2. The Docker CLI with the buildx and compose plugins. The app drives the
#      host's Docker through the socket. The devcontainer CLI needs buildx.
#   3. The GitHub CLI.
#   4. socat, which the entrypoint uses to open the Docker socket to vscode.
# Each source takes its architecture from dpkg, so the step works on amd64
# and arm64.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg socat tzdata; \
    arch="$(dpkg --print-architecture)"; \
    codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"; \
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
        | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg; \
    echo "deb [arch=${arch} signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
        > /etc/apt/sources.list.d/google-cloud-sdk.list; \
    curl -fsSL https://download.docker.com/linux/debian/gpg \
        | gpg --dearmor -o /usr/share/keyrings/docker.gpg; \
    echo "deb [arch=${arch} signed-by=/usr/share/keyrings/docker.gpg] https://download.docker.com/linux/debian ${codename} stable" \
        > /etc/apt/sources.list.d/docker.list; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /usr/share/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=${arch} signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        google-cloud-cli docker-ce-cli docker-buildx-plugin docker-compose-plugin gh; \
    rm -rf /var/lib/apt/lists/*

# Node 22 from the official image. That image publishes amd64 and arm64.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack

# The devcontainer CLI builds a repo's own dev container (spec section 6.4).
# The dev container installs it in post-create.sh. The spikes used 0.93.0.
ARG DEVCONTAINERS_CLI_VERSION=0.93.0
RUN npm install -g "@devcontainers/cli@${DEVCONTAINERS_CLI_VERSION}" && npm cache clean --force

# Task worktrees with relative paths need git 2.48 or later (spec section
# 6.13). The base image ships it. Fail the build if a new base drops it.
RUN v="$(git --version | awk '{print $3}')"; \
    printf '%s\n%s\n' 2.48.0 "$v" | sort -V -C || { echo "git $v is older than 2.48"; exit 1; }

# The Claude binaries come before the app, so an app change does not copy
# 1.3 GB again. ACC_CLAUDE_BIN_DIR tells the session manager where they are.
# /usr/local/bin/claude links to the binary for this image's own platform.
COPY --from=claude-bins /opt/acc/claude-bin /opt/acc/claude-bin
COPY deploy/claude-bins.mjs /opt/acc/claude-bins.mjs
RUN case "$(uname -m)" in \
        x86_64) p=linux-x64 ;; \
        aarch64) p=linux-arm64 ;; \
        *) echo "unsupported machine $(uname -m)"; exit 1 ;; \
    esac; \
    ln -s "/opt/acc/claude-bin/$p/claude" /usr/local/bin/claude

COPY deploy/entrypoint.sh /opt/acc/entrypoint.sh
RUN chmod 755 /opt/acc/entrypoint.sh

# The app belongs to root, so the running app cannot change its own code.
COPY --from=build /app/package.json /opt/acc/app/package.json
COPY --from=build /app/node_modules /opt/acc/app/node_modules
COPY --from=build /app/dist /opt/acc/app/dist
# The server builds the acc-runner base image from this folder (spec section
# 6.4, item 3). It looks for it under the app root, beside dist.
COPY containers/acc-runner /opt/acc/app/containers/acc-runner

USER vscode

# Create every volume mount target as vscode, as .devcontainer/Dockerfile
# does. Docker copies a folder's owner into a new, empty volume, so a new
# volume is then owned by vscode.
RUN mkdir -p \
        /home/vscode/.claude \
        /home/vscode/.config/gh \
        /home/vscode/.config/gcloud \
        /home/vscode/.local/share/agent-command-center \
        /home/vscode/.ssh && \
    chmod 700 /home/vscode/.ssh /home/vscode/.config/gcloud

ENV NODE_ENV=production \
    ACC_CLAUDE_BIN_DIR=/opt/acc/claude-bin

WORKDIR /opt/acc/app
EXPOSE 4317
ENTRYPOINT ["/opt/acc/entrypoint.sh"]
CMD ["node", "dist/node/server/main.js"]
