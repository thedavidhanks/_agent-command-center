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

# 2. Set the global git identity for commits made in this container, from
#    GIT_USER_NAME and GIT_USER_EMAIL in the repo's git-ignored .env file.
#    Dave decided this on 2026-12-23, because the repo is public, so this
#    script must not hard-code his name and email. .env.example at the repo
#    root lists the keys. A key that .env does not set is left unchanged.
#    Each conversation that ACC starts later sets its own identity per
#    account (spec section 6.10).
env_file="$(dirname "$0")/../.env"

read_env_value() {
	# $1 is the key to read from env_file. Prints the value, or nothing when
	# the file or the key is missing. Strips a trailing CR and one layer of
	# surrounding single or double quotes.
	local key="$1" line value
	[ -f "$env_file" ] || return 0
	line="$(grep -m1 "^${key}=" "$env_file" || true)"
	[ -n "$line" ] || return 0
	value="$(printf '%s' "$line" | cut -d '=' -f 2-)"
	value="${value%$'\r'}"
	if [[ "$value" == \"*\" && "$value" == *\" ]]; then
		value="${value#\"}"
		value="${value%\"}"
	elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
		value="${value#\'}"
		value="${value%\'}"
	fi
	printf '%s' "$value"
}

git_user_name="$(read_env_value GIT_USER_NAME)"
git_user_email="$(read_env_value GIT_USER_EMAIL)"

if [ -n "$git_user_name" ]; then
	git config --global user.name "$git_user_name"
else
	echo "post-create: GIT_USER_NAME is not set in .env, so the git name was left unchanged."
fi

if [ -n "$git_user_email" ]; then
	git config --global user.email "$git_user_email"
else
	echo "post-create: GIT_USER_EMAIL is not set in .env, so the git email was left unchanged."
fi

# 3. Install the devcontainer CLI. The app uses it to build a project's own
#    dev container (spec section 6.4). The node feature installs Node after the
#    Dockerfile runs, so this step cannot live in the Dockerfile.
if ! command -v devcontainer >/dev/null 2>&1; then
	echo "post-create: installing the devcontainer CLI."
	npm install -g @devcontainers/cli
fi
echo "post-create: devcontainer CLI $(devcontainer --version) is installed."

echo "post-create: done."
