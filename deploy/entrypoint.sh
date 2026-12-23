#!/usr/bin/env bash
# Entrypoint of the daily instance's container (spec section 6.17).
#
# It runs as vscode and uses sudo for the two steps that need root. It then
# starts the command that it was given, which is the ACC server by default.
#
# 1. The Docker socket. compose.yaml mounts the host's socket at
#    /var/run/docker-host.sock. On Docker Desktop for Windows and macOS that
#    socket belongs to root:root with mode 660, so vscode can't use it.
#    Changing its owner would change the socket for every other container.
#    The script therefore starts socat, which offers a private copy at
#    /var/run/docker.sock that only vscode can use. The docker-outside-of-docker
#    dev container feature does the same. When vscode can already use the
#    host's socket, as on some Linux hosts, a plain link is enough.
#    socat runs with "-t 86400". By default socat closes a connection 0.5
#    seconds after one side stops sending. The docker CLI stops sending on
#    "docker exec" without -i, so socat's default cuts off the output of any
#    command that runs longer than half a second. The proxy of the
#    docker-outside-of-docker feature has that fault.
# 2. The data volume. A volume that an older image created may belong to root.
#    The script hands ACC's own data folder back to vscode. It leaves the
#    shared login volumes alone, because other containers use them too.
# 3. Git settings. The script marks every folder as a safe git directory and
#    reruns "gh auth setup-git", as the dev container's postStartCommand does.
#    ~/.gitconfig lives in the container, so a new container needs both again.
set -euo pipefail

log() { echo "acc-entrypoint: $*" >&2; }

host_sock=/var/run/docker-host.sock
sock=/var/run/docker.sock

if [ -S "$host_sock" ]; then
	if [ -r "$host_sock" ] && [ -w "$host_sock" ]; then
		sudo ln -sf "$host_sock" "$sock"
		log "vscode can use the host's Docker socket directly."
	elif [ -S "$sock" ] && [ -w "$sock" ] && pgrep -x socat >/dev/null; then
		log "the Docker socket proxy is already running."
	else
		sudo rm -f "$sock"
		# The proxy runs as root in the background. tini (compose's init: true)
		# adopts it, and it lives as long as the container.
		sudo sh -c "socat -t 86400 UNIX-LISTEN:$sock,fork,mode=600,user=vscode,backlog=128 UNIX-CONNECT:$host_sock >/tmp/acc-docker-proxy.log 2>&1 &"
		for _ in $(seq 1 50); do
			[ -S "$sock" ] && break
			sleep 0.1
		done
		if [ -S "$sock" ]; then
			log "opened the Docker socket to vscode through socat."
		else
			log "warning: the Docker socket proxy did not start. See /tmp/acc-docker-proxy.log."
		fi
	fi
elif [ -S "$sock" ] && [ -w "$sock" ]; then
	log "using the Docker socket at $sock."
else
	log "warning: no Docker socket is mounted at $host_sock. ACC can't manage containers."
fi

data_dir="${ACC_DATA_DIR:-$HOME/.local/share/agent-command-center}"
if [ -d "$data_dir" ] && [ ! -w "$data_dir" ]; then
	sudo chown "$(id -u):$(id -g)" "$data_dir"
	log "gave $data_dir to vscode."
fi

if ! git config --global --get-all safe.directory 2>/dev/null | grep -qxF '*'; then
	git config --global --add safe.directory '*'
fi
if gh auth token --hostname github.com >/dev/null 2>&1; then
	gh auth setup-git --hostname github.com || log "warning: gh auth setup-git failed."
fi

exec "$@"
