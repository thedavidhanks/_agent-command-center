# Dev container image for Agent Command Center (ACC).
# Section 7 of docs/superpowers/specs/2026-12-22-agent-command-center-design.md
# describes it.
#
# The image builds on amd64 (Windows desktop) and on arm64 (Apple silicon Mac).
# Nothing below names an architecture. The base image publishes both, and apt
# picks the matching packages.

# The user is vscode with UID 1000. Dave's shared volumes store absolute paths
# under /home/vscode, so a different user would break the plugin paths in the
# shared Claude volume. This image ships git 2.48 or later, which task
# worktrees with relative paths need.
FROM mcr.microsoft.com/devcontainers/base:bookworm

# The devcontainers base images have shipped a Yarn apt repository whose
# signing key expired. That repository makes every "apt-get update" fail.
# Nothing here uses Yarn, so remove the source. The command does nothing when
# the file is absent.
RUN rm -f /etc/apt/sources.list.d/yarn.list

# Install the gcloud CLI from Google's apt repository, with a signed-by keyring
# as Google's docs show. The repository publishes amd64 and arm64 packages.
# dpkg reports the image's own architecture, so the same line works on both.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg && \
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
        | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
        > /etc/apt/sources.list.d/google-cloud-sdk.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends google-cloud-cli && \
    rm -rf /var/lib/apt/lists/*

USER vscode

# Create every volume mount target as vscode before devcontainer.json mounts
# anything. Docker copies a folder's owner into a new, empty volume, so each
# new volume is then owned by vscode. Without this step a new volume would be
# owned by root, and the tools could not write to it.
#   1. ~/.claude receives claude-code-config (Claude Code state).
#   2. ~/.config/gh receives gh-config (both GitHub logins).
#   3. ~/.config/gcloud receives gcloud-config (gcloud and Vertex logins).
#   4. ~/.local/share/agent-command-center receives acc-data-dev (SQLite).
#   5. ~/.ssh receives acc-ssh (the NAS key). ssh refuses keys in a folder
#      that other users can read, so the folder gets mode 700.
RUN mkdir -p \
        /home/vscode/.claude \
        /home/vscode/.config/gh \
        /home/vscode/.config/gcloud \
        /home/vscode/.local/share/agent-command-center \
        /home/vscode/.ssh && \
    chmod 700 /home/vscode/.ssh
