#!/usr/bin/env bash
# Fails when code builds an error ID from a string literal. Every ID in code is
# a constant generated from contracts/errors/ids.json by `npm run errid`, so an
# ID that is not in the registry cannot appear. Generated and test files are
# exempt, and so is error-id.ts, whose parser is the one place a checked string
# becomes an ErrorId.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

status=0
if git grep -nE 'errid\.(Wrap|New|Errorf|ID)\("' -- '*.go' ':!*_test.go' ':!*_gen.go'; then
	echo "::error::A Go error ID is typed by hand. Register the place in contracts/errors/ids.json, run npm run errid, and use the generated constant."
	status=1
fi
# No \b here: git's extended regex does not support it on every platform.
if git grep -nE '(^|[^A-Za-z0-9_])as ErrorId([^A-Za-z0-9_]|$)' -- '*.ts' '*.tsx' '*.mts' '*.cts' \
	':!*.gen.ts' ':!*.test.ts' ':!*.test.tsx' ':!packages/shared/telemetry/error-id.ts'; then
	echo "::error::A TypeScript error ID is typed by hand. Use a generated constant, or parseErrorId for a value read from outside."
	status=1
fi
exit "$status"
