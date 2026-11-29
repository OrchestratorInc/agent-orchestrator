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
grep -qF "exec \"$HOME/.ao/host/current/resources/daemon/ao\"" "$HOME/.local/bin/ao" || fail "ao script target"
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
ao stop >/dev/null
# A service file that names a release keeps it, as `ao service install` on Linux records one.
mkdir -p "$HOME/.config/systemd/user"
printf 'ExecStart=%s/resources/daemon/ao serve --foreground\n' "$second" > "$HOME/.config/systemd/user/dev-agent-orchestrator-serve.service"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "third install"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "fourth install"
[[ -d "$second" ]] || fail "pruned a release a service file names"
[[ ! -d "$first" ]] || fail "the oldest release was not pruned"
rm "$HOME/.config/systemd/user/dev-agent-orchestrator-serve.service"
sh "$installer" --bundle "$bundle" --sha256 "$digest" >/dev/null 2>&1 || fail "fifth install"
count="$(find "$HOME/.ao/host/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$count" == 2 ]] || fail "expected 2 releases after pruning, found $count"
[[ ! -d "$second" ]] || fail "kept a release nothing uses"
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

printf 'install.sh: all checks passed\n'
