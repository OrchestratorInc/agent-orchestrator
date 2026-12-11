#!/bin/sh
# Orchestrator CLI installer: the `ao` command and its daemon, no desktop app.
# shellcheck disable=SC2020 # tr maps several separators to newlines on purpose.
#
#   curl -fsSL https://orchestrator.inc/cli/install.sh | sh
#   curl -fsSL https://orchestrator.inc/cli/install.sh | sh -s -- --nightly
#
# Downloads the headless host package for this machine (macOS or Linux, arm64
# or x64) from the latest GitHub release, checks its SHA-256, installs it under
# ~/.ao/host and writes ~/.local/bin/ao, a three-line script that runs it. No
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
#   AO_INSTALL_NIGHTLY_PROBE_TIMEOUT   seconds per nightly asset check (default: 15)
#   AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT  seconds for all nightly asset checks (default: 60)

set -eu

# Everything runs from main, called on the last line, so a download cut off
# partway defines a function that never runs instead of running half a script.
main() {
REPO_URL="${AO_INSTALL_BASE_URL:-https://github.com/OrchestratorInc/agent-orchestrator/releases}"
API_URL="${AO_INSTALL_API_URL:-https://api.github.com/repos/OrchestratorInc/agent-orchestrator}"
HOST_ROOT="${HOME:?HOME is not set}/.ao/host"
BIN_DIR="${AO_INSTALL_BIN_DIR:-$HOME/.local/bin}"
NIGHTLY_PROBE_TIMEOUT="$(printf '%s' "${AO_INSTALL_NIGHTLY_PROBE_TIMEOUT:-15}" | sed 's/^0*//')"
NIGHTLY_LOOKUP_TIMEOUT="$(printf '%s' "${AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT:-60}" | sed 's/^0*//')"
case "$NIGHTLY_PROBE_TIMEOUT" in ''|*[!0-9]*) NIGHTLY_PROBE_TIMEOUT=15 ;; esac
case "$NIGHTLY_LOOKUP_TIMEOUT" in ''|*[!0-9]*) NIGHTLY_LOOKUP_TIMEOUT=60 ;; esac
# Absolute, so the printed `<bin>/ao setup` and PATH line work from any folder.
case "$BIN_DIR" in /*) ;; *) BIN_DIR="$(pwd)/$BIN_DIR" ;; esac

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
		--version) [ $# -ge 2 ] || die "--version needs a value"; version="${2#v}"; [ -n "$version" ] || die "--version needs a value"; channel=version; shift ;;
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
# An https URL stays on https, redirects included: the .sha256 comes from the
# same place as the package, so TLS is what vouches for both. A plain http base
# (a local mirror or test server) is fetched as given.
tls_only() { # url
	case "$1" in https://*) printf '%s' "--proto =https --proto-redir =https --tlsv1.2" ;; esac
}
fetch() { # url output
	# shellcheck disable=SC2046 # tls_only prints separate flags, no spaces in any
	run_child curl $(tls_only "$1") -fsSL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 -o "$2" "$1"
}
exists() { # url [max_time]: a HEAD request, nothing downloaded
	probe_max="${2:-$NIGHTLY_PROBE_TIMEOUT}"
	connect_max="$probe_max"
	[ "$connect_max" -le 20 ] || connect_max=20
	probe_http=""
	probe_rc=0
	# shellcheck disable=SC2046 # as in fetch
	run_child curl $(tls_only "$1") -sIL --connect-timeout "$connect_max" --max-time "$probe_max" -o /dev/null -w '%{http_code}' "$1" >"$stage/probe.code" || probe_rc=$?
	case "$1" in
		file://*)
			case "$probe_rc" in
				0) return 0 ;;
				37)
					file_path="${1#file://}"
					case "$file_path" in
						/*) ;;
						*)
							file_auth="$(printf '%s' "${file_path%%/*}" | tr '[:upper:]' '[:lower:]')"
							case "$file_auth" in
								localhost|127.0.0.1) file_path="/${file_path#*/}" ;;
							esac
							;;
					esac
					case "$file_path" in
						*%*)
							file_path="$(printf '%s' "$file_path" | awk 'BEGIN { hex_chars = "0123456789abcdef" } {
								out = ""
								for (i = 1; i <= length($0); i++) {
									c = substr($0, i, 1)
									if (c == "%" && i + 2 <= length($0)) {
										hex = tolower(substr($0, i + 1, 2))
										hi = index(hex_chars, substr(hex, 1, 1)) - 1
										lo = index(hex_chars, substr(hex, 2, 1)) - 1
										if (hi >= 0 && lo >= 0) {
											out = out sprintf("%c", hi * 16 + lo)
											i += 2
											continue
										}
									}
									out = out c
								}
								printf "%s", out
							}')"
							;;
					esac
					[ ! -e "$file_path" ] && [ ! -L "$file_path" ] || return "$probe_rc"
					probe_dir="$(dirname "$file_path")"
					while [ "$probe_dir" != / ] && [ "$probe_dir" != . ]; do
						if [ -L "$probe_dir" ]; then
							return "$probe_rc"
						fi
						if [ -e "$probe_dir" ]; then
							if [ -d "$probe_dir" ] && [ -x "$probe_dir" ]; then
								return 22
							fi
							return "$probe_rc"
						fi
						probe_dir="$(dirname "$probe_dir")"
					done
					return 22
					;;
				*) return "$probe_rc" ;;
			esac
			;;
	esac
	if [ "$probe_rc" -ne 0 ]; then
		return "$probe_rc"
	fi
	probe_code=""
	[ -s "$stage/probe.code" ] && probe_code="$(cat "$stage/probe.code")"
	case "$probe_code" in
		2??) return 0 ;;
		404) return 22 ;;
		*) probe_http="$probe_code"; return 1 ;;
	esac
}
# Signals the download and reaps it, so it neither keeps running nor lingers as a
# zombie (a container without an init). One that ignores TERM is killed after 5 s.
stop_child() {
	[ -n "$child" ] || return 0
	kill "$child" 2>/dev/null || { child=""; return 0; }
	( sleep 5; kill -9 "$child" 2>/dev/null ) &
	watchdog=$!
	wait "$child" 2>/dev/null || true
	kill "$watchdog" 2>/dev/null || true
	wait "$watchdog" 2>/dev/null || true
	child=""
}

# --- lock and staging under ~/.ao/host ------------------------------------
umask 077
# The folders this install creates, deepest first: a failed install removes them
# again when they are still empty.
made_dirs=""
d="$HOST_ROOT/releases"
while [ ! -e "$d" ] && [ "$d" != / ] && [ "$d" != . ]; do
	made_dirs="$made_dirs$d
"
	d="$(dirname "$d")"
done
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
	# rmdir removes only an empty folder, so a release or another install's
	# files keep theirs. Only an install that held the lock tidies up.
	[ -n "$stage" ] || return 0
	printf '%s' "$made_dirs" | while IFS= read -r d; do
		[ -n "$d" ] && rmdir "$d" 2>/dev/null || true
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
	# The lock must still name the same dead pid: if it changed or went away,
	# another install may hold it now, so remove nothing.
	stale="$holder"
	ln -s "$$" "$reclaim" 2>/dev/null || die "another install is reclaiming the lock at $lock; wait for it to finish (or, if none is running, remove $reclaim)"
	holder="$(readlink "$lock" 2>/dev/null || true)"
	if [ "$holder" != "$stale" ]; then
		rm -f "$reclaim"
		die "the install lock at $lock changed while this install reclaimed it; run the install again"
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
	deadline=$(( $(date +%s) + NIGHTLY_LOOKUP_TIMEOUT ))
	probe_err=0
	last_http=""
	for tag in $tags; do
		remaining=$(( deadline - $(date +%s) ))
		if [ "$remaining" -le 0 ]; then
			die "timed out looking up nightly release from $REPO_URL"
		fi
		probe_max="$NIGHTLY_PROBE_TIMEOUT"
		[ "$remaining" -lt "$probe_max" ] && probe_max="$remaining"
		rc=0
		exists "$REPO_URL/download/$tag/$asset" "$probe_max" || rc=$?
		case "$rc" in
			0) return 0 ;;
			22) ;;
			*)
				probe_err="$rc"
				last_http="$probe_http"
				break
				;;
		esac
	done
	case "$probe_err" in
		0) die "no nightly release has $asset yet" ;;
		28) die "timed out looking up nightly release from $REPO_URL" ;;
		*)
			if [ -n "$last_http" ]; then
				die "could not check nightly release at $REPO_URL (HTTP $last_http)"
			fi
			die "could not check nightly release at $REPO_URL (curl exited $probe_err)" ;;
	esac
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
		api_ok=true
		case "$channel" in
			stable) fetch "$API_URL/releases/latest" "$release_json" 2>/dev/null || api_ok=false ;;
			*) fetch "$API_URL/releases/tags/$tag" "$release_json" 2>/dev/null || api_ok=false ;;
		esac
		# An API that did not answer (it allows 60 requests an hour per address) is not
		# the same as no checksum published.
		"$api_ok" || die "$asset has no .sha256 file, and the GitHub API at $API_URL did not answer with its checksum (it may be rate-limiting this address). Try again in a few minutes; nothing was installed."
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
# Only plain paths under resources/: no absolute paths, and no ".", ".." or empty
# components, so each name counts its real folder depth (the link check needs that).
tar -tzf "$archive" > "$stage/list" || die "$asset is not a valid .tar.gz"
if grep -Ev '^resources(/|$)' "$stage/list" | grep -q . || grep -Eq '(^|/)\.\.?(/|$)|//' "$stage/list"; then
	die "$asset contains paths outside resources/; refusing to unpack it"
fi
# Links may only point inside resources/ (a link out, then a file through it, could
# write anywhere). A link at resources/a/b points at a target relative to resources/a.
# The verbose listing is split at the " -> " that follows a name from the plain
# listing, so names and targets with spaces (or " -> " in them) are read whole; a
# link line no name matches is refused. Hard links are refused: packages have none.
# GNU tar lists one with type h; bsdtar lists it as a file, "<name> link to <target>",
# found the same way (by a known name before " link to "), never by text alone.
# A target counts as written, so a link's path can climb only before it descends:
# no ".." after a real component, since a component may itself be a link that
# resolves elsewhere. Nothing may be stored beneath a link either. Each link then
# resolves from a real folder, through links that each stay inside: no hop leaves.
tar -tvzf "$archive" > "$stage/vlist" || die "$asset is not a valid .tar.gz"
awk -v list="$stage/list" '
	BEGIN { while ((getline n < list) > 0) names[n] = 1 }
	/^h/ { bad = 1; exit }
	/^-/ && index($0, " link to ") {
		off = 0; rest = $0
		while ((i = index(rest, " link to ")) > 0) {
			pre = substr($0, 1, off + i - 1)
			for (n in names) {
				k = length(n)
				if (length(pre) > k && substr(pre, length(pre) - k) == " " n) { bad = 1; exit }
			}
			off += i + 8; rest = substr(rest, i + 9)
		}
	}
	/^l/ {
		name = ""; target = ""; off = 0; rest = $0
		while (name == "" && (i = index(rest, " -> ")) > 0) {
			pre = substr($0, 1, off + i - 1)
			for (n in names) {
				k = length(n)
				if (length(pre) > k && substr(pre, length(pre) - k) == " " n) { name = n; target = substr($0, off + i + 4); break }
			}
			off += i + 3; rest = substr(rest, i + 4)
		}
		if (name == "" || target == "" || substr(target, 1, 1) == "/") { bad = 1; exit }
		depth = split(name, parts, "/") - 1
		n = split(target, steps, "/")
		down = 0
		for (j = 1; j <= n; j++) {
			if (steps[j] == "..") { if (down) { bad = 1; exit }; depth-- }
			else if (steps[j] != "." && steps[j] != "") { down = 1; depth++ }
			if (depth < 1) { bad = 1; exit }
		}
		sub(/\/$/, "", name); links[name] = 1
	}
	END {
		if (bad) exit 1
		for (n in names) {
			m = split(n, parts, "/"); prefix = parts[1]
			for (j = 2; j <= m; j++) { if (prefix in links) exit 1; prefix = prefix "/" parts[j] }
		}
	}
' "$stage/vlist" || die "$asset contains a hard link, or a link that points outside resources/; refusing to unpack it"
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
# A path with every link resolved (the file's own too), or nothing if it is missing.
resolve_path() {
	[ -n "$1" ] || return 0
	p="$1"; hops=0
	while [ -L "$p" ]; do
		hops=$((hops + 1)); [ "$hops" -le 40 ] || return 0
		t="$(readlink "$p")" || return 0
		case "$t" in /*) p="$t" ;; *) p="$(dirname "$p")/$t" ;; esac
	done
	d="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P)" || return 0
	[ -e "$d/${p##*/}" ] || return 0
	printf '%s/%s\n' "$d" "${p##*/}"
}
# The release folder a path under ~/.ao/host/releases belongs to, links resolved.
real_release_of() {
	real="$(resolve_path "$1")"
	case "$real" in "$host_real"/releases/*) ;; *) return 0 ;; esac
	rest="${real#"$host_real"/releases/}"
	printf '%s/releases/%s\n' "$HOST_ROOT" "${rest%%/*}"
}

# Every running ao program of this user, as "pid path", by the file it really
# executes (links resolved). That finds a daemon whatever path started it (a link
# outside ~/.ao/host, an old `current`) and whatever data dir it uses. Fails when
# the process table cannot be read (no lsof, or no /proc).
ao_processes() {
	if [ "$os" = linux ]; then
		readlink "/proc/$$/exe" >/dev/null 2>&1 || return 1
		for p in /proc/[0-9]*; do
			exe="$(readlink "$p/exe" 2>/dev/null)" || continue
			case "${exe##*/}" in ao|ao-*|'ao (deleted)') printf '%s %s\n' "${p#/proc/}" "${exe% (deleted)}" ;; *)
				# The bundled tmux and Node run from a release too, and tmux outlives
				# the daemon that started it.
				case "$exe" in "$host_real"/releases/*) printf '%s %s\n' "${p#/proc/}" "${exe% (deleted)}" ;; esac ;;
			esac
		done
	else
		# macOS keeps lsof in /usr/sbin, which a minimal PATH leaves out.
		lsof_bin="$(command -v lsof 2>/dev/null)" || lsof_bin=/usr/sbin/lsof
		[ -x "$lsof_bin" ] || return 1
		# Every program of this user, in one scan. It always lists this shell, so a
		# scan that comes back without it is no inventory. Its exit status alone
		# proves nothing: lsof exits 1 when one process cannot be read, or nothing
		# matches, though the rest of the scan is complete.
		scan="$("$lsof_bin" -a -u "$(id -u)" -d txt -Fpcn 2>/dev/null)" || true
		# Programs named ao, and any other (the bundled tmux and Node) that runs
		# from a release: tmux outlives the daemon that started it.
		printf '%s\n' "$scan" | awk -v self="$$" -v releases="$host_real/releases/" '
			/^p/ { pid = substr($0, 2); if (pid == self) seen = 1 }
			/^c/ { cmd = substr($0, 2) }
			/^n\// && (cmd == "ao" || substr(cmd, 1, 3) == "ao-" || index($0, "n" releases) == 1) { print pid " " substr($0, 2) }
			END { exit !seen }
		'
	fi
}

running_exe=""
running=""
prune=true
in_use=""
if procs="$(ao_processes)"; then
	while IFS=' ' read -r _ path; do
		[ -n "$path" ] || continue
		r="$(real_release_of "$path")"
		[ -z "$r" ] || in_use="$in_use
$r"
	done <<EOF
$procs
EOF
else
	procs=""
	prune=false
fi

# The release the daemon `ao status` reports uses, read before `current` moves.
status_json="$("$resources/daemon/ao" status --json 2>/dev/null || true)"
case "$status_json" in
	*'"state":"stopped"'*|*'"state": "stopped"'*) ;;
	*'"state":"ready"'*|*'"state": "ready"'*)
		running_exe="$(printf '%s' "$status_json" | tr ',{}' '\n\n\n' | sed -n 's/.*"executablePath": *"\([^"]*\)".*/\1/p' | head -n 1)"
		running_pid="$(printf '%s' "$status_json" | tr ',{}' '\n\n\n' | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' | head -n 1)"
		# The file it executes now. The path it reports can go through a link that has
		# moved since it started (`current`, ~/.local/bin/ao from setup-self-hosted.sh).
		opened=""
		[ -z "$running_pid" ] || opened="$(printf '%s\n' "$procs" | awk -v pid="$running_pid" '$1 == pid && /\/daemon\/ao$/ { sub(/^[^ ]* /, ""); print; exit }')"
		if [ -n "$opened" ]; then
			running="$(real_release_of "$opened")"
		else
			# Not in the process table (a pid hidden by a sandbox, or no lsof). A path
			# with no link in it names what it runs (Linux reports one); a daemon that
			# runs from outside ~/.ao/host, such as the app's, uses no release.
			# Otherwise prune nothing this time rather than guess.
			exe_real="$(resolve_path "$running_exe")"
			case "$exe_real" in
				"$host_real"/releases/*) if [ "$exe_real" = "$running_exe" ]; then running="$(real_release_of "$exe_real")"; else prune=false; fi ;;
				''|"$host_real"/*) prune=false ;;
			esac
		fi ;;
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
# A missing ~/.local/bin is made like any other (0755), not with this script's umask 077.
(umask 022 && mkdir -p "$BIN_DIR") 2>/dev/null && [ -d "$BIN_DIR" ] || die "cannot create $BIN_DIR for the ao launcher (set AO_INSTALL_BIN_DIR to another folder)"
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
mkdir -p "$HOST_ROOT/releases" && mkdir "$release"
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
if ! "$prune"; then
	# Say so only when a release besides the new one and the one it replaced stays.
	for old in "$HOST_ROOT"/releases/*; do
		[ -d "$old" ] && [ ! -L "$old" ] || continue
		[ "$old" = "$release" ] || [ "$old" = "$previous" ] && continue
		say "Kept older releases: could not tell which one the running daemon uses"
		break
	done
fi
for old in "$HOST_ROOT"/releases/*; do
	"$prune" || break
	[ -d "$old" ] && [ ! -L "$old" ] || continue
	name="${old##*/}"
	case "$name" in [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9]*) ;; *) continue ;; esac
	[ "$old" = "$release" ] || [ "$old" = "$previous" ] || [ "$old" = "$running" ] && continue
	# Any ao program still running from it (another daemon, another data dir).
	case "$in_use
" in *"
$old
"*) continue ;; esac
	in_use_by_service=false
	old_real="$host_real/releases/$name"
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		# A systemd unit may name it through %h (the home folder).
		if grep -qF "$old/" "$f" 2>/dev/null || grep -qF "$old_real/" "$f" 2>/dev/null || grep -qF "%h/.ao/host/releases/$name/" "$f" 2>/dev/null; then in_use_by_service=true; fi
	done <<EOF
$service_files
EOF
	"$in_use_by_service" && continue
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
}

main "$@"
