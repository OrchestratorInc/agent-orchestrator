#!/usr/bin/env bash
# `ao remote setup` copies this script to the machine and runs one step of it at a time over SSH.
#   check STEP  prints what is there, and fails when the step is not done
#   do STEP     does the step; what the tools print goes to a log
#   wait STEP   returns when the sign-in that `do` started has ended
# `ao verify` runs some of its `do` steps on a remote host that lacks what a test needs.
set -euo pipefail

# Braced so that bash reads the whole script before it runs any of it.
{
dir="$HOME/.ao/setup"
ao="$HOME/.ao/host/current/resources/daemon/ao"
mode="$1" step="$2"
shift 2

refuse() {
	printf '%s\n' "$1" >&2
	exit 1
}

check_machine() {
	[[ "$(uname -s)" == Linux ]] || refuse "it runs $(uname -s), not Linux"
	case "$(uname -m)" in
		x86_64 | aarch64 | arm64) ;;
		*) refuse "its processor is $(uname -m), not x64 or arm64" ;;
	esac
	[[ "$(id -u)" != 0 ]] || refuse 'this is its root user; connect as a user that may use sudo'
	local glibc
	glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
	[[ -n "$glibc" && "$(printf '2.34\n%s\n' "${glibc#glibc }" | sort -V | head -n1)" == 2.34 ]] ||
		refuse "it needs glibc 2.34 or newer (Ubuntu 22.04, Debian 12, Amazon Linux 2023 or newer) and has ${glibc:-none}"
	command -v apt-get >/dev/null || command -v dnf >/dev/null || refuse 'it has neither apt-get nor dnf'
	command -v sudo >/dev/null || refuse 'it has no sudo'
	systemctl --user show-environment >/dev/null 2>&1 || refuse 'it has no systemd user session, which keeps Orchestrator running'
	. /etc/os-release
	printf '%s, %s, %s processors, %s GB memory, %s GB disk free\n' "${PRETTY_NAME:-Linux}" "$(uname -m)" "$(nproc)" \
		"$(awk '/^MemTotal/ { printf "%.0f", $2 / 1048576 }' /proc/meminfo)" "$(check_disk)"
}

check_sudo() { sudo -n true 2>/dev/null; }

# Whole GB free for this user.
check_disk() { df -Pk "$HOME" | awk 'NR == 2 { printf "%d\n", $4 / 1048576 }'; }

need_curl() {
	command -v curl >/dev/null && return
	if command -v apt-get >/dev/null; then
		sudo apt-get -o DPkg::Lock::Timeout=300 update
		sudo apt-get -o DPkg::Lock::Timeout=300 install -y ca-certificates curl
	else
		sudo dnf install -y curl
	fi
}

# Asked through the user's service manager, because Orchestrator and its agents run under it and have its groups.
check_docker() {
	systemd-run --user --quiet --collect --pipe --wait /bin/sh -c \
		'version=$(docker info --format "{{.ServerVersion}}") && compose=$(docker compose version --short) && echo "$version, with Compose $compose"' 2>/dev/null
}

# no_sessions is whether the Orchestrator there runs nothing that a restart would stop. No answer counts as running.
no_sessions() {
	local sessions
	sessions="$("$ao" session ls --json)" || return 1
	grep -Eq '"data": *\[\]' <<<"$sessions" && grep -Eq '"hiddenOrchestratorCount": *0\b' <<<"$sessions"
}

# Docker publishes "3000:3000" on every address and past the machine's own firewall. With this file, only a project that names
# an address opens a port to other computers. A Docker that was there before keeps its settings.
private_ports() {
	! sudo test -e /etc/docker/daemon.json || return 0
	printf '%s\n' '{"ip": "127.0.0.1", "default-network-opts": {"bridge": {"com.docker.network.bridge.host_binding_ipv4": "127.0.0.1"}}}' >"$dir/daemon.json"
	sudo install -D -m 644 "$dir/daemon.json" /etc/docker/daemon.json
}

do_docker() {
	need_curl
	. /etc/os-release
	if ! docker --version >/dev/null 2>&1; then
		private_ports
		if [[ "$ID" == amzn ]]; then
			# Amazon's own Docker package has no Compose. Docker's packages for CentOS 9 fit Amazon Linux 2023.
			curl -fsSL https://download.docker.com/linux/centos/docker-ce.repo | sed 's/\$releasever/9/g' |
				sudo tee /etc/yum.repos.d/docker-ce.repo >/dev/null
			sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
		else
			curl -fsSL https://get.docker.com -o "$dir/get-docker.sh"
			sudo sh "$dir/get-docker.sh"
		fi
	elif ! docker compose version >/dev/null 2>&1; then
		# The first name is Docker's own package, the second Ubuntu's.
		if command -v apt-get >/dev/null; then
			sudo apt-get -o DPkg::Lock::Timeout=300 update
			sudo apt-get -o DPkg::Lock::Timeout=300 install -y docker-compose-plugin ||
				sudo apt-get -o DPkg::Lock::Timeout=300 install -y docker-compose-v2
		else
			sudo dnf install -y docker-compose-plugin
		fi
	fi
	sudo systemctl enable --now docker
	sudo usermod -aG docker "$(id -un)"
	# `ao verify` asks for this in the middle of a run, which a restart would end, and takes the new group by itself.
	[[ "${1:-}" != stay ]] || return 0
	check_docker >/dev/null && return
	# The user's service manager keeps the groups it started with, and restarting it stops the agents under it.
	if systemctl --user --quiet is-active ao-self-hosted.service && ! no_sessions; then
		printf 'restart\n' >&3
		return
	fi
	sudo systemctl restart "user@$(id -u).service"
	[[ -x "$ao" ]] || return 0
	# The next step would install Orchestrator again while it is still coming back.
	for _ in {1..60}; do
		check_orchestrator >/dev/null && return
		sleep 0.5
	done
}

# Starts Chrome with its sandbox on, which Ubuntu's AppArmor allows for /opt/google/chrome.
check_browser() {
	local version
	command -v agent-browser >/dev/null && command -v ffmpeg >/dev/null || return 1
	version="$(google-chrome-stable --version)" || return 1
	google-chrome-stable --headless --disable-gpu --dump-dom about:blank 2>/dev/null | grep -q '<html' || return 1
	printf '%s, with %s\n' "$(sed 's/ *$//' <<<"$version")" "$(agent-browser --version)"
}

# do_browser installs what `ao verify` records with: Google Chrome, ffmpeg and agent-browser. Ubuntu's own Chromium is a snap.
do_browser() {
	local release=https://github.com/vercel-labs/agent-browser/releases/download/v0.45.1
	local program=/usr/local/bin/agent-browser arch sum tmp
	command -v apt-get >/dev/null || refuse 'AO installs a recording browser on Ubuntu and Debian only'
	need_curl
	case "$(uname -m)" in
		x86_64) arch=x64 sum=02a8212b11c45807eea77cee4dd3cd394f5b7574106d3b7f9d289fc23b934603 ;;
		aarch64 | arm64) arch=arm64 sum=dfb777dc8730ed24ddbb9f832265307d3027c302660a04bd6c83f60fc7dc78c3 ;;
		*) refuse "there is no agent-browser for $(uname -m)" ;;
	esac
	# The package keeps this source, so Chrome gets its updates with the system.
	if ! command -v google-chrome-stable >/dev/null; then
		curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub -o "$dir/google-chrome.asc"
		sudo install -D -m 0644 "$dir/google-chrome.asc" /etc/apt/keyrings/google-chrome.asc
		echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main" |
			sudo tee /etc/apt/sources.list.d/google-chrome.list >/dev/null
	fi
	sudo apt-get -o DPkg::Lock::Timeout=300 update
	sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y --no-install-recommends \
		google-chrome-stable ffmpeg fonts-noto-color-emoji
	if ! echo "$sum  $program" | sha256sum --check --status 2>/dev/null; then
		tmp="$(mktemp)"
		curl -fsSL --retry 3 "$release/agent-browser-linux-$arch" -o "$tmp"
		echo "$sum  $tmp" | sha256sum --check --quiet
		sudo install -m 0755 "$tmp" "$program"
		rm -f "$tmp"
	fi
}

# $@ are programs that a project's test uses, each called like its package.
do_programs() {
	if command -v apt-get >/dev/null; then
		sudo apt-get -o DPkg::Lock::Timeout=300 update
		sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y --no-install-recommends "$@"
	else
		sudo dnf install -y "$@"
	fi
}

check_orchestrator() {
	[[ -x "$ao" ]] || return 1
	"$ao" status --json | grep -Eq '"state": *"ready"' || return 1
	"$ao" version
}

do_orchestrator() {
	check_orchestrator >/dev/null && return
	need_curl
	curl -fsSL --retry 3 https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/bootstrap-self-hosted.sh -o "$dir/bootstrap.sh"
	bash "$dir/bootstrap.sh" "$@" | sed -u -e '/^Pairing code:/d' -e '/^Password:/d'
}

# Nightly stays nightly. $1 is --nightly when the person's own computer has one: both use the same channel.
nightly() { [[ "${1:-}" == --nightly || "$("$ao" version)" == *-nightly.* ]]; }

# Prints the newest release when the Orchestrator here is older. One that was built after that release is not, such as a
# build from source. An Orchestrator that did not come with the setup script, such as an app, updates itself.
check_update() {
	local releases=releases/latest
	[[ -L "$HOME/.ao/host/current" && -f "$HOME/.config/systemd/user/ao-self-hosted.service" ]] || return 0
	! nightly "$@" || releases='releases?per_page=40'
	curl -fsSL --retry 2 --max-time 60 "https://api.github.com/repos/OrchestratorInc/agent-orchestrator/$releases" -o "$dir/releases.json"
	python3 - "$("$ao" version)" "$dir/releases.json" <<'PY'
import json, re, sys
from datetime import datetime
found = json.load(open(sys.argv[2]))
if isinstance(found, list):
    found = max((r for r in found if r['prerelease'] and not r['draft'] and re.match(r'v[\d.]+-nightly\.', r['tag_name'])),
                key=lambda r: r['published_at'], default=None)
version, built = sys.argv[1].split()[0], re.search(r' built (\S+)', sys.argv[1])
def when(text): return datetime.fromisoformat(text.replace('Z', '+00:00'))
if found and built and found['tag_name'] != 'v' + version and when(built[1]) < when(found['published_at']):
    print(found['tag_name'][1:])
PY
}

do_update() {
	local channel=() unit=ao-self-hosted-update.service
	! nightly "$@" || channel=(--nightly)
	curl -fsSL --retry 3 https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/setup-self-hosted.sh -o "$dir/update.sh"
	# The unit of the app's own Update button: the two never run at once, and a lost connection does not stop it halfway.
	systemctl --user reset-failed "$unit" 2>/dev/null || true
	rm -f -- "$dir/updater.log"
	systemd-run --user --quiet --collect --wait --unit="$unit" /bin/bash -c 'exec bash "$1" "${@:3}" >"$2" 2>&1' update \
		"$dir/update.sh" "$dir/updater.log" --upgrade "${channel[@]}" ||
		refuse "$(tail -n 1 "$dir/updater.log" 2>/dev/null || echo 'another update is running')"
}

check_account() {
	local status
	status="$("$ao" remote --json)" || return 1
	grep -Eq '"enabled": *true' <<<"$status" && grep -Eq '"accountLinked": *true' <<<"$status" || return 1
	! grep -Eq '"accountLinkRefused": *true' <<<"$status" || return 1
	printf 'linked to your Orchestrator account\n'
}

# A machine that keeps its sign-in only needs its remote access turned on.
do_account() { sign_in account "$ao" remote on --no-qr || check_account; }

# $1 and $2 are the name and email for commits, both empty when the person's own computer has none.
check_github() {
	gh auth status --hostname github.com >/dev/null 2>&1 || return 1
	git config --global --get-all credential.https://github.com.helper | grep -q 'gh auth git-credential' || return 1
	[[ -z "$2" ]] || git config user.email >/dev/null || return 1
	printf 'signed in as %s\n' "$(gh api user --jq .login)"
}

do_github() {
	if ! gh auth status --hostname github.com; then
		# At a terminal gh asks for the workflow scope by itself. Pushing a change to a GitHub Actions file needs it.
		sign_in github "$(command -v gh)" auth login --hostname github.com --scopes workflow --web
		return
	fi
	gh auth setup-git --hostname github.com
	if [[ -n "$2" ]] && ! git config user.email >/dev/null; then
		git config --global user.name "$1"
		git config --global user.email "$2"
	fi
}

# sign_in NAME COMMAND... starts a sign-in that outlives this SSH connection, waits until it shows its link and code, and
# prints both. One that still waits for the person is used again. Other links and codes in its output, such as this
# machine's address and its pairing code, are not the sign-in's. One that ends without asking says so with exit code 1.
sign_in() {
	local name="$1" out="$dir/$1.signin" line text="" link="" code="" pid asks=""
	shift
	if ! systemctl --user --quiet is-active "ao-setup-$name"; then
		: >"$out"
		systemd-run --user --quiet --collect --unit="ao-setup-$name" -p "StandardOutput=append:$out" "$@"
	fi
	pid="$(sign_in_pid "$name")"
	if ((pid)); then
		exec 5< <(exec tail -n +1 -f --pid="$pid" "$out")
		pid=$!
	else
		exec 5<"$out"
	fi
	while [[ -z "$link" || -z "$code" ]] && IFS= read -r line <&5; do
		text+="$line"$'\n'
		if [[ "$line" =~ [Oo]pen\ this\ (link|URL) ]]; then asks=1; fi
		if [[ -n "$asks" && "$line" =~ https://[^[:space:]]+ ]]; then link="${BASH_REMATCH[0]}" asks=""; fi
		if [[ "$line" =~ (one-time\ code:|shows\ the\ code)\ ([A-Za-z0-9-]+)\.?$ ]]; then code="${BASH_REMATCH[2]}"; fi
	done
	((pid == 0)) || kill "$pid" 2>/dev/null || true
	exec 5<&-
	if [[ -z "$link" || -z "$code" ]]; then
		sed '/^Pairing code:/d' <<<"$text"
		return 1
	fi
	printf 'open %s and check or enter the code %s\n' "$link" "$code" >&3
}

sign_in_pid() { systemctl --user show -p MainPID --value "ao-setup-$1"; }

wait_sign_in() {
	local pid
	pid="$(sign_in_pid "$1")"
	((pid == 0)) || tail --pid="$pid" -f /dev/null
}

# $1 is the clone URL and $2 the folder's name.
do_project() {
	local folder="$HOME/ao/projects/$2" added
	if [[ "$(git -C "$folder" config --get remote.origin.url 2>/dev/null)" != "$1" ]]; then
		mkdir -p "$HOME/ao/projects"
		GIT_TERMINAL_PROMPT=0 git clone "$1" "$folder"
	fi
	added="$("$ao" project add --path "$folder" 2>&1)" || [[ "$added" == *PATH_ALREADY_REGISTERED* ]] || refuse "$added"
}

case "$mode" in
	check) "check_$step" "$@" ;;
	wait) wait_sign_in "$step" ;;
	do)
		exec 3>&1 4>&2 9>"$dir/lock"
		# An install goes on when its SSH connection drops. A new run waits for it here.
		flock 9
		exec >"$dir/$step.log" 2>&1
		trap 'status=$?; ((status == 0)) || tr "\r" "\n" <"$dir/$step.log" | tail -n 15 >&4' EXIT
		"do_$step" "$@"
		;;
esac
exit
}
