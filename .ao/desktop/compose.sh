#!/usr/bin/env bash
# `docker compose` for the desktop app of this checkout, as in: compose.sh up --build, compose.sh down.
# Another repository's recipe adds its server with a compose file of its own, named in AO_DESKTOP_COMPOSE.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Runs with the same packages share them, runs with different ones never meet.
modules="$(cat "$here/../../frontend/package-lock.json" "$here/../../packages/product-ui/package-lock.json" | if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-12)"
export AO_DESKTOP_MODULES="ao-desktop-modules-$modules"
files=(-f "$here/compose.yaml")
[[ -z "${AO_DESKTOP_COMPOSE:-}" ]] || files+=(-f "$AO_DESKTOP_COMPOSE")
if [[ "$1" == up && -z "${AO_DESKTOP_SETTINGS+set}" ]]; then
	# The tested app gets the settings of this computer's Orchestrator. Its projects stay out: the video can be public.
	AO_DESKTOP_SETTINGS="$(ao config export 2>/dev/null | python3 -c 'import json, sys; d = json.load(sys.stdin); print(json.dumps({**d, "projects": [], "notCopied": []}))' 2>/dev/null || true)"
	export AO_DESKTOP_SETTINGS
fi
docker compose "${files[@]}" "$@"
if [[ "$1" == down ]]; then
	# The packages of older versions, about 2 GB each. Docker keeps what a run still uses.
	docker volume ls -q -f dangling=true -f name=ao-desktop-modules- | grep -v "^$AO_DESKTOP_MODULES" | xargs -r docker volume rm >/dev/null 2>&1 || true
fi
