# acc-runner: the base image of every ACC container (spec section 6.4, item 3).
#
# The image builds on amd64 (Windows desktop) and on arm64 (Apple silicon Mac).
# Nothing below names an architecture:
#   1. The base image and the node image publish both architectures, and
#      Docker picks the one that matches the machine.
#   2. Each apt source takes its architecture from dpkg --print-architecture.
#
# devcontainers/base:bookworm ships git 2.48 or later. Plain Debian 12 ships
# git 2.39, which is too old for relative worktree paths (spec section 6.13).
FROM node:22-bookworm-slim AS node

FROM mcr.microsoft.com/devcontainers/base:bookworm

LABEL org.opencontainers.image.title="acc-runner" \
      org.opencontainers.image.description="Base image for Agent Command Center containers"

# The devcontainers base images have shipped a Yarn apt source whose signing
# key expired. That source makes every apt-get update fail, so remove it.
RUN rm -f /etc/apt/sources.list.d/yarn.list

# Node 22 from the official image for the same architecture.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && \
    ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && \
    node --version && npm --version

# The GitHub CLI from GitHub's apt repository and the gcloud CLI from
# Google's apt repository, each with a signed-by keyring.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg && \
    install -d -m 0755 /etc/apt/keyrings && \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list && \
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
        | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
        > /etc/apt/sources.list.d/google-cloud-sdk.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends gh google-cloud-cli && \
    rm -rf /var/lib/apt/lists/*

# The user is vscode with UID 1000, which the base image creates. Dave's
# shared volumes store absolute paths under /home/vscode.
USER vscode

# Create every mount target as vscode. Docker copies a folder's owner into a
# new, empty volume, so each new volume is then owned by vscode.
#   1. ~/.claude receives claude-code-config.
#   2. ~/.config/gh receives the project's GitHub login volume.
#   3. ~/.config/gcloud receives gcloud-config.
#   4. ~/.sf receives sf-config for the Salesforce template.
#   5. ~/.config/acc-bitbucket receives bitbucket-config for the Bitbucket add-on.
#   6. /tmp/acc receives the Claude binary that ACC copies in (spec section 6.6).
RUN mkdir -p \
        /home/vscode/.claude \
        /home/vscode/.config/gh \
        /home/vscode/.config/gcloud \
        /home/vscode/.sf \
        /home/vscode/.config/acc-bitbucket \
        /tmp/acc && \
    chmod 700 /home/vscode/.config/gcloud

WORKDIR /home/vscode

# ACC keeps the container alive and reaches it through docker exec.
CMD ["sleep", "infinity"]
