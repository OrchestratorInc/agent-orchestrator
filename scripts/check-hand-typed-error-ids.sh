#!/usr/bin/env bash
# Fails when code builds an error ID from a string literal, including parsing
# one (errid.Parse, parseErrorId), which accepts any ten digits. Every ID in
# code is a constant generated from contracts/errors/ids.json by
# `npm run errid`, so an ID that is not in the registry cannot appear. Generated and test files are
# exempt, and so is error-id.ts, whose parser is the one place a checked string
# becomes an ErrorId.
#
# Each file is matched as a whole, so a literal on the line after the opening
# parenthesis, a raw (backtick) string, and a cast split across lines are caught.
# ponytail: a pattern, not a parser. It does not see an ID typed into a typed
# constant or variable (`const x errid.ID = "..."`); move the check into
# generrid with go/ast if that ever shows up.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Prints file:line for every match of the pattern in the files named on stdin.
matches() {
	# shellcheck disable=SC2016 # the single-quoted text is Perl, not shell
	xargs -0 perl -0777 -ne '
		BEGIN { $pattern = shift @ARGV }
		while (/$pattern/g) {
			my $line = 1 + (substr($_, 0, $-[0]) =~ tr/\n//);
			print "$ARGV:$line\n";
		}
	' "$1"
}

status=0
go_hits=$(git ls-files -z -- '*.go' ':!*_test.go' ':!*_gen.go' |
	matches 'errid\.(?:Wrap|New|Errorf|ID|Parse)\(\s*["`]')
if [ -n "$go_hits" ]; then
	echo "$go_hits"
	echo "::error::A Go error ID is typed by hand. Register the place in contracts/errors/ids.json, run npm run errid, and use the generated constant."
	status=1
fi
ts_hits=$(git ls-files -z -- '*.ts' '*.tsx' '*.mts' '*.cts' \
	':!*.gen.ts' ':!*.test.ts' ':!*.test.tsx' ':!packages/shared/telemetry/error-id.ts' |
	matches '\bas\s+ErrorId\b|\bparseErrorId\(\s*["\x27`]')
if [ -n "$ts_hits" ]; then
	echo "$ts_hits"
	echo "::error::A TypeScript error ID is typed by hand. Use a generated constant, or parseErrorId for a value read from outside."
	status=1
fi
exit "$status"
