#!/usr/bin/env bash
# Signs in to GitHub as both of Dave's accounts and to Google Cloud.
#
# devcontainer.json runs this script after post-create.sh. You can also run it
# by hand at any time:  bash .devcontainer/login.sh
#
# Each step is skipped when its login already works. The gh and gcloud logins
# live in named Docker volumes, so a rebuild normally skips every sign-in.
#
# The gh and gcloud volumes are shared with Dave's other dev containers. Two
# steps therefore change those containers too.
#   1. Making the personal GitHub account the active account.
#   2. Setting the gcloud project to the Vertex project.
# Each of the two steps runs only when the current value differs.
#
# Every sign-in needs a person at a browser. When the script has no terminal
# for input, it prints the commands to run instead of failing the build.
#
# ACC_SKIP_LOGIN=1 on the host makes this script read-only toward the shared
# volumes. It then checks each login and prints what a normal run would do.
# Tests use this mode.
#
# The repo is public, so Dave decided on 2026-12-24 that this script must not
# hard-code his account names or his Vertex project. The script instead reads
# ACC_GH_PERSONAL_ACCOUNT, ACC_GH_WORK_ACCOUNT, and ACC_GOOGLE_ACCOUNT from the
# repo root's git-ignored .env file. .env.example lists those keys with
# placeholder values. A key that .env does not set makes this script skip the
# step that needs it and print which key to set.

set -u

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

personal_account="$(read_env_value ACC_GH_PERSONAL_ACCOUNT)"
work_account="$(read_env_value ACC_GH_WORK_ACCOUNT)"
google_account="$(read_env_value ACC_GOOGLE_ACCOUNT)"
# devcontainer.json's containerEnv already sets ANTHROPIC_VERTEX_PROJECT_ID
# when the step runs inside this project's dev container, so that value wins
# here. This keeps the gcloud project equal to the Vertex project that Claude
# Code actually uses. The script falls back to .env's copy of the same key
# when the process has no such value.
gcp_project="${ANTHROPIC_VERTEX_PROJECT_ID:-$(read_env_value ANTHROPIC_VERTEX_PROJECT_ID)}"

if [ -z "$personal_account" ]; then
	echo "login: ACC_GH_PERSONAL_ACCOUNT is not set in .env, so the personal GitHub sign-in step is skipped."
fi
if [ -z "$work_account" ]; then
	echo "login: ACC_GH_WORK_ACCOUNT is not set in .env, so the work GitHub sign-in step is skipped."
fi
if [ -z "$google_account" ]; then
	echo "login: ACC_GOOGLE_ACCOUNT is not set in .env, so the gcloud sign-in step is skipped."
fi
if [ -z "$gcp_project" ]; then
	echo "login: ANTHROPIC_VERTEX_PROJECT_ID is not set as an environment variable or in .env, so the gcloud project step is skipped."
fi

# The "project" scope lets the github-workflow skills read project boards.
gh_login=(gh auth login --hostname github.com --git-protocol https --web --scopes project)
gcloud_login=(gcloud auth login "$google_account" --update-adc)

read_only=false
if [ "${ACC_SKIP_LOGIN:-}" = "1" ]; then
	read_only=true
	echo "login: ACC_SKIP_LOGIN=1, so this run only checks and reports."
fi

interactive=true
if [ ! -t 0 ]; then
	interactive=false
fi

pending=()

# --- Folder ownership --------------------------------------------------------
# Docker can create a mount target as root. Hand the config folders back to
# vscode so gh and gcloud can write to them.
for dir in "$HOME/.config/gh" "$HOME/.config/gcloud"; do
	if [ -d "$dir" ] && [ ! -w "$dir" ]; then
		if $read_only; then
			echo "login: $dir is not writable. A normal run would give it to vscode."
		else
			sudo chown -R "$(id -u):$(id -g)" "$dir"
		fi
	fi
done

# --- GitHub CLI --------------------------------------------------------------
# Succeeds when gh holds a token for the account. It reads hosts.yml only.
gh_has_account() {
	gh auth token --hostname github.com --user "$1" >/dev/null 2>&1
}

gh_sign_in() {
	local account=$1
	if gh_has_account "$account"; then
		echo "gh: $account is signed in."
		return
	fi
	echo "gh: $account is missing."
	if $read_only || ! $interactive; then
		pending+=("${gh_login[*]}    # choose $account in the browser")
		return
	fi
	echo "gh: signing in to github.com. Choose the account $account in the browser."
	echo "gh: if the browser is signed in to GitHub as a different account, sign out of GitHub there first."
	if "${gh_login[@]}" && gh_has_account "$account"; then
		echo "gh: $account is signed in."
	else
		echo "gh: $account is still missing."
		pending+=("${gh_login[*]}    # choose $account in the browser")
	fi
}

if [ -n "$personal_account" ]; then
	gh_sign_in "$personal_account"
fi
if [ -n "$work_account" ]; then
	gh_sign_in "$work_account"
fi

# hosts.yml records the active account as the host's "user".
if [ -n "$personal_account" ]; then
	active_account=$(gh config get user --host github.com 2>/dev/null || true)
	if [ "$active_account" = "$personal_account" ]; then
		echo "gh: $personal_account is the active account."
	elif ! gh_has_account "$personal_account"; then
		echo "gh: $personal_account can become the active account after it signs in."
	elif $read_only; then
		echo "gh: the active account is ${active_account:-unknown}. A normal run would switch it to $personal_account."
	else
		echo "gh: making $personal_account the active account. Dave's other containers share this setting."
		gh auth switch --hostname github.com --user "$personal_account" \
			|| pending+=("gh auth switch --hostname github.com --user $personal_account")
	fi
fi

if gh auth token --hostname github.com >/dev/null 2>&1; then
	# ~/.gitconfig does not survive a rebuild, so git needs gh's credential
	# helper again. This writes only to the container's ~/.gitconfig, so it
	# runs in read-only mode too.
	gh auth setup-git --hostname github.com
	# A stored token can stop working, for example after it is revoked.
	if ! gh auth status --hostname github.com >/dev/null 2>&1; then
		echo "gh: a stored GitHub login no longer works. Run 'gh auth status' to see which one."
	fi
fi

# --- gcloud ------------------------------------------------------------------
# Claude Code reaches Vertex AI through application-default credentials.
if [ -n "$google_account" ]; then
	if gcloud auth application-default print-access-token >/dev/null 2>&1; then
		echo "gcloud: application-default credentials work."
	else
		echo "gcloud: application-default credentials do not work."
		if $read_only || ! $interactive; then
			pending+=("${gcloud_login[*]}")
		else
			echo "gcloud: signing in as $google_account. This also renews application-default credentials."
			"${gcloud_login[@]}" || pending+=("${gcloud_login[*]}")
		fi
	fi
fi

if [ -n "$gcp_project" ]; then
	current_project=$(gcloud config get-value project 2>/dev/null || true)
	if [ "$current_project" = "$gcp_project" ]; then
		echo "gcloud: the project is $gcp_project."
	elif $read_only; then
		echo "gcloud: the project is ${current_project:-unset}. A normal run would set it to $gcp_project."
	else
		echo "gcloud: setting the project to $gcp_project. Dave's other containers share this setting."
		gcloud config set project "$gcp_project" --quiet \
			|| pending+=("gcloud config set project $gcp_project")
	fi
fi

# --- Report ------------------------------------------------------------------
if [ ${#pending[@]} -gt 0 ]; then
	echo
	echo "Some logins still need you. Open a terminal in VS Code and run:"
	echo "  bash .devcontainer/login.sh"
	echo "That script runs these commands:"
	for cmd in "${pending[@]}"; do
		echo "  $cmd"
	done
fi

# Never fail the container build because a login is missing.
exit 0
