#!/usr/bin/env bash
# Builds the CLI-only `ao` download, the standalone CLI without the desktop app:
#   ao_<version>_{darwin_arm64,darwin_x64,linux_x64,linux_arm64}.tar.gz
#   ao_<version>_windows_x64.zip
#   checksums.txt (sha256sum format, one line per archive)
#
# Usage: scripts/cli-release/build.sh <version> [output-dir]
# The output directory defaults to dist/cli at the repository root.
#
# The binaries are cross-compiled with cgo off (the backend has no cgo and its
# SQLite driver is pure Go), so each one is a single static file. The version
# is stamped exactly as frontend/scripts/build-daemon.mjs stamps the desktop
# app's ao: the version without +build metadata, the build time and the
# commit, plus VITE_WORKOS_CLIENT_ID when it is set, so `ao login` signs in to
# the same account as the desktop app.
#
# macOS binaries come out unsigned. The release conductor signs and notarizes
# them and rewrites checksums.txt before anything is published.
set -euo pipefail

version="${1:?usage: build.sh <version> [output-dir]}"
version="${version%%+*}"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
	printf 'invalid version: %s (expected semver without a leading v)\n' "$version" >&2
	exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${2:-$root/dist/cli}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
if compgen -G "$out/ao_*" >/dev/null || [[ -e "$out/checksums.txt" ]]; then
	printf '%s already holds a CLI build; use an empty directory\n' "$out" >&2
	exit 1
fi

for tool in go zip; do
	command -v "$tool" >/dev/null || { printf '%s is required\n' "$tool" >&2; exit 1; }
done
if command -v sha256sum >/dev/null; then
	sha256() { sha256sum "$@"; }
else
	sha256() { shasum -a 256 "$@"; }
fi
# Archive entries owned by root rather than the build user. GNU tar spells it
# differently from bsdtar; macOS also needs COPYFILE_DISABLE so no ._ files.
if tar --version 2>/dev/null | grep -q 'GNU tar'; then
	tar_owner=(--owner=0 --group=0 --numeric-owner)
else
	tar_owner=(--uid 0 --gid 0)
fi

pkg=github.com/aoagents/agent-orchestrator/backend/internal/cli
ldflags="-X $pkg.Version=$version -X $pkg.Date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
commit="$(git -C "$root" rev-parse --short=12 HEAD 2>/dev/null || true)"
[[ -z "$commit" ]] || ldflags+=" -X $pkg.Commit=$commit"
client_id="${VITE_WORKOS_CLIENT_ID:-}"
client_id="${client_id//[[:space:]]/}"
[[ -z "$client_id" ]] || ldflags+=" -X $pkg.defaultWorkOSClientID=$client_id"

stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT

# <archive platform>:<GOOS>:<GOARCH>. Archive names say x64, as the desktop
# assets do; Go says amd64.
targets=(
	darwin_arm64:darwin:arm64
	darwin_x64:darwin:amd64
	linux_x64:linux:amd64
	linux_arm64:linux:arm64
	windows_x64:windows:amd64
)
archives=()
for target in "${targets[@]}"; do
	IFS=: read -r platform goos goarch <<<"$target"
	exe=ao
	[[ "$goos" != windows ]] || exe=ao.exe
	dir="$stage/$platform"
	mkdir -p "$dir"
	printf 'building %s (%s/%s)\n' "$platform" "$goos" "$goarch"
	(cd "$root/backend" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
		go build -trimpath -ldflags "$ldflags" -o "$dir/$exe" ./cmd/ao)
	cp "$root/LICENSE" "$dir/LICENSE"
	cp "$root/scripts/cli-release/README.md" "$dir/README.md"
	chmod 0755 "$dir/$exe"
	chmod 0644 "$dir/LICENSE" "$dir/README.md"
	if [[ "$goos" == windows ]]; then
		archive="ao_${version}_${platform}.zip"
		(cd "$dir" && zip -q -X "$out/$archive" "$exe" LICENSE README.md)
	else
		archive="ao_${version}_${platform}.tar.gz"
		COPYFILE_DISABLE=1 tar "${tar_owner[@]}" -czf "$out/$archive" -C "$dir" "$exe" LICENSE README.md
	fi
	archives+=("$archive")
done

(cd "$out" && sha256 "${archives[@]}" > checksums.txt)
printf 'wrote %s:\n' "$out"
cat "$out/checksums.txt"
