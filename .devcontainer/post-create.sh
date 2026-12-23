#!/usr/bin/env bash
# One-time setup after the container is created.
#
# devcontainer.json runs this script as the first half of postCreateCommand.
# login.sh runs after it. The script is safe to rerun:
#   bash .devcontainer/post-create.sh

set -euo pipefail

# 1. Fix ownership of ACC's own volumes. The Dockerfile creates their mount
#    targets as vscode, so a new volume is already owned by vscode. A volume
#    that an older image created may still belong to root. The shared login
#    volumes are left alone here, because other containers use them too.
for dir in "$HOME/.local/share/agent-command-center" "$HOME/.ssh"; do
	if [ -d "$dir" ] && [ ! -w "$dir" ]; then
		sudo chown "$(id -u):$(id -g)" "$dir"
	fi
done
chmod 700 "$HOME/.ssh"

# 2. Set the global git identity for commits made in this container. Each
#    conversation that ACC starts later sets its own identity per account
#    (spec section 6.10).
git config --global user.name "David Hanks"
git config --global user.email "dphanks@gmail.com"

# 3. Install the devcontainer CLI. The app uses it to build a project's own
#    dev container (spec section 6.4). The node feature installs Node after the
#    Dockerfile runs, so this step cannot live in the Dockerfile.
if ! command -v devcontainer >/dev/null 2>&1; then
	echo "post-create: installing the devcontainer CLI."
	npm install -g @devcontainers/cli
fi
echo "post-create: devcontainer CLI $(devcontainer --version) is installed."

echo "post-create: done."
