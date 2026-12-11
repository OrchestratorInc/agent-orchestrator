#!/usr/bin/env bash
# Tests scripts/install.sh against a real host package, in a throwaway HOME:
#   bash scripts/install.test.sh frontend/dist-host/ao-host-<os>-<arch>.tar.gz
# Fresh install, `ao` link, daemon start/stop, re-run as an upgrade, pruning,
# refusal of a wrong checksum and of an unsafe archive. Never touches the real ~/.ao.
set -euo pipefail

bundle="$(cd "$(dirname "${1:?usage: install.test.sh <ao-host-*.tar.gz>}")" && pwd)/$(basename "$1")"
installer="$(cd "$(dirname "$0")" && pwd)/install.sh"
root="$(mktemp -d)"
export HOME="$root/home"
mkdir -p "$HOME"
# The daemon must use the throwaway HOME, and a free port, never a real one.
unset AO_DATA_DIR AO_RUN_FILE AO_HOST_INSTALL_DIR AO_INSTALL_BIN_DIR XDG_CONFIG_HOME
export AO_PORT="${AO_TEST_PORT:-$((20000 + RANDOM % 20000))}"
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
comma=""
# Every daemon the test starts is stopped on exit, even when a check fails first.
lport=$((AO_PORT + 2))   # the daemon started through an outside link
oport=$((AO_PORT + 3))   # the daemon on another data dir
cleanup() {
	"$HOME/.local/bin/ao" stop >/dev/null 2>&1 || true
	[[ -z "$comma" ]] || HOME="$comma" AO_PORT=$((AO_PORT + 1)) "$comma/.ao/host/current/resources/daemon/ao" stop >/dev/null 2>&1 || true
	AO_PORT=$lport "$HOME/.ao/host/current/resources/daemon/ao" stop >/dev/null 2>&1 || true
	AO_DATA_DIR="$root/otherdata" AO_RUN_FILE="$root/otherdata/running.json" AO_PORT=$oport "$HOME/.ao/host/current/resources/daemon/ao" stop >/dev/null 2>&1 || true
	rm -rf "$root"
}
trap cleanup EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
# A pid nothing runs as: a child this test started and reaped.
dead_pid() { local p; sleep 0 & p=$!; wait "$p" 2>/dev/null || true; kill -0 "$p" 2>/dev/null && fail "pid $p still runs"; printf '%s' "$p"; }
pass() { printf 'ok: %s\n' "$1"; }
sha() { if command -v shasum >/dev/null; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi; }
digest="$(sha "$bundle")"

# 1. Fresh install, verified checksum, ~/.local/bin not on PATH.
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || { printf '%s\n' "$out"; fail "fresh install"; }
printf '%s\n' "$out"
[[ -x "$HOME/.local/bin/ao" && ! -L "$HOME/.local/bin/ao" ]] || fail "$HOME/.local/bin/ao is not an executable script"
# A ~/.local/bin the installer creates is an ordinary 0755 folder, not 0700.
# shellcheck disable=SC2012 # one known folder; only its mode is read
binmode="$(ls -ld "$HOME/.local/bin" | cut -c1-10)"
[[ "$binmode" == drwxr-xr-x ]] || fail "$HOME/.local/bin created as $binmode"
grep -qF "exec '$HOME/.ao/host/current/resources/daemon/ao' \"\$@\"" "$HOME/.local/bin/ao" || fail "ao script target"
[[ "$out" == *"is not on your PATH"* ]] || fail "missing PATH hint"
[[ "$out" != *"Kept older releases"* ]] || fail "a fresh install has no older release to keep"
[[ "$out" == *"$HOME/.local/bin/ao setup"* ]] || fail "next step should use the full path when ao is not on PATH"
version="$("$HOME/.local/bin/ao" version | awk '{print $1}')"
[[ -n "$version" ]] || fail "ao version"
pass "fresh install ($version)"
first="$(readlink "$HOME/.ao/host/current")"
# Nothing outside ~/.ao and the one link.
extra="$(cd "$HOME" && find . -mindepth 1 -maxdepth 2 ! -path './.ao' ! -path './.ao/*' ! -path './.local' ! -path './.local/bin' | sort)"
[[ -z "$extra" ]] || fail "installer wrote outside ~/.ao: $extra"
beside="$(cd "$HOME/.local/bin" && find . -mindepth 1 | sort | tr '\n' ' ')"
[[ "$beside" == "./ao " ]] || fail "unexpected files beside the launcher: $beside"
pass "state only under ~/.ao (+ ~/.local/bin/ao)"

# 2. The daemon runs from the link, with the bundled tmux and Node.
export PATH="$HOME/.local/bin:$PATH"
ao serve --json > "$root/serve.json" || { cat "$root/serve.json"; fail "ao serve"; }
grep -q '"url"' "$root/serve.json" || fail "ao serve printed no url"
ao status --json > "$root/status.json"
grep -Eq '"state": ?"ready"' "$root/status.json" || { cat "$root/status.json"; fail "daemon not ready"; }
# The daemon finds its Node runtime and tmux beside the path it reports.
# shellcheck disable=SC2020
exe="$(tr ',{}' '\n\n\n' < "$root/status.json" | sed -n 's/.*"executablePath": *"\([^"]*\)".*/\1/p' | head -n 1)"
[[ -f "$(dirname "$(dirname "$exe")")/acp-runtime/node/bin/node" ]] || fail "no acp-runtime beside the daemon's path $exe"
[[ -x "$(dirname "$(dirname "$exe")")/tmux/bin/tmux" ]] || fail "no tmux beside the daemon's path $exe"
pass "ao serve: daemon ready on port $AO_PORT, runtime found beside $exe"

# 3. Re-run while the daemon runs: a new release, the running one is kept.
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || { printf '%s\n' "$out"; fail "re-install"; }
second="$(readlink "$HOME/.ao/host/current")"
[[ "$second" != "$first" ]] || fail "re-run did not install a new release"
[[ -d "$first" ]] || fail "re-run removed the release the daemon runs from"
[[ "$out" == *"Orchestrator $version is installed"* ]] || fail "re-run output"
pass "re-run installs side by side and keeps the running release"
[[ "$out" == *"still running the version it started with"* ]] || fail "no restart hint for the running daemon"
# A second upgrade while the same daemon runs: `current` has moved on, but the
# release it really runs from stays.
# With an `ao service` unit installed, the restart hint is `ao service install`
# (a clean `ao stop` leaves the service stopped).
mkdir -p "$HOME/.config/systemd/user"
printf '[Service]\n' > "$HOME/.config/systemd/user/agent-orchestrator-serve.service"
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "second re-install"
rm "$HOME/.config/systemd/user/agent-orchestrator-serve.service"
[[ "$out" == *"restart it: ao service install"* ]] || fail "no service restart hint with a service installed"
[[ -d "$first" ]] || fail "a second upgrade removed the release the daemon still runs from"
pass "two upgrades under a running daemon keep its release; service restart hint"
# When lsof can't say which release the daemon runs (missing or failing), prune nothing.
mkdir -p "$root/nolsof"
printf '#!/bin/sh\nexit 1\n' > "$root/nolsof/lsof"
chmod +x "$root/nolsof/lsof"
out="$(PATH="$root/nolsof:$PATH" sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "upgrade with a failing lsof"
[[ -d "$first" ]] || fail "pruned the daemon's release when lsof could not identify it"
if [[ "$(uname -s)" == Darwin ]]; then
	[[ "$out" == *"Kept older releases"* ]] || fail "no note that pruning was skipped"
fi
pass "without a working lsof, nothing the daemon may use is pruned"
ao stop >/dev/null
# A service file that names a release keeps it, as `ao service install` on Linux records one.
mkdir -p "$HOME/.config/systemd/user"
# The release current names now: on Linux the steps above already pruned $second.
named="$(readlink "$HOME/.ao/host/current")"
[[ -d "$named" ]] || fail "the service fixture names a release that does not exist"
printf 'ExecStart=%s/resources/daemon/ao serve --foreground\n' "$named" > "$HOME/.config/systemd/user/agent-orchestrator-serve.service"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "third install"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "fourth install"
[[ -d "$named" ]] || fail "pruned a release a service file names"
[[ ! -d "$first" ]] || fail "the oldest release was not pruned"
rm "$HOME/.config/systemd/user/agent-orchestrator-serve.service"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "fifth install"
count="$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$count" == 2 ]] || fail "expected 2 releases after pruning, found $count"
[[ ! -d "$named" ]] || fail "kept a release nothing uses"
pass "old releases pruned; running and service-named ones kept"

# 4. A wrong checksum is refused and changes nothing.
before="$(readlink "$HOME/.ao/host/current")"
if sh "$installer" --bundle "$bundle" --sha256 "$(printf '0%.0s' {1..64})" >"$root/bad.out" 2>&1; then fail "accepted a wrong checksum"; fi
grep -q "SHA-256 mismatch" "$root/bad.out" || { cat "$root/bad.out"; fail "wrong-checksum message"; }
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "a failed install changed current"
pass "wrong checksum refused"

# 5. An archive with paths outside resources/ is refused.
mkdir -p "$root/evil/resources" "$root/evil/other"
echo x > "$root/evil/other/file"
tar -czf "$root/evil.tar.gz" -C "$root/evil" resources other
if sh "$installer" --bundle "$root/evil.tar.gz" >"$root/evil.out" 2>&1; then fail "accepted an unsafe archive"; fi
grep -q "outside resources/" "$root/evil.out" || { cat "$root/evil.out"; fail "unsafe-archive message"; }
pass "unsafe archive refused"

# 6. A link setup-self-hosted.sh made is replaced; an unrelated ~/.local/bin/ao never is.
rm "$HOME/.local/bin/ao"
ln -s "$HOME/.ao/host/current/resources/daemon/ao" "$HOME/.local/bin/ao"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install over a self-hosted link"
[[ ! -L "$HOME/.local/bin/ao" ]] || fail "the self-hosted link was not replaced"
pass "self-hosted ~/.local/bin/ao link replaced"
rm "$HOME/.local/bin/ao"
printf '#!/bin/sh\necho mine\n' > "$HOME/.local/bin/ao"
chmod +x "$HOME/.local/bin/ao"
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "install beside a foreign ao"
[[ "$("$HOME/.local/bin/ao")" == mine ]] || fail "overwrote a foreign ~/.local/bin/ao"
[[ "$out" == *"$HOME/.ao/host/current/resources/daemon/ao setup"* ]] || fail "next step should name the installed ao"
pass "foreign ~/.local/bin/ao left alone"

# 7. A dangling ~/.local/bin/ao link to something else is not ours either.
rm "$HOME/.local/bin/ao"
ln -s "$root/elsewhere/ao" "$HOME/.local/bin/ao"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install beside a dangling link"
[[ "$(readlink "$HOME/.local/bin/ao")" == "$root/elsewhere/ao" ]] || fail "replaced a dangling link to another target"
pass "dangling foreign link left alone"

# 8. The install lock: a live holder blocks, a dead one is reclaimed.
sleep 300 & holder=$!
ln -s "$holder" "$HOME/.ao/host/.cli-install.lock"
if sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/lock.out" 2>&1; then fail "ran while another install held the lock"; fi
grep -q "another install (pid $holder) is running" "$root/lock.out" || { cat "$root/lock.out"; fail "lock message"; }
kill "$holder"; wait "$holder" 2>/dev/null || true
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "did not reclaim a stale lock"
[[ ! -e "$HOME/.ao/host/.cli-install.lock" && ! -L "$HOME/.ao/host/.cli-install.lock" ]] || fail "left its lock behind"
[[ ! -L "$HOME/.ao/host/.cli-install.lock.reclaim" ]] || fail "left its reclaim lock behind"
# Another install already reclaiming a stale lock: fail closed, touch neither lock.
stale_pid="$(dead_pid)"
ln -s "$stale_pid" "$HOME/.ao/host/.cli-install.lock"
ln -s "$(dead_pid)" "$HOME/.ao/host/.cli-install.lock.reclaim"
if sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/reclaim.out" 2>&1; then fail "reclaimed a lock another install is reclaiming"; fi
grep -q "another install is reclaiming the lock" "$root/reclaim.out" || { cat "$root/reclaim.out"; fail "reclaim message"; }
[[ "$(readlink "$HOME/.ao/host/.cli-install.lock")" == "$stale_pid" ]] || fail "changed the lock while another install reclaims it"
rm -f "$HOME/.ao/host/.cli-install.lock" "$HOME/.ao/host/.cli-install.lock.reclaim"
pass "install lock: live holder blocks, stale lock reclaimed once, released on exit"

# 9. A HOME with quotes, spaces and \$ still gets a working ~/.local/bin/ao.
odd="$root/it's a \$x \"home\""
mkdir -p "$odd"
HOME="$odd" sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install into an unusual HOME"
[[ "$(HOME="$odd" "$odd/.local/bin/ao" version | awk '{print $1}')" == "$version" ]] || fail "the ao script mangles an unusual HOME path"
pass "ao script quotes its path"

# 10. Killed mid-download (SIGTERM, as a harness timeout sends): stops at once,
# leaves no lock or staging, and changes nothing. A shell defers its trap until a
# foreground command ends, so this hangs if the download is not interruptible.
mkdir -p "$root/hang"
printf '#!/bin/sh\necho $$ > "%s"\nexec sleep 120\n' "$root/hang.pid" > "$root/hang/curl"
chmod +x "$root/hang/curl"
before="$(readlink "$HOME/.ao/host/current")"
PATH="$root/hang:$PATH" sh "$installer" >"$root/hang.out" 2>&1 &
victim=$!
# Signal only once the download has started (the stub wrote its pid), within 30 s.
for _ in $(seq 300); do [[ -s "$root/hang.pid" ]] && break; sleep 0.1; done
[[ -s "$root/hang.pid" ]] || { kill "$victim" 2>/dev/null; cat "$root/hang.out"; fail "the download never started"; }
start=$SECONDS
kill -TERM "$victim"
for _ in $(seq 50); do kill -0 "$victim" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$victim" 2>/dev/null; then
	kill -9 "$victim" "$(cat "$root/hang.pid")" 2>/dev/null
	cat "$root/hang.out"; fail "a killed install was still running 5 s later (download not interruptible)"
fi
wait "$victim" 2>/dev/null || true
took=$((SECONDS - start))
[[ ! -L "$HOME/.ao/host/.cli-install.lock" ]] || fail "a killed install left its lock"
[[ -z "$(find "$HOME/.ao/host" -maxdepth 1 -name '.install.*')" ]] || fail "a killed install left its staging folder"
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "a killed install changed current"
if kill -0 "$(cat "$root/hang.pid")" 2>/dev/null; then kill "$(cat "$root/hang.pid")"; fail "a killed install left its download running"; fi
pass "killed mid-download: stops in ${took}s, nothing left behind"

# 11. A link pointing out of resources/ is refused before anything is unpacked.
mkdir -p "$root/linky/resources/a"
ln -s ../../.. "$root/linky/resources/a/out"
tar -czf "$root/linky.tar.gz" -C "$root/linky" resources
if sh "$installer" --bundle "$root/linky.tar.gz" >"$root/linky.out" 2>&1; then fail "accepted a link out of resources/"; fi
grep -q "link that points outside resources/" "$root/linky.out" || { cat "$root/linky.out"; fail "escaping-link message"; }
pass "link out of resources/ refused"

# 12. A bundled program that cannot run here (old glibc, musl) stops the install with
# its own error, before anything changes.
before="$(readlink "$HOME/.ao/host/current")"
mkdir -p "$root/broken"
tar -xzf "$bundle" -C "$root/broken"
printf '#!/bin/sh\necho "node: /lib/libc.so.6: version GLIBC_2.99 not found" >&2\nexit 1\n' > "$root/broken/resources/acp-runtime/node/bin/node"
tar -czf "$root/broken.tar.gz" -C "$root/broken" resources
if sh "$installer" --bundle "$root/broken.tar.gz" >"$root/broken.out" 2>&1; then fail "installed a package whose node cannot run"; fi
if ! grep -q "acp-runtime/node/bin/node does not run on this machine" "$root/broken.out" || ! grep -q "GLIBC_2.99" "$root/broken.out"; then cat "$root/broken.out"; fail "unrunnable-node message"; fi
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "a refused package changed current"
printf 'not a program\n' > "$root/broken/resources/daemon/ao"
tar -czf "$root/broken.tar.gz" -C "$root/broken" resources
if sh "$installer" --bundle "$root/broken.tar.gz" >"$root/broken.out" 2>&1; then fail "installed a package whose ao cannot run"; fi
grep -q "daemon/ao does not run on this machine" "$root/broken.out" || { cat "$root/broken.out"; fail "unrunnable-ao message"; }
printf '#!/bin/sh\necho "ao: Permission denied" >&2\nexit 126\n' > "$root/broken/resources/daemon/ao"
tar -czf "$root/broken.tar.gz" -C "$root/broken" resources
if sh "$installer" --bundle "$root/broken.tar.gz" >"$root/broken.out" 2>&1; then fail "installed a package whose ao is refused execution"; fi
grep -q "mounted noexec" "$root/broken.out" || { cat "$root/broken.out"; fail "no noexec hint for Permission denied"; }
if grep -q "glibc" "$root/broken.out"; then fail "glibc hint for a Permission denied error"; fi
# A program printing warnings on stderr still reports its version from stdout.
printf '#!/bin/sh\necho "warning: something" >&2\necho "9.9.9 commit x"\n' > "$root/broken/resources/daemon/ao"
tar -czf "$root/broken.tar.gz" -C "$root/broken" resources
tar -xzf "$bundle" -C "$root/broken" resources/acp-runtime/node/bin/node
tar -czf "$root/broken.tar.gz" -C "$root/broken" resources
out="$(sh "$installer" --bundle "$root/broken.tar.gz" 2>&1)" || { printf '%s\n' "$out"; fail "install with a warning on stderr"; }
[[ "$out" == *"Installed ao 9.9.9 in"* ]] || { printf '%s\n' "$out"; fail "version read from stderr"; }
pass "bundled programs that cannot run here are refused with their error and the right hint"

# 13. The bin dir on PATH with a trailing slash still counts as on PATH.
rm -f "$HOME/.local/bin/ao"   # section 6 left a foreign one there
out="$(PATH="$HOME/.local/bin/:/usr/bin:/bin:/usr/sbin:/sbin" sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "install with a trailing-slash PATH entry"
[[ "$out" != *"is not on your PATH"* && "$out" != *"another ao comes first"* ]] || { printf '%s\n' "$out"; fail "trailing-slash PATH entry not recognised"; }
[[ "$out" == *$'\n    ao setup\n'* ]] || fail "next step should be plain ao setup when on PATH"
pass "PATH entries compared by resolved folder"

# 14. Empty flag values are errors, never a silent default (or an unverified bundle).
for arg in "--bundle=" "--version="; do
	if sh "$installer" "$arg" >"$root/flag.out" 2>&1; then fail "accepted empty value: $arg"; fi
	grep -q "needs a" "$root/flag.out" || { cat "$root/flag.out"; fail "empty-value message for $arg"; }
done
if sh "$installer" --bundle "$bundle" --sha256= >"$root/flag.out" 2>&1; then fail "accepted an empty --sha256="; fi
grep -q "needs a" "$root/flag.out" || { cat "$root/flag.out"; fail "empty-value message for --sha256="; }
if sh "$installer" --bundle "" >"$root/flag.out" 2>&1; then fail "accepted --bundle ''"; fi
pass "empty flag values refused"

# 15. A required program that is not executable is refused.
mkdir -p "$root/noexec"
tar -xzf "$bundle" -C "$root/noexec"
chmod -x "$root/noexec/resources/daemon/ao-chat-host"
tar -czf "$root/noexec.tar.gz" -C "$root/noexec" resources
if sh "$installer" --bundle "$root/noexec.tar.gz" >"$root/noexec.out" 2>&1; then fail "installed a package with a non-executable ao-chat-host"; fi
grep -q "daemon/ao-chat-host is not executable" "$root/noexec.out" || { cat "$root/noexec.out"; fail "non-executable message"; }
pass "non-executable bundled program refused"

# 16. A daemon in an unknown state keeps every release; a dead one's run file does not.
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install before run-file checks"
n0="$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
sleep 300 & alive=$!
printf '{"pid": %s, "port": 1, "startedAt": "2026-01-01T00:00:00Z"}\n' "$alive" > "$HOME/.ao/running.json"
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "install with a live unknown daemon"
kill "$alive"; wait "$alive" 2>/dev/null || true
n1="$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$n1" -eq $((n0 + 1)) ]] || fail "pruned while a daemon of unknown state was alive ($n0 -> $n1)"
[[ "$out" == *"Kept older releases"* ]] || fail "no note that pruning was skipped"
printf '{"pid": %s, "port": 1, "startedAt": "2026-01-01T00:00:00Z"}\n' "$(dead_pid)" > "$HOME/.ao/running.json"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install with a stale run file"
rm -f "$HOME/.ao/running.json"
n2="$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
if [[ "$(uname -s)" == Linux ]]; then
	# A pid can be hidden on Linux (as `ao status` assumes): a stale run file keeps all.
	[[ "$n2" -eq $((n1 + 1)) ]] || fail "pruned on Linux with a stale run file ($n1 -> $n2)"
	sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install after the stale run file"
	[[ "$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" -eq 2 ]] || fail "pruning did not resume once the run file was gone"
else
	[[ "$n2" -eq 2 ]] || fail "a dead daemon's run file blocked pruning ($n2 releases)"
fi
pass "unknown daemon state keeps releases; a stale run file only on Linux"

# 17b. If writing the launcher fails after the switch, current goes back.
mkdir -p "$root/failmv"
# shellcheck disable=SC2016 # the stub's own $vars, expanded when it runs
printf '#!/bin/sh\nfor last; do :; done\ncase "$last" in */.local/bin/ao) exit 1 ;; esac\nexec /bin/mv "$@"\n' > "$root/failmv/mv"
chmod +x "$root/failmv/mv"
before="$(readlink "$HOME/.ao/host/current")"
if PATH="$root/failmv:$PATH" sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/failmv.out" 2>&1; then fail "succeeded although the launcher could not be written"; fi
grep -q "could not write $HOME/.local/bin/ao; the previous install is unchanged" "$root/failmv.out" || { cat "$root/failmv.out"; fail "launcher-failure message"; }
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "current was not restored after the launcher failed"
pass "launcher write failure rolls current back"
# If even the switch back fails, the install says so rather than "unchanged".
mkdir -p "$root/failall"
# shellcheck disable=SC2016 # the stubs' own $vars, expanded when they run
printf '#!/bin/sh\nfor last; do :; done\ncase "$last" in */.local/bin/ao) : > "%s"; exit 1 ;; */current) [ -e "%s" ] && exit 1 ;; esac\nexec /bin/mv "$@"\n' "$root/failall/tripped" "$root/failall/tripped" > "$root/failall/mv"
# shellcheck disable=SC2016
printf '#!/bin/sh\nfor last; do :; done\ncase "$last" in */current|*/.current.*) [ -e "%s" ] && exit 1 ;; esac\nexec /bin/ln "$@"\n' "$root/failall/tripped" > "$root/failall/ln"
chmod +x "$root/failall/mv" "$root/failall/ln"
if PATH="$root/failall:$PATH" sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/failall.out" 2>&1; then fail "succeeded although nothing could be written"; fi
grep -q "could not switch $HOME/.ao/host/current back" "$root/failall.out" || { cat "$root/failall.out"; fail "a failed rollback was reported as unchanged"; }
if grep -q "previous install is unchanged" "$root/failall.out"; then fail "claimed unchanged after a failed rollback"; fi
# Put the install right again for the checks that follow.
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "reinstall after the rollback check"
pass "a failed rollback is reported as such"

# 17. A launcher folder that cannot be created stops the install before current moves.
before="$(readlink "$HOME/.ao/host/current")"
: > "$root/notadir"
if AO_INSTALL_BIN_DIR="$root/notadir" sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/bin.out" 2>&1; then fail "installed with an unusable bin dir"; fi
grep -q "cannot create $root/notadir" "$root/bin.out" || { cat "$root/bin.out"; fail "bin-dir message"; }
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "an unusable bin dir still switched current"
pass "unusable bin dir refused before switching current"

# 18. A running daemon under a HOME with a comma (which the status parser cannot
# read whole) keeps its release across two upgrades.
comma="$root/a,b"
mkdir -p "$comma"
HOME="$comma" sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install into a HOME with a comma"
c_first="$(readlink "$comma/.ao/host/current")"
HOME="$comma" AO_PORT=$((AO_PORT + 1)) "$comma/.local/bin/ao" serve --json >/dev/null 2>&1 || fail "ao serve in a HOME with a comma"
HOME="$comma" AO_PORT=$((AO_PORT + 1)) sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 1 (comma HOME)"
HOME="$comma" AO_PORT=$((AO_PORT + 1)) sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 2 (comma HOME)"
[[ -d "$c_first" ]] || { HOME="$comma" AO_PORT=$((AO_PORT + 1)) "$comma/.local/bin/ao" stop >/dev/null 2>&1; fail "pruned the running daemon's release under a HOME with a comma"; }
HOME="$comma" AO_PORT=$((AO_PORT + 1)) "$comma/.local/bin/ao" stop >/dev/null 2>&1
pass "running release kept when its path cannot be parsed (comma in HOME)"

# 19. A daemon started through a link outside ~/.ao/host (setup-self-hosted.sh's
# ~/.local/bin/ao link, a user's own link) keeps its release across two upgrades.
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install before the link check"
l_first="$(readlink "$HOME/.ao/host/current")"
mkdir -p "$root/linkbin"
ln -s "$HOME/.ao/host/current/resources/daemon/ao" "$root/linkbin/ao"
AO_PORT=$lport "$root/linkbin/ao" serve --json >/dev/null 2>&1 || fail "ao serve through an outside link"
AO_PORT=$lport sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 1 (outside link)"
AO_PORT=$lport sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 2 (outside link)"
kept=true; [[ -d "$l_first" ]] || kept=false
AO_PORT=$lport "$root/linkbin/ao" stop >/dev/null 2>&1 || AO_PORT=$lport ao stop >/dev/null 2>&1 || true
"$kept" || fail "pruned the release of a daemon started through a link outside ~/.ao/host"
pass "daemon started through an outside link keeps its release"

# 20. A daemon on another data dir (invisible to the default \`ao status\`) keeps its
# release; once it stops, the next upgrade prunes it.
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install before the data-dir check"
d_first="$(readlink "$HOME/.ao/host/current")"
other() { AO_DATA_DIR="$root/otherdata" AO_RUN_FILE="$root/otherdata/running.json" AO_PORT=$oport "$d_first/resources/daemon/ao" "$@"; }
mkdir -p "$root/otherdata"
other serve --json >/dev/null 2>&1 || fail "ao serve on another data dir"
[[ "$(ao status --json 2>/dev/null)" == *stopped* ]] || { other stop >/dev/null 2>&1; fail "the default ao status should not see the other daemon"; }
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 1 (other data dir)"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade 2 (other data dir)"
kept=true; [[ -d "$d_first" ]] || kept=false
# Without a readable process table (macOS: a failing lsof), nothing is pruned either.
if [[ "$(uname -s)" == Darwin ]]; then
	out="$(PATH="$root/nolsof:$PATH" sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "upgrade with a failing lsof (other data dir)"
	[[ "$out" == *"Kept older releases"* ]] || { other stop >/dev/null 2>&1; fail "pruned without a readable process table"; }
	# An lsof that exits 0 with a scan missing this very shell is no inventory either.
	mkdir -p "$root/emptylsof"
	printf '#!/bin/sh\nexit 0\n' > "$root/emptylsof/lsof"
	chmod +x "$root/emptylsof/lsof"
	out="$(PATH="$root/emptylsof:$PATH" sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || fail "upgrade with an empty lsof scan (other data dir)"
	[[ "$out" == *"Kept older releases"* ]] || { other stop >/dev/null 2>&1; fail "pruned on an lsof scan that missed this shell"; }
fi
other stop >/dev/null 2>&1 || true
# `ao stop` can return while the daemon is still exiting; wait for its programs.
for _ in $(seq 100); do pgrep -f "$d_first/" >/dev/null 2>&1 || break; sleep 0.1; done
"$kept" || fail "pruned the release of a daemon on another data dir"
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || { printf '%s\n' "$out"; fail "upgrade after the other daemon stopped"; }
[[ ! -d "$d_first" ]] || { printf '%s\n' "$out"; pgrep -fl "$d_first" || true; fail "kept a release after its daemon stopped"; }
pass "daemon on another data dir keeps its release until it stops"

# 21. Links are checked whole: a target with spaces that climbs out is refused, a
# hard link is refused, and a link with spaces that stays inside is fine.
mkdir -p "$root/spacey/resources"
ln -s 'x ../../../ESC' "$root/spacey/resources/l"
tar -czf "$root/spacey.tar.gz" -C "$root/spacey" resources
if sh "$installer" --bundle "$root/spacey.tar.gz" >"$root/spacey.out" 2>&1; then fail "accepted a link whose target with spaces climbs out"; fi
grep -q "link that points outside resources/" "$root/spacey.out" || { cat "$root/spacey.out"; fail "spaced escaping-link message"; }
mkdir -p "$root/hard/resources"
echo x > "$root/hard/resources/a"
ln "$root/hard/resources/a" "$root/hard/resources/b"
tar -czf "$root/hard.tar.gz" -C "$root/hard" resources
if sh "$installer" --bundle "$root/hard.tar.gz" >"$root/hard.out" 2>&1; then fail "accepted a hard link"; fi
grep -q "contains a hard link" "$root/hard.out" || { cat "$root/hard.out"; fail "hard-link message"; }
mkdir -p "$root/okspace"
tar -xzf "$bundle" -C "$root/okspace"
ln -s 'daemon' "$root/okspace/resources/a -> b"
tar -czf "$root/okspace.tar.gz" -C "$root/okspace" resources
sh "$installer" --bundle "$root/okspace.tar.gz" >"$root/okspace.out" 2>&1 || { cat "$root/okspace.out"; fail "refused a package with a safe link whose name has spaces and an arrow"; }
ln -s 'daemon' "$root/okspace/resources/docs link to examples"
tar -czf "$root/okspace2.tar.gz" -C "$root/okspace" resources
sh "$installer" --bundle "$root/okspace2.tar.gz" >"$root/okspace2.out" 2>&1 || { cat "$root/okspace2.out"; fail "refused a safe link named like a hard-link listing"; }
# A link may climb only before it descends: through a component that is itself a
# link (up -> ../..), "up/../.." would resolve outside although its depth looks fine.
mkdir -p "$root/hop/resources/a/b"
ln -s '../..' "$root/hop/resources/a/b/up"
ln -s 'up/../../ESC' "$root/hop/resources/a/b/x"
tar -czf "$root/hop.tar.gz" -C "$root/hop" resources
if sh "$installer" --bundle "$root/hop.tar.gz" >"$root/hop.out" 2>&1; then fail "accepted a link that climbs after descending"; fi
grep -q "link that points outside resources/" "$root/hop.out" || { cat "$root/hop.out"; fail "climb-after-descend message"; }
# Names must be plain: a "." component would make resources/./l look one folder
# deeper than it is, so its "../ESC" would pass the depth check yet resolve outside.
python3 - "$root/dot.tar.gz" <<'PY'
import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as t:
    for name, kind, target in (("resources", tarfile.DIRTYPE, ""), ("resources/./l", tarfile.SYMTYPE, "../ESC")):
        i = tarfile.TarInfo(name); i.type = kind; i.linkname = target; i.mode = 0o755
        t.addfile(i)
PY
if sh "$installer" --bundle "$root/dot.tar.gz" >"$root/dot.out" 2>&1; then fail "accepted a link named through a . component"; fi
grep -q "paths outside resources/" "$root/dot.out" || { cat "$root/dot.out"; fail "dot-component message"; }
pass "links checked whole: spaced escape and hard link refused, spaced safe link accepted"

# --version with only a "v" is refused like an empty one, in both spellings.
for form in "--version v" "--version=v"; do
	# shellcheck disable=SC2086 # the form is split on purpose
	if sh "$installer" $form >"$root/vv.out" 2>&1; then fail "accepted $form"; fi
	grep -q "version needs a value" "$root/vv.out" || { cat "$root/vv.out"; fail "$form message"; }
done
pass "--version v is refused"

# 22. No .sha256 and an API that does not answer: says so, rather than "none published".
mkdir -p "$root/rel/latest/download"
case "$(uname -s)" in Darwin) tos=darwin ;; *) tos=linux ;; esac
case "$(uname -m)" in arm64|aarch64) tarch=arm64 ;; *) tarch=x64 ;; esac
ln -s "$bundle" "$root/rel/latest/download/ao-host-$tos-$tarch.tar.gz"
if AO_INSTALL_BASE_URL="file://$root/rel" AO_INSTALL_API_URL="file://$root/noapi" sh "$installer" >"$root/api.out" 2>&1; then fail "installed with no checksum"; fi
grep -q "did not answer with its checksum" "$root/api.out" || { cat "$root/api.out"; fail "unanswered-API message"; }
pass "an unanswered release API is reported as such"

# 23. A download cut off partway runs nothing: the body only runs from main's last line.
size="$(wc -c < "$installer" | tr -d ' ')"
for cut in 400 $((size / 3)) $((size / 2)) $((size - 20)); do
	cuthome="$root/cut-$cut"
	mkdir -p "$cuthome"
	head -c "$cut" "$installer" | HOME="$cuthome" sh -s -- --bundle "$bundle" >/dev/null 2>&1 || true
	[[ -z "$(ls -A "$cuthome")" ]] || fail "a script cut at byte $cut of $size still did something"
done
pass "a truncated script does nothing"

# 24. An https base stays on https, redirects included; a plain http base (a local
# mirror) is fetched as given. A curl stand-in records its arguments and fails.
mkdir -p "$root/argcurl"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/curl.args"\nexit 22\n' "$root" > "$root/argcurl/curl"
chmod +x "$root/argcurl/curl"
for base in https://example.invalid/rel http://127.0.0.1:9/rel; do
	rm -f "$root/curl.args"
	if HOME="$root/tlshome" AO_INSTALL_BASE_URL="$base" PATH="$root/argcurl:$PATH" sh "$installer" >/dev/null 2>&1; then fail "installed through a failing curl"; fi
	[[ -s "$root/curl.args" ]] || fail "curl was not called for $base"
	case "$base" in
		https://*) grep -v -- '--proto =https --proto-redir =https --tlsv1.2' "$root/curl.args" | grep -q . && { cat "$root/curl.args"; fail "an https download without --proto =https"; } ;;
		*) grep -q -- '--proto' "$root/curl.args" && { cat "$root/curl.args"; fail "an http mirror got --proto =https"; } ;;
	esac
done
pass "https downloads refuse a redirect to http; an http mirror is fetched as given"

# 25. A refused install into a fresh HOME leaves no empty folders behind.
mkdir -p "$root/emptyhome"
if HOME="$root/emptyhome" sh "$installer" --bundle "$bundle" --sha256 "$(printf '0%.0s' {1..64})" >/dev/null 2>&1; then fail "accepted a wrong checksum"; fi
[[ -z "$(ls -A "$root/emptyhome")" ]] || { find "$root/emptyhome"; fail "a refused install left folders behind"; }
pass "a refused install leaves no empty folders"

# 26. A program other than ao running from a release (the bundled tmux outlives the
# daemon) keeps that release when it would otherwise be pruned.
kh="$root/keephome"
mkdir -p "$kh"
HOME="$kh" sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "install for the tmux check"
# shellcheck disable=SC2012 # release folder names are timestamps
oldest="$(cd "$kh/.ao/host/releases" && pwd -P)/$(ls "$kh/.ao/host/releases" | head -n 1)"
# The release's own tmux server, as a daemon leaves it, on a socket of its own.
held_tmux=("$oldest/resources/tmux/bin/tmux" -S "$root/held.sock")
TERM=xterm "${held_tmux[@]}" new-session -d "sleep 300" || fail "start the release's tmux"
for _ in 1 2 3; do HOME="$kh" sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade for the tmux check"; done
[[ -d "$oldest" ]] || { "${held_tmux[@]}" kill-server; fail "pruned a release its tmux server still runs from"; }
"${held_tmux[@]}" kill-server 2>/dev/null || true
HOME="$kh" sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "upgrade after the program ended"
[[ ! -d "$oldest" ]] || fail "kept a release nothing runs from any more"
pass "a release its tmux server still runs from is kept until the server ends"

# 27. Nightly asset probes bound both per-probe header wait and total lookup time,
# while preserving 404 fallback and successful nightly lookup.
python3 - "$installer" "$bundle" "$digest" "$root" <<'PY' || fail "nightly probe timeout and fallback checks"
import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
import time

installer, bundle, digest, root = sys.argv[1:5]
with open(bundle, "rb") as f:
    bundle_bytes = f.read()

state = {"tags": [], "modes": {}}

class NightlyHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_HEAD(self):
        self._handle(head=True)
    def do_GET(self):
        self._handle(head=False)
    def _handle(self, head):
        if self.path.startswith("/api/releases"):
            body = json.dumps([{"tag_name": t} for t in state["tags"]]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head:
                self.wfile.write(body)
            return
        if self.path.endswith(".sha256"):
            body = f"{digest}  asset\n".encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head:
                self.wfile.write(body)
            return
        mode = "404"
        for tag, m in state["modes"].items():
            if f"/download/{tag}/" in self.path:
                mode = m
                break
        if mode == "hang":
            time.sleep(30)
            return
        if mode == "200":
            self.send_response(200)
            self.send_header("Content-Length", str(len(bundle_bytes)))
            self.end_headers()
            if not head:
                self.wfile.write(bundle_bytes)
            return
        if mode == "503":
            self.send_response(503)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

class ReusableServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

srv = ReusableServer(("127.0.0.1", 0), NightlyHandler)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()

def run_nightly(name, probe_t, lookup_t):
    h = os.path.join(root, f"nightly-{name}")
    os.makedirs(h, exist_ok=True)
    env = {
        "HOME": h,
        "PATH": os.environ["PATH"],
        "AO_INSTALL_BASE_URL": f"http://127.0.0.1:{port}/rel",
        "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
        "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": str(probe_t),
        "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": str(lookup_t),
    }
    t0 = time.monotonic()
    p = subprocess.run(["sh", installer, "--nightly"], env=env, capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr, time.monotonic() - t0

try:
    state["tags"] = ["v0.1.0-nightly.1"]
    state["modes"] = {"v0.1.0-nightly.1": "hang"}
    rc, out, dt = run_nightly("hang1", 1, 5)
    assert rc != 0 and "timed out looking up nightly release" in out, (rc, dt, out)
    assert dt < 4.0, f"single probe took too long: {dt:.2f}s"

    state["tags"] = [f"v0.1.0-nightly.{i}" for i in range(1, 5)]
    state["modes"] = {t: "hang" for t in state["tags"]}
    rc, out, dt = run_nightly("hang4", 2, 3)
    assert rc != 0 and "timed out looking up nightly release" in out, (rc, dt, out)
    assert dt < 5.5, f"multi-candidate lookup exceeded shared deadline: {dt:.2f}s"

    state["tags"] = ["v0.1.0-nightly.1", "v0.1.0-nightly.2"]
    state["modes"] = {"v0.1.0-nightly.1": "404", "v0.1.0-nightly.2": "200"}
    rc, out, dt = run_nightly("fallback", 2, 10)
    assert rc == 0 and "v0.1.0-nightly.2" in out, (rc, out)

    state["modes"] = {"v0.1.0-nightly.1": "404", "v0.1.0-nightly.2": "404"}
    rc, out, dt = run_nightly("all404", 2, 10)
    assert rc != 0 and "no nightly release has" in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.1"]
    state["modes"] = {"v0.1.0-nightly.1": "503"}
    rc, out, dt = run_nightly("err503", 2, 10)
    assert rc != 0 and "HTTP 503" in out and "no nightly release has" not in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.1", "v0.1.0-nightly.2"]
    state["modes"] = {"v0.1.0-nightly.1": "503", "v0.1.0-nightly.2": "hang"}
    rc, out, dt = run_nightly("503thenhang", 1, 5)
    assert rc != 0 and "HTTP 503" in out and "timed out looking up nightly release" not in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.1", "v0.1.0-nightly.2"]
    state["modes"] = {"v0.1.0-nightly.1": "hang", "v0.1.0-nightly.2": "200"}
    rc, out, dt = run_nightly("hangthen200", 1, 5)
    assert rc != 0 and "timed out looking up nightly release" in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.1", "v0.1.0-nightly.2"]
    state["modes"] = {"v0.1.0-nightly.1": "503", "v0.1.0-nightly.2": "200"}
    rc, out, dt = run_nightly("503then200", 2, 10)
    assert rc != 0 and "HTTP 503" in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.3"]
    state["modes"] = {"v0.1.0-nightly.3": "200"}
    rc, out, dt = run_nightly("padded", "002", "008")
    assert rc == 0 and "v0.1.0-nightly.3" in out, (rc, out)

    state["tags"] = ["v0.1.0-nightly.3"]
    state["modes"] = {"v0.1.0-nightly.3": "200"}
    rc, out, dt = run_nightly("ok", 2, 10)
    assert rc == 0 and "v0.1.0-nightly.3" in out, (rc, out)

    file_rel = os.path.join(root, "file-rel")
    asset_name = os.path.basename(bundle)
    tag2_dir = os.path.join(file_rel, "download", "v0.1.0-nightly.2")
    os.makedirs(tag2_dir, exist_ok=True)
    with open(os.path.join(tag2_dir, asset_name), "wb") as f:
        f.write(bundle_bytes)
    with open(os.path.join(tag2_dir, asset_name + ".sha256"), "w") as f:
        f.write(f"{digest}  {asset_name}\n")
    state["tags"] = ["v0.1.0-nightly.1", "v0.1.0-nightly.2"]
    h_file = os.path.join(root, "nightly-file")
    os.makedirs(h_file, exist_ok=True)
    p = subprocess.run(
        ["sh", installer, "--nightly"],
        env={
            "HOME": h_file,
            "PATH": os.environ["PATH"],
            "AO_INSTALL_BASE_URL": f"file://{file_rel}",
            "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
            "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
            "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
        },
        capture_output=True,
        text=True,
    )
    file_out = p.stdout + p.stderr
    assert p.returncode == 0 and "v0.1.0-nightly.2" in file_out, (p.returncode, file_out)

    if os.geteuid() != 0:
        tag1_dir = os.path.join(file_rel, "download", "v0.1.0-nightly.1")
        os.makedirs(tag1_dir, exist_ok=True)
        unreadable = os.path.join(tag1_dir, asset_name)
        with open(unreadable, "wb") as f:
            f.write(bundle_bytes)
        os.chmod(unreadable, 0o000)
        h_perm = os.path.join(root, "nightly-file-perm")
        os.makedirs(h_perm, exist_ok=True)
        p_perm = subprocess.run(
            ["sh", installer, "--nightly"],
            env={
                "HOME": h_perm,
                "PATH": os.environ["PATH"],
                "AO_INSTALL_BASE_URL": f"file://{file_rel}",
                "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
                "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
                "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
            },
            capture_output=True,
            text=True,
        )
        os.chmod(unreadable, 0o600)
        perm_out = p_perm.stdout + p_perm.stderr
        assert p_perm.returncode != 0 and "curl exited 37" in perm_out, (p_perm.returncode, perm_out)

        os.chmod(tag1_dir, 0o000)
        h_dirperm = os.path.join(root, "nightly-file-dirperm")
        os.makedirs(h_dirperm, exist_ok=True)
        p_dirperm = subprocess.run(
            ["sh", installer, "--nightly"],
            env={
                "HOME": h_dirperm,
                "PATH": os.environ["PATH"],
                "AO_INSTALL_BASE_URL": f"file://{file_rel}",
                "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
                "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
                "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
            },
            capture_output=True,
            text=True,
        )
        os.chmod(tag1_dir, 0o755)
        dirperm_out = p_dirperm.stdout + p_dirperm.stderr
        assert p_dirperm.returncode != 0 and "curl exited 37" in dirperm_out, (p_dirperm.returncode, dirperm_out)

        space_rel = os.path.join(root, "file rel")
        space_tag1 = os.path.join(space_rel, "download", "v0.1.0-nightly.1")
        os.makedirs(space_tag1, exist_ok=True)
        space_unreadable = os.path.join(space_tag1, asset_name)
        with open(space_unreadable, "wb") as f:
            f.write(bundle_bytes)
        os.chmod(space_unreadable, 0o000)
        h_space = os.path.join(root, "nightly-file-space")
        os.makedirs(h_space, exist_ok=True)
        p_space = subprocess.run(
            ["sh", installer, "--nightly"],
            env={
                "HOME": h_space,
                "PATH": os.environ["PATH"],
                "AO_INSTALL_BASE_URL": f"file://localhost{space_rel.replace(' ', '%20')}",
                "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
                "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
                "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
            },
            capture_output=True,
            text=True,
        )
        os.chmod(space_unreadable, 0o600)
        space_out = p_space.stdout + p_space.stderr
        assert p_space.returncode != 0 and "curl exited 37" in space_out, (p_space.returncode, space_out)

        os.chmod(space_unreadable, 0o000)
        for auth in ("127.0.0.1", "LOCALHOST"):
            h_auth = os.path.join(root, f"nightly-file-{auth}")
            os.makedirs(h_auth, exist_ok=True)
            p_auth = subprocess.run(
                ["sh", installer, "--nightly"],
                env={
                    "HOME": h_auth,
                    "PATH": os.environ["PATH"],
                    "AO_INSTALL_BASE_URL": f"file://{auth}{space_rel.replace(' ', '%20')}",
                    "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
                    "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
                    "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
                },
                capture_output=True,
                text=True,
            )
            auth_out = p_auth.stdout + p_auth.stderr
            assert p_auth.returncode != 0 and "curl exited 37" in auth_out, (auth, p_auth.returncode, auth_out)
        os.chmod(space_unreadable, 0o600)

    eloop_rel = os.path.join(root, "file-eloop")
    eloop_tag1 = os.path.join(eloop_rel, "download", "v0.1.0-nightly.1")
    os.makedirs(eloop_tag1, exist_ok=True)
    os.symlink(asset_name, os.path.join(eloop_tag1, asset_name))
    eloop_tag2 = os.path.join(eloop_rel, "download", "v0.1.0-nightly.2")
    os.makedirs(eloop_tag2, exist_ok=True)
    with open(os.path.join(eloop_tag2, asset_name), "wb") as f:
        f.write(bundle_bytes)
    with open(os.path.join(eloop_tag2, asset_name + ".sha256"), "w") as f:
        f.write(f"{digest}  {asset_name}\n")
    h_eloop = os.path.join(root, "nightly-file-eloop")
    os.makedirs(h_eloop, exist_ok=True)
    p_eloop = subprocess.run(
        ["sh", installer, "--nightly"],
        env={
            "HOME": h_eloop,
            "PATH": os.environ["PATH"],
            "AO_INSTALL_BASE_URL": f"file://{eloop_rel}",
            "AO_INSTALL_API_URL": f"http://127.0.0.1:{port}/api",
            "AO_INSTALL_NIGHTLY_PROBE_TIMEOUT": "2",
            "AO_INSTALL_NIGHTLY_LOOKUP_TIMEOUT": "10",
        },
        capture_output=True,
        text=True,
    )
    eloop_out = p_eloop.stdout + p_eloop.stderr
    assert p_eloop.returncode != 0 and "curl exited 37" in eloop_out, (p_eloop.returncode, eloop_out)
finally:
    srv.shutdown()
PY
pass "nightly asset probes bound per-probe and overall lookup time with 404 fallback"

printf 'install.sh: all checks passed\n'
