#!/bin/sh
# Orchestrator CLI installer: the `ao` command and its daemon, no desktop app.
# shellcheck disable=SC2020 # tr maps several separators to newlines on purpose.
#
#   curl -fsSL https://orchestrator.inc/cli/install.sh | sh
#   curl -fsSL https://orchestrator.inc/cli/install.sh | sh -s -- --nightly
#
# Downloads the headless host package for this machine (macOS or Linux, arm64
# or x64) from the latest GitHub release, checks its SHA-256, installs it under
# ~/.ao/host and writes ~/.local/bin/ao, a two-line script that runs it. No
# sudo, nothing outside ~/.ao and that one file. Safe to re-run: each run
# installs the newest release next to the old one and switches
# ~/.ao/host/current to it.
#
# Then run `ao setup` in your repository.
#
# Source: scripts/install.sh in github.com/OrchestratorInc/agent-orchestrator.
# orchestrator.inc serves a byte-identical copy (ao-landing public/cli/install.sh).
#
# Options:
#   --nightly         install the newest nightly instead of the latest stable
#   --version X.Y.Z   install that release (e.g. 0.15.9 or v0.15.9)
#   --bundle FILE     install a local ao-host-<os>-<arch>.tar.gz (no download)
#   --sha256 HEX      with --bundle: refuse it unless its SHA-256 matches
#   -h, --help        show this help
#
# Environment (all optional):
#   AO_INSTALL_BIN_DIR   where `ao` goes (default: ~/.local/bin)
#   AO_INSTALL_BASE_URL  release download base, for mirrors and tests
#                        (default: https://github.com/OrchestratorInc/agent-orchestrator/releases)
#   AO_INSTALL_API_URL   release API base (default: https://api.github.com/repos/OrchestratorInc/agent-orchestrator)

set -eu

REPO_URL="${AO_INSTALL_BASE_URL:-https://github.com/OrchestratorInc/agent-orchestrator/releases}"
API_URL="${AO_INSTALL_API_URL:-https://api.github.com/repos/OrchestratorInc/agent-orchestrator}"
HOST_ROOT="${HOME:?HOME is not set}/.ao/host"
BIN_DIR="${AO_INSTALL_BIN_DIR:-$HOME/.local/bin}"

if [ -t 2 ]; then
	BOLD="$(printf '\033[1m')"; GREEN="$(printf '\033[32m')"; RED="$(printf '\033[31m')"; RESET="$(printf '\033[0m')"
else
	BOLD=''; GREEN=''; RED=''; RESET=''
fi
say() { printf '%s==>%s %s\n' "$GREEN" "$RESET" "$1" >&2; }
warn() { printf '%swarning:%s %s\n' "$RED" "$RESET" "$1" >&2; }
die() { printf '%serror:%s %s\n' "$RED" "$RESET" "$1" >&2; exit 1; }

channel=stable
version=""
bundle=""
bundle_sha=""
while [ $# -gt 0 ]; do
	case "$1" in
		--nightly) channel=nightly ;;
		--version) [ $# -ge 2 ] && [ -n "$2" ] || die "--version needs a value"; version="${2#v}"; channel=version; shift ;;
		--version=*) version="${1#--version=}"; version="${version#v}"; [ -n "$version" ] || die "--version needs a value"; channel=version ;;
		--bundle) [ $# -ge 2 ] && [ -n "$2" ] || die "--bundle needs a file"; bundle="$2"; shift ;;
		--bundle=*) bundle="${1#--bundle=}"; [ -n "$bundle" ] || die "--bundle needs a file" ;;
		--sha256) [ $# -ge 2 ] && [ -n "$2" ] || die "--sha256 needs a value"; bundle_sha="$2"; shift ;;
		--sha256=*) bundle_sha="${1#--sha256=}"; [ -n "$bundle_sha" ] || die "--sha256 needs a value" ;;
		-h|--help)
			printf '%s\n' 'Usage: install.sh [--nightly | --version X.Y.Z | --bundle FILE [--sha256 HEX]]' \
				'Installs the Orchestrator CLI (ao) under ~/.ao/host and writes ~/.local/bin/ao.' \
				'Then run: ao setup'
			exit 0 ;;
		*) die "unknown option: $1 (see --help)" ;;
	esac
	shift
done
[ -z "$bundle" ] || [ "$channel" = stable ] || die "--bundle cannot be combined with --nightly or --version"
[ -z "$bundle_sha" ] || [ -n "$bundle" ] || die "--sha256 only applies to --bundle"

# --- platform -------------------------------------------------------------
os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
	Darwin) os=darwin ;;
	Linux) os=linux ;;
	MINGW*|MSYS*|CYGWIN*|Windows_NT)
		die "Windows is not supported by this installer yet. Install the desktop app: https://orchestrator.inc/download" ;;
	*) die "unsupported OS: $os (supported: macOS and Linux)" ;;
esac
case "$arch" in
	arm64|aarch64) arch=arm64 ;;
	x86_64|amd64) arch=x64 ;;
	*) die "unsupported CPU: $arch (supported: arm64 and x64)" ;;
esac
# A shell under Rosetta reports x86_64 on an Apple silicon Mac; use the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
	arch=arm64
fi
target="$os-$arch"
asset="ao-host-$target.tar.gz"

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but was not found"; }
need uname; need tar; need gzip; need mkdir; need ln; need mv; need rm
[ -n "$bundle" ] || need curl

sha256_of() {
	if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
	elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
	elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk '{print $NF}'
	else die "no SHA-256 tool found (shasum, sha256sum or openssl)"
	fi
}

# Downloads run as a waited-on child: a shell runs its INT/TERM trap only after a
# foreground command ends, so a killed install would otherwise keep downloading
# (and hold the lock) until curl finished. The trap stops the child instead.
child=""
run_child() {
	"$@" &
	child=$!
	child_rc=0
	wait "$child" || child_rc=$?
	child=""
	return "$child_rc"
}
fetch() { # url output
	run_child curl -fsSL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 -o "$2" "$1"
}
exists() { # url: a HEAD request, nothing downloaded
	run_child curl -fsIL --retry 2 --connect-timeout 20 -o /dev/null "$1"
}
stop_child() { [ -z "$child" ] || kill "$child" 2>/dev/null || true; }

# --- lock and staging under ~/.ao/host ------------------------------------
umask 077
mkdir -p "$HOST_ROOT/releases"
[ ! -e "$HOST_ROOT/current" ] || [ -L "$HOST_ROOT/current" ] || die "$HOST_ROOT/current exists and is not a link; move it away first"

# The lock is a symlink whose target is the holder's pid: `ln -s` creates it
# and records the pid in one step, so no other install sees a lock without one.
lock="$HOST_ROOT/.cli-install.lock"
reclaim="$lock.reclaim"
stage=""
# Installed before any lock is taken: removes only what this install made.
cleanup() {
	[ -z "$stage" ] || rm -rf "$stage"
	[ -z "${next_link:-}" ] || rm -f "$next_link"
	[ -z "${tmp_link:-}" ] || rm -f "$tmp_link"
	for l in "$reclaim" "$lock"; do
		[ "$(readlink "$l" 2>/dev/null || true)" != "$$" ] || rm -f "$l"
	done
}
trap cleanup EXIT
trap 'stop_child; exit 130' INT
trap 'stop_child; exit 143' TERM
if ! ln -s "$$" "$lock" 2>/dev/null; then
	holder="$(readlink "$lock" 2>/dev/null || true)"
	case "$holder" in
		''|*[!0-9]*) die "the install lock at $lock is not one this installer made; remove it if no install is running" ;;
	esac
	kill -0 "$holder" 2>/dev/null && die "another install (pid $holder) is running; wait for it to finish"
	# Stale: its installer is gone. Only one install may reclaim it: take a
	# second lock the same way, check the holder again under it, then replace.
	ln -s "$$" "$reclaim" 2>/dev/null || die "another install is reclaiming the lock at $lock; wait for it to finish (or, if none is running, remove $reclaim)"
	holder="$(readlink "$lock" 2>/dev/null || true)"
	if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
		rm -f "$reclaim"
		die "another install (pid $holder) is running; wait for it to finish"
	fi
	rm -f "$lock"
	taken=true
	ln -s "$$" "$lock" 2>/dev/null || taken=false
	rm -f "$reclaim"
	"$taken" || die "another install took the lock at $lock; wait for it to finish"
fi
stage="$(mktemp -d "$HOST_ROOT/.install.XXXXXX")"

# --- download and verify --------------------------------------------------
archive="$stage/$asset"

# Prints the SHA-256 the release API lists for $asset in release JSON $1, if any.
api_digest() {
	# One JSON member per line, pretty or minified.
	tr ',{}[]' '\n\n\n\n\n' < "$1" | awk -v name="\"$asset\"" '
		/"name": *"/ { found = (index($0, name) > 0) }
		found && /"digest": *"sha256:/ { if (match($0, /sha256:[0-9a-f]+/)) { print substr($0, RSTART + 7, 64); exit } }
	'
}

# Sets $tag to the newest nightly that carries $asset. Runs in this shell, not in
# $(...), so its errors and the interrupt trap behave like the rest.
newest_nightly() {
	fetch "$API_URL/releases?per_page=30" "$stage/releases.json" || die "could not list releases from $API_URL"
	tags="$(tr ',{}[]' '\n\n\n\n\n' < "$stage/releases.json" | sed -n 's/.*"tag_name": *"\([^"]*-nightly\.[^"]*\)".*/\1/p')"
	for tag in $tags; do
		exists "$REPO_URL/download/$tag/$asset" && return 0
	done
	die "no nightly release has $asset yet"
}

if [ -n "$bundle" ]; then
	[ -f "$bundle" ] || die "bundle not found: $bundle"
	cp "$bundle" "$archive"
	label="local bundle $bundle"
	expected="$bundle_sha"
else
	case "$channel" in
		stable) base="$REPO_URL/latest/download"; label="latest release" ;;
		nightly)
			say "Looking up the newest nightly"
			newest_nightly
			base="$REPO_URL/download/$tag"; label="nightly $tag" ;;
		version) tag="v$version"; base="$REPO_URL/download/$tag"; label="release $tag" ;;
	esac
	say "Downloading Orchestrator for $target ($label)"
	if ! fetch "$base/$asset" "$archive"; then
		die "could not download $asset from $base. If this release predates the CLI-only install, use the desktop app (https://orchestrator.inc/download) or try --nightly."
	fi
	expected=""
	if fetch "$base/$asset.sha256" "$stage/asset.sha256" 2>/dev/null; then
		expected="$(awk 'NR == 1 {print $1}' "$stage/asset.sha256")"
	else
		# Older releases have no .sha256 file; GitHub's release API lists a digest for every asset.
		release_json="$stage/release.json"
		case "$channel" in
			stable) fetch "$API_URL/releases/latest" "$release_json" || true ;;
			*) fetch "$API_URL/releases/tags/$tag" "$release_json" || true ;;
		esac
		[ ! -s "$release_json" ] || expected="$(api_digest "$release_json")"
	fi
	[ -n "$expected" ] || die "no SHA-256 published for $asset; refusing to install an unverified download"
fi

actual="$(sha256_of "$archive")"
if [ -n "$expected" ]; then
	expected="$(printf '%s' "$expected" | tr 'A-F' 'a-f')"
	[ "$actual" = "$expected" ] || die "SHA-256 mismatch for $asset (expected $expected, got $actual)"
	say "Checksum OK ($actual)"
fi

# --- unpack ---------------------------------------------------------------
# Only plain paths under resources/; no absolute paths and no "..".
tar -tzf "$archive" > "$stage/list" || die "$asset is not a valid .tar.gz"
if grep -Ev '^resources(/|$)' "$stage/list" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$stage/list"; then
	die "$asset contains paths outside resources/; refusing to unpack it"
fi
# Links may only point inside resources/ (a link out, then a file through it, could
# write anywhere). A link at resources/a/b points at a target relative to resources/a.
tar -tvzf "$archive" | awk '
	/^l/ {
		name = ""; target = ""
		for (i = 1; i < NF; i++) if ($i == "->") { name = $(i - 1); target = $(i + 1) }
		if (target == "" || substr(target, 1, 1) == "/") { bad = 1; exit }
		depth = split(name, parts, "/") - 1
		n = split(target, steps, "/")
		for (j = 1; j <= n; j++) {
			if (steps[j] == "..") depth--
			else if (steps[j] != "." && steps[j] != "") depth++
			if (depth < 1) { bad = 1; exit }
		}
	}
	END { exit bad }
' || die "$asset contains a link that points outside resources/; refusing to unpack it"
mkdir "$stage/unpacked"
tar -xzf "$archive" -C "$stage/unpacked"
resources="$stage/unpacked/resources"
for required in daemon/ao daemon/ao-chat-host daemon/ao-mcp acp-runtime/node/bin/node tmux/bin/tmux; do
	[ -f "$resources/$required" ] || die "the package is incomplete: resources/$required is missing"
	[ -x "$resources/$required" ] || die "the package is broken: resources/$required is not executable"
done
# Run each bundled program once: an install that cannot start them would only fail
# later, at the first session.
runs_here() { # file args...  (its stdout is left in $ran)
	if ! ran="$("$@" 2>"$stage/run.err")"; then
		why="$(head -n 1 "$stage/run.err")"
		[ -n "$why" ] || why="$(printf '%s' "$ran" | head -n 1)"
		case "$why" in
			*"ermission denied"*) hint=" Is $HOME/.ao on a filesystem mounted noexec?" ;;
			*GLIBC*|*"not found"*|*"No such file"*|*ld-linux*) [ "$os" = linux ] && hint=" It needs a glibc-based Linux as new as Ubuntu 22.04 or Debian 12; musl (Alpine) is not supported." || hint="" ;;
			*) hint="" ;;
		esac
		die "the downloaded ${1#"$resources"/} does not run on this machine ($target): ${why:-it printed nothing}.$hint"
	fi
}
runs_here "$resources/daemon/ao" version
new_version="$(printf '%s' "$ran" | awk 'NR == 1 {print $1}')"
[ -n "$new_version" ] || die "the downloaded ao did not report a version"
runs_here "$resources/acp-runtime/node/bin/node" --version
runs_here "$resources/tmux/bin/tmux" -V

# --- install --------------------------------------------------------------
# Same layout as scripts/setup-self-hosted.sh, so either can upgrade the other.
host_real="$(cd "$HOST_ROOT" && pwd -P)"
# A path under ~/.ao/host, with links resolved, so it names one release folder.
real_release_of() {
	dir="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" || return 0
	case "$dir" in "$host_real"/releases/*) ;; *) return 0 ;; esac
	rest="${dir#"$host_real"/releases/}"
	printf '%s/releases/%s\n' "$HOST_ROOT" "${rest%%/*}"
}

# The release a running daemon uses, read before `current` moves.
running_exe=""
running=""
prune=true
status_json="$("$resources/daemon/ao" status --json 2>/dev/null || true)"
case "$status_json" in
	*'"state":"stopped"'*|*'"state": "stopped"'*) ;;
	*'"state":"ready"'*|*'"state": "ready"'*)
		running_exe="$(printf '%s' "$status_json" | tr ',{}' '\n\n\n' | sed -n 's/.*"executablePath": *"\([^"]*\)".*/\1/p' | head -n 1)"
		# On macOS the path can go through `current`, which may have moved since the
		# daemon started; the open executable file names the release it really runs.
		running_pid="$(printf '%s' "$status_json" | tr ',{}' '\n\n\n' | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' | head -n 1)"
		case "$running_exe" in
			*/current/*)
				opened=""
				if [ -n "$running_pid" ] && command -v lsof >/dev/null 2>&1; then
					opened="$(lsof -a -p "$running_pid" -d txt -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/resources/daemon/ao$' | head -n 1 || true)"
				fi
				# Not known for sure: prune nothing this time rather than guess.
				if [ -n "$opened" ]; then running_exe="$opened"; else prune=false; fi ;;
		esac
		# A path this parser could not read whole (a comma or quote in it) is unknown.
		[ -f "$running_exe" ] || prune=false
		[ -z "$running_exe" ] || running="$(real_release_of "$running_exe")" ;;
	# A run file left by a daemon that is gone. On macOS a failed pid check means it
	# is dead. On Linux the daemon's pid can be hidden (a sandbox with its own pid
	# namespace), as `ao status` itself assumes, so it may still run: keep everything.
	*'"state":"stale"'*|*'"state": "stale"'*)
		stale_pid="$(printf '%s' "$status_json" | tr ',{}' '\n\n\n' | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' | head -n 1)"
		if [ "$os" = linux ] || [ -z "$stale_pid" ] || kill -0 "$stale_pid" 2>/dev/null; then prune=false; fi ;;
	# unhealthy, not_ready or no answer: a daemon may still use a release.
	*) prune=false ;;
esac

# --- put ao on PATH (prepared now, published after the switch) ---------------
# A small script, not a symlink: the daemon finds its Node runtime and tmux next
# to the path it was started from, and macOS reports that path unresolved.
# Through ~/.ao/host/current it also keeps working across upgrades.
link="$BIN_DIR/ao"
link_target="$HOST_ROOT/current/resources/daemon/ao"
marker="# Orchestrator CLI (written by install.sh; safe to delete)"
mkdir -p "$BIN_DIR" 2>/dev/null && [ -d "$BIN_DIR" ] || die "cannot create $BIN_DIR for the ao launcher (set AO_INSTALL_BIN_DIR to another folder)"
ours=false
if [ ! -e "$link" ] && [ ! -L "$link" ]; then
	ours=true
elif [ -L "$link" ]; then
	# A link to this exact target (setup-self-hosted.sh makes one) is replaced.
	[ "$(readlink "$link")" = "$link_target" ] && ours=true
elif [ -f "$link" ] && grep -qxF "$marker" "$link" 2>/dev/null; then
	ours=true
fi
tmp_link=""
if "$ours"; then
	tmp_link="$BIN_DIR/.ao.$$"
	# A single-quoted shell literal, so no character in the path is ever expanded.
	quoted="'$(printf '%s' "$link_target" | sed "s/'/'\\\\''/g")'"
	printf '#!/bin/sh\n%s\nexec %s "$@"\n' "$marker" "$quoted" > "$tmp_link" || die "cannot write the ao launcher in $BIN_DIR"
	chmod 755 "$tmp_link"
fi

previous=""
[ ! -L "$HOST_ROOT/current" ] || previous="$(real_release_of "$HOST_ROOT/current/resources/daemon/ao")"
previous_link="$(readlink "$HOST_ROOT/current" 2>/dev/null || true)"   # restored as is on rollback
release="$HOST_ROOT/releases/$(date +%Y%m%d%H%M%S)-$$"
mkdir "$release"
mv "$resources" "$release/resources"
# Switch `current` with one rename, so nothing starting ao sees it missing. mv must
# replace the link itself, not move into the folder it names: -T (GNU), -h (BSD).
next_link="$HOST_ROOT/.current.$$"
switch_current() { # release
	ln -sfn "$1" "$next_link"
	mv -Tf "$next_link" "$HOST_ROOT/current" 2>/dev/null || mv -hf "$next_link" "$HOST_ROOT/current" 2>/dev/null || {
		rm -f "$next_link"
		ln -sfn "$1" "$HOST_ROOT/current"
	}
	[ "$(readlink "$HOST_ROOT/current")" = "$1" ]
}
switch_current "$release" || die "could not switch $HOST_ROOT/current to $release"

if "$ours"; then
	if ! mv -f "$tmp_link" "$link"; then
		# Undo the switch, so a launcher already there keeps running the old release.
		if [ -n "$previous_link" ]; then restored=false; switch_current "$previous_link" && restored=true; else rm -f "$HOST_ROOT/current" && restored=true || restored=false; fi
		"$restored" || die "could not write $link, and could not switch $HOST_ROOT/current back to ${previous_link:-nothing}: it now names $(readlink "$HOST_ROOT/current" 2>/dev/null || echo nothing)"
		die "could not write $link; the previous install is unchanged"
	fi
	tmp_link=""
else
	warn "$link exists and was not written by this installer; left unchanged. Use $link_target directly."
	link="$link_target"
fi
say "Installed ao $new_version in $release"

# Keep the new release, the one it replaced, the one a running daemon uses, and
# any an `ao service` or self-hosted service file still names. Prune the rest.
service_files=""
for f in "$HOME"/Library/LaunchAgents/dev.agent-orchestrator.serve*.plist \
	"$HOME"/Library/LaunchAgents/dev.aoagents.self-hosted.plist \
	"${XDG_CONFIG_HOME:-$HOME/.config}"/systemd/user/*.service; do
	[ -f "$f" ] && service_files="$service_files
$f"
done
"$prune" || say "Kept older releases: could not tell which one the running daemon uses"
for old in "$HOST_ROOT"/releases/*; do
	"$prune" || break
	[ -d "$old" ] && [ ! -L "$old" ] || continue
	name="${old##*/}"
	case "$name" in [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9]*) ;; *) continue ;; esac
	[ "$old" = "$release" ] || [ "$old" = "$previous" ] || [ "$old" = "$running" ] && continue
	in_use=false
	old_real="$host_real/releases/$name"
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		if grep -qF "$old/" "$f" 2>/dev/null || grep -qF "$old_real/" "$f" 2>/dev/null; then in_use=true; fi
	done <<EOF
$service_files
EOF
	"$in_use" && continue
	rm -rf "$old"
done


# --- running daemon ---------------------------------------------------------
if [ -n "$running_exe" ] && [ "$running" != "$release" ]; then
	# Under `ao service`, a clean `ao stop` stays stopped; reinstalling the service restarts it.
	restart="ao stop, then ao serve"
	for f in "$HOME"/Library/LaunchAgents/dev.agent-orchestrator.serve*.plist \
		"${XDG_CONFIG_HOME:-$HOME/.config}"/systemd/user/agent-orchestrator-serve*.service; do
		[ -f "$f" ] && restart="ao service install (it restarts the service)" && break
	done
	warn "an Orchestrator daemon is still running the version it started with ($running_exe). To use $new_version, restart it: $restart"
fi

# --- next steps -------------------------------------------------------------
# A path as the user would type it: as is when it is plain, else single-quoted.
sh_quote() {
	case "$1" in
		*[!A-Za-z0-9_./~:@%+=,-]*|'') printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
		*) printf '%s' "$1" ;;
	esac
}
ao_cmd=ao
# Compare folders by their resolved path, so `~/.local/bin/` or a linked HOME match.
real_dir() { (cd -P "$1" 2>/dev/null && pwd -P); }
bin_real="$(real_dir "$BIN_DIR")"
on_path=false
old_ifs="$IFS"; IFS=:
for entry in $PATH; do
	[ -n "$entry" ] && [ "$(real_dir "$entry")" = "$bin_real" ] && on_path=true && break
done
IFS="$old_ifs"
found="$(command -v ao 2>/dev/null || true)"
[ -z "$found" ] || [ "$(real_dir "$(dirname "$found")")/ao" != "$bin_real/ao" ] || found="$BIN_DIR/ao"
if [ "$link" != "$BIN_DIR/ao" ]; then
	ao_cmd="$link"
elif ! "$on_path"; then
	ao_cmd="$link"
	shell_name="$(basename "${SHELL:-sh}")"
	case "$shell_name" in
		zsh) rc="$HOME/.zshrc" ;;
		bash) rc="$HOME/.bashrc" ;;
		fish) rc="$HOME/.config/fish/config.fish" ;;
		*) rc="$HOME/.profile" ;;
	esac
	warn "$BIN_DIR is not on your PATH. Add it for new shells:"
	if [ "$shell_name" = fish ]; then
		printf '    fish_add_path %s\n' "$(sh_quote "$BIN_DIR")" >&2
	else
		# shellcheck disable=SC2016 # $PATH is meant literally: it is expanded when the rc file runs.
		printf '    echo %s >> %s\n' "$(sh_quote "export PATH=$(sh_quote "$BIN_DIR"):\"\$PATH\"")" "$(sh_quote "$rc")" >&2
	fi
elif [ -n "$found" ] && [ "$found" != "$BIN_DIR/ao" ]; then
	ao_cmd="$link"
	warn "another ao comes first on your PATH: $found. Use $link, or put $BIN_DIR earlier on PATH."
fi

# Sessions run in git worktrees; the package brings its own Node and tmux, not git.
command -v git >/dev/null 2>&1 || warn "git was not found. Orchestrator needs it for projects and worktrees: install git before running ao setup."

printf '\n%sOrchestrator %s is installed.%s\n\n' "$BOLD" "$new_version" "$RESET"
[ "$ao_cmd" = ao ] || ao_cmd="$(sh_quote "$ao_cmd")"
printf 'Next, in your repository:\n\n    %s setup\n\n' "$ao_cmd"
printf 'It starts the daemon, picks your coding agent and registers the project.\n'
printf 'Then hand it work:  %s task start "<what to do>" --wait\n' "$ao_cmd"
printf 'Want the desktop app too? https://orchestrator.inc/download\n'
