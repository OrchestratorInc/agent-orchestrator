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
cleanup() {
	"$HOME/.local/bin/ao" stop >/dev/null 2>&1 || true
	rm -rf "$root"
}
trap cleanup EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$1"; }
sha() { if command -v shasum >/dev/null; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi; }
digest="$(sha "$bundle")"

# 1. Fresh install, verified checksum, ~/.local/bin not on PATH.
out="$(sh "$installer" --bundle "$bundle" --sha256 "$digest" 2>&1)" || { printf '%s\n' "$out"; fail "fresh install"; }
printf '%s\n' "$out"
[[ -x "$HOME/.local/bin/ao" && ! -L "$HOME/.local/bin/ao" ]] || fail "$HOME/.local/bin/ao is not an executable script"
grep -qF "exec '$HOME/.ao/host/current/resources/daemon/ao' \"\$@\"" "$HOME/.local/bin/ao" || fail "ao script target"
[[ "$out" == *"is not on your PATH"* ]] || fail "missing PATH hint"
[[ "$out" == *"$HOME/.local/bin/ao setup"* ]] || fail "next step should use the full path when ao is not on PATH"
version="$("$HOME/.local/bin/ao" version | awk '{print $1}')"
[[ -n "$version" ]] || fail "ao version"
pass "fresh install ($version)"
first="$(readlink "$HOME/.ao/host/current")"
# Nothing outside ~/.ao and the one link.
extra="$(cd "$HOME" && find . -mindepth 1 -maxdepth 2 ! -path './.ao' ! -path './.ao/*' ! -path './.local' ! -path './.local/bin' | sort)"
[[ -z "$extra" ]] || fail "installer wrote outside ~/.ao: $extra"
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
ln -s 999999 "$HOME/.ao/host/.cli-install.lock"
ln -s 999998 "$HOME/.ao/host/.cli-install.lock.reclaim"
if sh "$installer" --bundle "$bundle" --sha256 "$digest" >"$root/reclaim.out" 2>&1; then fail "reclaimed a lock another install is reclaiming"; fi
grep -q "another install is reclaiming the lock" "$root/reclaim.out" || { cat "$root/reclaim.out"; fail "reclaim message"; }
[[ "$(readlink "$HOME/.ao/host/.cli-install.lock")" == 999999 ]] || fail "changed the lock while another install reclaims it"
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
printf '#!/bin/sh\nexec sleep 120\n' > "$root/hang/curl"
chmod +x "$root/hang/curl"
before="$(readlink "$HOME/.ao/host/current")"
PATH="$root/hang:$PATH" sh "$installer" >"$root/hang.out" 2>&1 &
victim=$!
sleep 2
start=$SECONDS
kill -TERM "$victim"
wait "$victim" 2>/dev/null || true
took=$((SECONDS - start))
[[ "$took" -le 5 ]] || fail "a killed install took ${took}s to stop (download not interruptible)"
[[ ! -L "$HOME/.ao/host/.cli-install.lock" ]] || fail "a killed install left its lock"
[[ -z "$(find "$HOME/.ao/host" -maxdepth 1 -name '.install.*')" ]] || fail "a killed install left its staging folder"
[[ "$(readlink "$HOME/.ao/host/current")" == "$before" ]] || fail "a killed install changed current"
pgrep -f "sleep 120" >/dev/null && { pkill -f "sleep 120"; fail "a killed install left its download running"; }
pass "killed mid-download: stops in ${took}s, nothing left behind"

printf 'install.sh: all checks passed\n'
