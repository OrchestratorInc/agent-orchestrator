#!/usr/bin/env bash
# Install AO's daemon resources from a release (the desktop app, or the Linux
# arm64 host package) or a locally built host bundle.
set -euo pipefail

usage() {
	printf '%s\n' 'Usage: setup-self-hosted.sh [--nightly | --bundle PATH] [--tunnel] [--install-only | --upgrade]'
	printf '%s\n' 'Installs Orchestrator under ~/.ao/host, starts a user service, and links it to your Orchestrator account (or prints pairing details).'
	printf '%s\n' 'Downloads stable by default; --nightly downloads the newest published nightly.'
	printf '%s\n' '--upgrade replaces the release of an installed systemd or launchd host and restarts it, keeping its service, access and pairing.'
}

bundle=""
nightly=false
tunnel=false
install_only=false
upgrade=false
while (($#)); do
	case "$1" in
		--nightly) nightly=true; shift ;;
		--bundle) bundle="${2:?--bundle needs a path}"; shift 2 ;;
		--tunnel) tunnel=true; shift ;;
		--install-only) install_only=true; shift ;;
		--upgrade) upgrade=true; shift ;;
		-h|--help) usage; exit 0 ;;
		*) usage >&2; exit 2 ;;
	esac
done
if "$nightly" && [[ -n "$bundle" ]]; then
	printf '%s\n' '--nightly cannot be combined with --bundle.' >&2; exit 2
fi
if "$upgrade" && { "$install_only" || "$tunnel"; }; then
	printf '%s\n' '--upgrade cannot be combined with --install-only or --tunnel.' >&2; exit 2
fi

if [[ "$(id -u)" == 0 ]]; then
	printf '%s\n' 'Run this as the user who will own Orchestrator sessions, not as root.' >&2
	exit 1
fi

host_root="${AO_HOST_INSTALL_DIR:-$HOME/.ao/host}"
umask 077
mkdir -p "$host_root/releases"
command -v python3 >/dev/null || { printf '%s\n' 'python3 is required for host setup.' >&2; exit 1; }

# Python locks Bash's inherited fd; the lock remains while Bash holds fd 9 and
# the kernel releases it after SIGKILL. This also works when piped to bash.
lock_path="$host_root/.install.lock"
if [[ -d "$lock_path" ]]; then
	printf 'Legacy install lock directory at %s; confirm no older setup is running before removing it.\n' "$lock_path" >&2
	exit 1
fi
exec 9>> "$lock_path"
lock_state="$(python3 -c '
import fcntl, os, stat, sys
path = sys.argv[1]
opened = os.fstat(9)
named = os.lstat(path)
if not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(named.st_mode) or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino) or opened.st_uid != os.geteuid() or opened.st_mode & 0o077:
    print("unsafe")
else:
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("held")
    else:
        print("ready")
' "$lock_path")"
case "$lock_state" in
	ready) ;;
	held) printf 'Install lock is held at %s/.install.lock; another setup is running.\n' "$host_root" >&2; exit 1 ;;
	unsafe) printf 'Install lock at %s/.install.lock is not a private file owned by this user.\n' "$host_root" >&2; exit 1 ;;
	*) printf 'Cannot acquire install lock: %s\n' "$lock_state" >&2; exit 1 ;;
esac

stage="$(mktemp -d "$host_root/.setup.XXXXXX")"
cleanup() {
	rm -rf "$stage"
	exec 9>&-
}
trap cleanup EXIT

platform="$(uname -s)"
arch="$(uname -m)"
case "$platform:$arch" in
	Darwin:arm64) asset='agent-orchestrator-darwin-arm64.zip' ;;
	Darwin:x86_64) asset='agent-orchestrator-darwin-x64.zip' ;;
	Linux:x86_64) asset='agent-orchestrator-linux-x64.AppImage' ;;
	# No arm64 Linux desktop app: releases carry the headless host package instead.
	Linux:aarch64|Linux:arm64) asset='ao-host-linux-arm64.tar.gz' ;;
	*) printf 'Unsupported host platform: %s/%s\n' "$platform" "$arch" >&2; exit 1 ;;
esac
command -v git >/dev/null || { printf '%s\n' 'git is required for Orchestrator projects and worktrees.' >&2; exit 1; }
service_file="$HOME/.config/systemd/user/ao-self-hosted.service"
[[ "$platform" == Darwin ]] && service_file="$HOME/Library/LaunchAgents/dev.aoagents.self-hosted.plist"
if "$upgrade" && [[ ! -L "$host_root/current" || ! -x "$host_root/run-daemon.sh" || ! -f "$service_file" ]]; then
	printf '%s\n' '--upgrade needs a host installed as a service by this script.' >&2; exit 1
fi

# The service was installed with these. A shell that runs the upgrade may not have them.
if "$upgrade"; then
	while IFS= read -r line; do
		[[ ! "$line" =~ ^export\ (AO_DATA_DIR|AO_RUN_FILE|AO_PORT)= ]] || eval "$line"
	done < "$host_root/run-daemon.sh"
fi

extract_host_package() {
	python3 - "$1" <<'PY'
import posixpath, sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    for entry in archive:
        name = entry.name
        if (name != 'resources' and not name.startswith('resources/')) or '..' in name.split('/'):
            raise SystemExit(f'Unsafe host bundle path: {name}')
        if entry.issym():
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), entry.linkname))
            if posixpath.isabs(entry.linkname) or not target.startswith('resources/'):
                raise SystemExit(f'Unsafe host bundle link: {name}')
        elif not (entry.isfile() or entry.isdir()):
            raise SystemExit(f'Unsafe host bundle entry: {name}')
PY
	tar -xzf "$1" -C "$stage"
	resources="$stage/resources"
}

if [[ -n "$bundle" ]]; then
	[[ -f "$bundle" ]] || { printf 'Bundle not found: %s\n' "$bundle" >&2; exit 1; }
	extract_host_package "$bundle"
else
	command -v curl >/dev/null || { printf '%s\n' 'curl is required.' >&2; exit 1; }
	metadata="$stage/release.json"
	release_api='https://api.github.com/repos/OrchestratorInc/agent-orchestrator/releases/latest'
	"$nightly" && release_api='https://api.github.com/repos/OrchestratorInc/agent-orchestrator/releases?per_page=100'
	curl -fsSL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$release_api" -o "$metadata"
	asset_info="$(python3 - "$metadata" "$asset" "$nightly" <<'PY'
import json, re, sys
release = json.load(open(sys.argv[1]))
if sys.argv[3] == 'true':
    candidates = [r for r in release if r.get('prerelease') and not r.get('draft')
                  and '-nightly.' in r.get('tag_name', '') and r.get('published_at')]
    if not candidates:
        raise SystemExit('No published nightly release found.')
    release = max(candidates, key=lambda r: r['published_at'])
item = next((a for a in release.get('assets', []) if a['name'] == sys.argv[2]), None)
if not item or not re.fullmatch(r'sha256:[0-9a-f]{64}', item.get('digest') or ''):
    hint = ('; this release predates Linux arm64 support: build from source with'
            ' bootstrap-self-hosted.sh --source-ref main, or pass --bundle') if sys.argv[2].startswith('ao-host-') else ''
    raise SystemExit(f'No verified release asset: {sys.argv[2]}{hint}')
print(f"Downloading Orchestrator release: {release['tag_name']}", file=sys.stderr)
print(item['browser_download_url'])
print(item['digest'][7:])
PY
)"
	url="${asset_info%%$'\n'*}"
	digest="${asset_info#*$'\n'}"
	archive="$stage/$asset"
	curl -fL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$url" -o "$archive"
	if command -v shasum >/dev/null; then
		actual="$(shasum -a 256 "$archive" | awk '{print $1}')"
	else
		actual="$(sha256sum "$archive" | awk '{print $1}')"
	fi
	[[ "$actual" == "$digest" ]] || { printf '%s\n' 'Release SHA-256 mismatch.' >&2; exit 1; }
	if [[ "$asset" == *.tar.gz ]]; then
		extract_host_package "$archive"
	else
		if [[ "$platform" == Darwin ]]; then
			ditto -x -k "$archive" "$stage/extracted"
		else
			mkdir "$stage/extracted"
			(cd "$stage/extracted" && chmod +x "$archive" && "$archive" --appimage-extract >/dev/null)
		fi
		mapfile_path="$(find "$stage/extracted" \( -path '*/resources/daemon/ao' -o -path '*/Resources/daemon/ao' \) -type f -print -quit)"
		[[ -n "$mapfile_path" ]] || { printf '%s\n' 'Orchestrator daemon missing from release artifact.' >&2; exit 1; }
		resources="$(dirname "$(dirname "$mapfile_path")")"
	fi
fi

ao="$resources/daemon/ao"
node="$resources/acp-runtime/node/bin/node"
adapter="$resources/acp-runtime/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
for required in "$ao" "$node" "$adapter"; do
	[[ -f "$required" ]] || { printf 'Incomplete Orchestrator host package: %s\n' "$required" >&2; exit 1; }
done
"$ao" version >/dev/null
if "$ao" remote --help >/dev/null 2>&1; then
	status=(remote)
	pair=(remote pair)
	share=(remote on --lan-only)
	login=(remote on)
elif "$ao" remote-host --help >/dev/null; then
	status=(remote-host status)
	pair=(remote-host pair)
	share=(remote-host enable)
	login=(remote-host link)
else
	printf '%s\n' 'This Orchestrator build predates self-hosted remote support; use --bundle from this PR.' >&2
	exit 1
fi
"$node" --version >/dev/null

# Do not attach a second service to a daemon owned by another AO installation.
status="$("$ao" status --json)"
state="$(printf '%s' "$status" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("state", ""))')"
if [[ "$state" == ready ]]; then
	current_exe="$(printf '%s' "$status" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("executablePath", ""))')"
	real_root="$(cd "$host_root" 2>/dev/null && pwd -P || printf '%s' "$host_root")"
	[[ "$current_exe" == "$real_root"/* ]] && current_exe="$host_root/${current_exe#"$real_root"/}"
	case "$current_exe" in
		"$host_root"/releases/*/resources/daemon/ao|"$host_root"/current/resources/daemon/ao) ;;
		*) printf 'Another Orchestrator daemon is already running: %s. Stop it before setting up this host.\n' "$current_exe" >&2; exit 1 ;;
	esac
elif [[ "$state" != stopped && "$state" != stale ]]; then
	printf 'An Orchestrator daemon is already present but not ready (%s); resolve it before host setup.\n' "$state" >&2
	exit 1
fi

if [[ "$platform" == Linux ]] && ! "$install_only"; then
	command -v systemctl >/dev/null || { printf '%s\n' 'systemd user services are required; use --install-only for another service manager.' >&2; exit 1; }
	systemctl --user show-environment >/dev/null 2>&1 || { printf '%s\n' 'systemd user services are unavailable; use --install-only for another service manager.' >&2; exit 1; }
fi
if [[ -e "$host_root/current" && ! -L "$host_root/current" ]]; then
	printf 'Refusing to replace non-symlink: %s/current\n' "$host_root" >&2
	exit 1
fi
previous_target="$(readlink "$host_root/current" 2>/dev/null || true)"
previous_release="$previous_target"
prune_allowed=true
if [[ "$previous_release" == releases/* && "${previous_release#releases/}" =~ ^[0-9]{14}-[0-9]+$ ]]; then
	previous_release="$host_root/$previous_release"
elif [[ -n "$previous_release" ]]; then
	previous_name="${previous_release#"$host_root"/releases/}"
	[[ "$previous_name" != "$previous_release" && "$previous_name" =~ ^[0-9]{14}-[0-9]+$ ]] || prune_allowed=false
fi
running_release=""
if [[ "$state" == ready ]]; then
	case "$current_exe" in
		"$host_root"/releases/*/resources/daemon/ao) running_release="${current_exe%/resources/daemon/ao}" ;;
		"$host_root"/current/resources/daemon/ao) running_release="$previous_release" ;;
	esac
fi

release="$host_root/releases/$(date +%Y%m%d%H%M%S)-$$"
mkdir -p "$release/resources"
cp -R "$resources/daemon" "$resources/acp-runtime" "$release/resources/"
# Packages up to 0.16 still need the tmux they bring.
[[ ! -d "$resources/tmux" ]] || cp -R "$resources/tmux" "$release/resources/"
prune_old_releases() {
	[[ "$prune_allowed" == true ]] || return 0
	for old in "$host_root"/releases/*; do
		[[ -d "$old" && ! -L "$old" && "${old##*/}" =~ ^[0-9]{14}-[0-9]+$ ]] || continue
		[[ "$old" == "$release" || "$old" == "$previous_release" || "$old" == "$running_release" ]] && continue
		rm -rf -- "$old"
	done
}
printf 'Installed Orchestrator host at %s\n' "$release"

install_cli_link() {
	[[ -z "${AO_HOST_INSTALL_DIR:-}" ]] || return 0
	local link="$HOME/.local/bin/ao" target="$host_root/current/resources/daemon/ao"
	mkdir -p "$(dirname "$link")"
	if [[ ! -e "$link" && ! -L "$link" ]] || [[ -L "$link" && "$(readlink "$link")" == "$target" ]]; then
		ln -sfn "$target" "$link"
	else
		printf 'Existing %s left unchanged; use %s directly.\n' "$link" "$target" >&2
	fi
}

if "$install_only"; then
	ln -sfn "$release" "$host_root/current"
	install_cli_link
	prune_old_releases
	printf 'Start with: %s/resources/daemon/ao daemon\n' "$host_root/current"
	exit 0
fi

# A new release can change the database, and the previous one then refuses it. So a failed update needs the old database too.
database="${AO_DATA_DIR:-$HOME/.ao/data}/ao.db"
database_copy="${database%/*}/backups/ao-before-host-update.db"
keep_database() {
	[[ -n "$previous_target" && -f "$database" ]] || return 0
	mkdir -p "${database_copy%/*}"
	rm -f -- "$database_copy"
	(umask 077 && python3 - "$database" "$database_copy" <<'PY'
import pathlib, sqlite3, sys
source = sqlite3.connect(pathlib.Path(sys.argv[1]).absolute().as_uri() + '?mode=ro', uri=True)
target = sqlite3.connect(sys.argv[2])
source.backup(target)
target.close()
PY
	) || { rm -f -- "$database_copy"; return 1; }
}
restore_database() {
	[[ -f "$database_copy" ]] || return 0
	rm -f -- "$database-wal" "$database-shm"
	mv -f -- "$database_copy" "$database"
}
rm -f -- "$database_copy"
no_copy='Not updated: the database could not be copied first. Check the free disk space.'

runner="$host_root/run-daemon.sh"
if ! "$upgrade"; then
# A daemon launched by a service must see the same harness tools as this shell.
service_path="$HOME/.local/bin:$HOME/.ao/bin:$host_root/current/resources/acp-runtime/node/bin:$PATH"
printf '#!/usr/bin/env bash\nexport PATH=%q\n' "$service_path" > "$runner"
for name in AO_DATA_DIR AO_RUN_FILE AO_PORT; do
	if [[ -n "${!name-}" ]]; then
		printf 'export %s=%q\n' "$name" "${!name}" >> "$runner"
	fi
done
printf 'exec %q daemon\n' "$host_root/current/resources/daemon/ao" >> "$runner"
chmod 700 "$runner"
fi

if [[ "$platform" == Linux ]]; then
	if ! "$upgrade"; then
	unit_dir="$HOME/.config/systemd/user"
	mkdir -p "$unit_dir"
	escaped_runner="${runner//%/%%}"
	escaped_runner="${escaped_runner//\\/\\\\}"
	escaped_runner="${escaped_runner//\"/\\\"}"
	# Intentional KillMode=process: a cgroup kill would stop sessions the next daemon must adopt.
	printf '[Unit]\nDescription=Orchestrator self-hosted daemon\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart="%s"\nKillMode=process\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n' \
		"$escaped_runner" > "$unit_dir/ao-self-hosted.service"
	systemctl --user daemon-reload
	systemctl --user enable ao-self-hosted.service
	fi
	restore_previous_service() {
		if [[ -z "$previous_target" ]]; then
			if ! systemctl --user disable --now ao-self-hosted.service; then
				printf '%s\n' 'Could not stop and disable the failed Orchestrator service.' >&2
			fi
			rm -- "$host_root/current"
			return
		fi
		systemctl --user stop ao-self-hosted.service || true
		restore_database
		ln -sfn "$previous_target" "$host_root/current"
		if ! systemctl --user restart ao-self-hosted.service; then
			printf 'Previous Orchestrator release restored at %s/current, but its service did not restart.\n' "$host_root" >&2
		fi
	}
	if [[ -n "$previous_target" ]]; then
		systemctl --user stop ao-self-hosted.service || true
		keep_database || { restore_previous_service; printf '%s\n' "$no_copy" >&2; exit 1; }
	fi
	ln -sfn "$release" "$host_root/current"
	if ! systemctl --user restart ao-self-hosted.service; then
		restore_previous_service
		printf '%s\n' 'Orchestrator service restart failed; inspect the service logs.' >&2
		exit 1
	fi
	if command -v loginctl >/dev/null && [[ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]]; then
		printf 'To keep Orchestrator running after logout: sudo loginctl enable-linger %s\n' "$(id -un)" >&2
	fi
else
	plist="$HOME/Library/LaunchAgents/dev.aoagents.self-hosted.plist"
	mkdir -p "$(dirname "$plist")" "$host_root/logs"
	if ! "$upgrade"; then
	AO_HOST_PLIST="$plist" AO_HOST_RUNNER="$runner" AO_HOST_LOG_DIR="$host_root/logs" python3 - <<'PY'
import os, plistlib
data = {
    'Label': 'dev.aoagents.self-hosted',
    'ProgramArguments': [os.environ['AO_HOST_RUNNER']],
    'RunAtLoad': True,
    'KeepAlive': True,
    'StandardOutPath': os.path.join(os.environ['AO_HOST_LOG_DIR'], 'daemon.log'),
    'StandardErrorPath': os.path.join(os.environ['AO_HOST_LOG_DIR'], 'daemon.err'),
}
with open(os.environ['AO_HOST_PLIST'], 'wb') as f:
    plistlib.dump(data, f)
PY
	fi
	restore_previous_launch_agent() {
		launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
		if [[ -z "$previous_target" ]]; then
			rm -- "$host_root/current" "$plist"
			return
		fi
		restore_database
		ln -sfn "$previous_target" "$host_root/current"
		if ! launchctl bootstrap "gui/$(id -u)" "$plist"; then
			printf 'Previous Orchestrator release restored at %s/current, but its LaunchAgent did not start.\n' "$host_root" >&2
		fi
	}
	launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
	keep_database || { restore_previous_launch_agent; printf '%s\n' "$no_copy" >&2; exit 1; }
	ln -sfn "$release" "$host_root/current"
	if ! launchctl bootstrap "gui/$(id -u)" "$plist"; then
		restore_previous_launch_agent
		printf '%s\n' 'Orchestrator LaunchAgent start failed; inspect its logs.' >&2
		exit 1
	fi
fi

ready_attempts=20
"$upgrade" && ready_attempts=180
for ((attempt = 1; attempt <= ready_attempts; attempt++)); do
	# One that cannot answer is not ready; it must not end this script before the previous release is back.
	status="$("$host_root/current/resources/daemon/ao" status --json)" || status=""
	state="$(printf '%s' "$status" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("state", ""))' 2>/dev/null)" || state=""
	[[ "$state" == ready ]] && break
	sleep 1
done
[[ "$state" == ready ]] || {
	if [[ "$platform" == Linux ]]; then
		restore_previous_service
	else
		restore_previous_launch_agent
	fi
	printf '%s\n' 'Orchestrator service did not become ready; inspect the service logs.' >&2
	exit 1
}
rm -f -- "$database_copy"
if "$upgrade"; then
	install_cli_link
	prune_old_releases
	printf 'Updated Orchestrator host to %s\n' "$("$host_root/current/resources/daemon/ao" version)"
	exit 0
fi

args=("${share[@]}")
"$tunnel" && args=(remote-host enable --tunnel-only)
enable_output="$("$host_root/current/resources/daemon/ao" "${args[@]}")"
addresses=()
password=""
while IFS= read -r line; do
	case "$line" in
		"Address: "*) addresses+=("$line") ;;
		"Password: "*) password="${line#Password: }" ;;
		# A fresh code is printed with the pairing details at the end.
		"Pairing code: "* | "One device can use it"*) ;;
		*) printf '%s\n' "$line" ;;
	esac
done <<< "$enable_output"
install_cli_link
prune_old_releases
if "$tunnel" && [[ "$enable_output" != *"Address: https://"* ]]; then
	address=""
	for attempt in {1..60}; do
		[[ "$enable_output" == *"Tunnel unavailable:"* ]] && break
		if status_output="$("$host_root/current/resources/daemon/ao" "${status[@]}" 2>/dev/null)"; then
			while IFS= read -r line; do
				if [[ "$line" == "Address: https://"* ]]; then
					address="$line"
					break
				fi
			done <<< "$status_output"
			[[ "$status_output" == *"Tunnel unavailable:"* ]] && break
		fi
		[[ -n "$address" ]] && break
		sleep 1
	done
	if [[ -n "$address" ]]; then
		addresses+=("$address")
	else
		printf '\nTunnel address is not ready. On this host, run: %s %s\n' "$host_root/current/resources/daemon/ao" "${status[*]}"
		printf '%s\n' 'Add the host on your laptop once status shows its HTTPS address.'
		exit 1
	fi
fi
# At a terminal, sign in from any device instead of copying a password: the
# host then appears on every desktop and phone signed in to that AO account.
# A release without `link`, or a sign-in that does not finish, falls back to
# the pairing details below.
# Without a terminal (an agent over SSH), say how to link instead.
# A release without `link` exits 0 for it too, printing its parent's help, so
# look for a flag only `link` has.
link_help="$("$host_root/current/resources/daemon/ao" "${login[@]}" --help 2>/dev/null || true)"
# An upgrade of a linked host keeps its account; its devices already list it.
if "$tunnel" && [[ "$enable_output" == *"Linked to an Orchestrator account"* || "$enable_output" == *"Linked to an AO account"* ]]; then
	printf '\n%s\n' "${addresses[@]}"
	exit 0
fi
if "$tunnel" && [[ "$link_help" == *--no-qr* ]]; then
	if [[ -t 1 ]]; then
		printf '\n%s\n' 'Press Ctrl-C to skip signing in and see the pairing details instead.'
		# Ctrl-C ends only the sign-in; this script goes on to the details.
		trap ':' INT
		linked=true
		"$host_root/current/resources/daemon/ao" "${login[@]}" || linked=false
		trap - INT
		"$linked" && exit 0
	fi
	printf '\nThe host is not linked to an Orchestrator account. To link it, run: %s %s\n' "$host_root/current/resources/daemon/ao" "${login[*]}"
	printf '%s\n' 'Or pair it by hand with these details.'
fi
# A one-time pairing code, made now so its 10 minutes start here. A release
# without `pair` prints its parent's help, and the password is shown instead.
code=""
if pair_output="$("$host_root/current/resources/daemon/ao" "${pair[@]}" 2>/dev/null)"; then
	while IFS= read -r line; do
		[[ "$line" == "Pairing code: "* ]] && code="${line#Pairing code: }"
	done <<< "$pair_output"
fi
printf '\nPair this host\n\n'
printf '%s\n' "${addresses[@]}"
if [[ -n "$code" ]]; then
	printf '\nPairing code: %s\n' "$code"
	printf 'One device can use it, within 10 minutes. For another, run: %s %s\n\n' "$host_root/current/resources/daemon/ao" "${pair[*]}"
else
	printf '\nPassword: %s\n\n' "$password"
fi
printf 'On your laptop: Settings → Remote hosts → Add host.\n'
