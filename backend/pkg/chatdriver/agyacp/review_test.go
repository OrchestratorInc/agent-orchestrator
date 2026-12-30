package agyacp

import (
	"runtime"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestAgyReadOnlySessionPinsDefaultMode(t *testing.T) {
	session := agyReadOnlySession(acpdriver.LaunchConfig{
		ReadOnly: true,
		Env:      map[string]string{"AO_REVIEW_WORKER_SESSION_ID": "emberswarm-207"},
	})
	if session.Mode != modeDefault {
		t.Fatalf("Mode = %q, want %q", session.Mode, modeDefault)
	}
	if session.PermissionPolicy == nil {
		t.Fatal("PermissionPolicy = nil, want non-nil reviewer policy")
	}
}

func TestReviewerPermissionPolicy(t *testing.T) {
	opts := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	policy := reviewerPermissionPolicy("emberswarm-207")
	submit := `printf '%s' 'LGTM' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body -`
	if runtime.GOOS == "windows" {
		submit = `'"LGTM"' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body-json -`
	}

	tests := []struct {
		name string
		kind acpsdk.ToolKind
		raw  any
		want acpsdk.PermissionOptionId
	}{
		{name: "read tool allowed", kind: acpsdk.ToolKindRead, want: "allow-once"},
		{name: "search tool allowed", kind: acpsdk.ToolKindSearch, want: "allow-once"},
		{name: "fetch tool allowed", kind: acpsdk.ToolKindFetch, want: "allow-once"},
		{name: "think tool allowed", kind: acpsdk.ToolKindThink, want: "allow-once"},
		{name: "edit tool rejected", kind: acpsdk.ToolKindEdit, want: "reject-once"},
		{name: "delete tool rejected", kind: acpsdk.ToolKindDelete, want: "reject-once"},
		{name: "move tool rejected", kind: acpsdk.ToolKindMove, want: "reject-once"},
		{
			name: "agy CommandLine gh pr view allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "gh pr view 42 --json title,body"},
			want: "allow-once",
		},
		{
			name: "git diff allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git diff --no-ext-diff --no-textconv main...HEAD"},
			want: "allow-once",
		},
		{
			name: "git diff without the helper flags rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git diff main...HEAD"},
			want: "reject-once",
		},
		{
			name: "git log with only one helper flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git log --no-textconv -p"},
			want: "reject-once",
		},
		{
			name: "helper flag taken as another option's value rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git show --no-ext-diff --format --no-textconv HEAD"},
			want: "reject-once",
		},
		{
			name: "verbose git status rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git status -sv"},
			want: "reject-once",
		},
		{
			name: "shortened verbose git status rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git status --verb"},
			want: "reject-once",
		},
		{
			name: "shell-wrapped git status allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"command": "/bin/zsh -lc 'git status --short'"},
			want: "allow-once",
		},
		{
			name: "review submit pipe allowed for matching worker",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": submit},
			want: "allow-once",
		},
		{
			name: "review submit pipe rejected for other worker",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": strings.Replace(submit, "emberswarm-207", "other-worker", 1)},
			want: "reject-once",
		},
		{
			name: "git diff with --output rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git diff --no-ext-diff --no-textconv --output=/tmp/evil.patch"},
			want: "reject-once",
		},
		{
			name: "command before the shell wrapper rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `touch forbidden.txt; /bin/sh -c 'git status --short'`},
			want: "reject-once",
		},
		{
			name: "substitution before the shell wrapper rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `$(touch forbidden.txt)/bin/sh -c 'git status --short'`},
			want: "reject-once",
		},
		{
			name: "assignment before the shell wrapper rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `PATH=/tmp/bin /bin/sh -c 'git status --short'`},
			want: "reject-once",
		},
		{
			name: "extra shell arguments rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `/bin/sh -c 'git status --short' && touch forbidden.txt`},
			want: "reject-once",
		},
		{
			name: "shell outside a system directory rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `./tools/sh -c 'git status --short'`},
			want: "reject-once",
		},
		{
			name: "single-quoted output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv '--output=out.patch'`},
			want: "reject-once",
		},
		{
			name: "double-quoted output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv "-o" out.patch`},
			want: "reject-once",
		},
		{
			name: "partly quoted output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv --out"put"=out.patch`},
			want: "reject-once",
		},
		{
			name: "escaped output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv --out\put=out.patch`},
			want: "reject-once",
		},
		{
			name: "brace-expanded output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv --out{put=out.patch,put=other.patch}`},
			want: "reject-once",
		},
		{
			name: "brace list rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv {a,b}`},
			want: "reject-once",
		},
		{
			name: "brace range rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git log --no-ext-diff --no-textconv -{1..3}`},
			want: "reject-once",
		},
		{
			name: "brace list in a wrapped command rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `sh -c 'git diff --no-ext-diff --no-textconv {a,b}'`},
			want: "reject-once",
		},
		{
			name: "external diff helper rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git log --no-ext-diff --no-textconv -p --ext-diff`},
			want: "reject-once",
		},
		{
			name: "parenthesized expression rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv "\" (New-Item forbidden.txt) \""`},
			want: "reject-once",
		},
		{
			name: "text conversion helper rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git show --no-ext-diff --no-textconv --textconv HEAD:a.txt`},
			want: "reject-once",
		},
		{
			name: "unquoted commit peel allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv HEAD^{commit}`},
			want: "allow-once",
		},
		{
			name: "parameter-expanded output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv ${AO_UNSET:---output=out.patch}`},
			want: "reject-once",
		},
		{
			name: "glob that could expand to an output flag rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv *`},
			want: "reject-once",
		},
		{
			name: "argument that leaves its quotes in fish rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv '\'\''(touch forbidden.txt)'\''\'`},
			want: "reject-once",
		},
		{
			name: "output flag after a comment mark rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv # --output=out.patch`},
			want: "reject-once",
		},
		{
			name: "output flag inside a mismatched quote rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv "\" --output=out.patch "`},
			want: "reject-once",
		},
		{
			name: "output indicator allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv --output-indicator-new=+ HEAD`},
			want: "allow-once",
		},
		{
			name: "quoted read-only arguments allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git diff --no-ext-diff --no-textconv 'HEAD^{commit}' -- 'src/*.go'`},
			want: "allow-once",
		},
		{
			name: "pathspec glob after -- allowed",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `git log --no-ext-diff --no-textconv --format='%h %s' -- *.go`},
			want: "allow-once",
		},
		{
			name: "chained shell command rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git status && rm -rf ."},
			want: "reject-once",
		},
		{
			name: "git push rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git push origin main"},
			want: "reject-once",
		},
		{
			name: "gh pr merge rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "gh pr merge 42"},
			want: "reject-once",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kind := tc.kind
			got, handled := policy(ports.PermissionModeAuto, acpsdk.RequestPermissionRequest{
				ToolCall: acpsdk.ToolCallUpdate{Kind: &kind, RawInput: tc.raw},
				Options:  opts,
			})
			if !handled || got != tc.want {
				t.Fatalf("policy = (%q, %v), want (%q, true)", got, handled, tc.want)
			}
		})
	}

	// Without reject options, a denied call cancels rather than parking for a human.
	editKind := acpsdk.ToolKindEdit
	got, handled := policy(ports.PermissionModeAuto, acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{Kind: &editKind},
		Options:  []acpsdk.PermissionOption{{OptionId: "allow-once", Kind: acpsdk.PermissionOptionKindAllowOnce}},
	})
	if !handled || got != acpdriver.CancelPermission {
		t.Fatalf("fallback cancel = (%q, %v), want (%q, true)", got, handled, acpdriver.CancelPermission)
	}
}

func TestReviewerSubmitAllowed(t *testing.T) {
	const worker = "emberswarm-207"
	tests := []struct {
		name    string
		goos    string
		worker  string
		command string
		want    bool
	}{
		{"post-github", "linux", worker, `printf '%s' '{"body":"it'\''s; ok"}' | ao review post-github --session emberswarm-207`, true},
		{"submit", "linux", worker, "printf '%s' '# Review\nLGTM' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --review-id 42 --body -", true},
		{"post-github for another worker", "linux", worker, `printf '%s' '{}' | ao review post-github --session other`, false},
		{"post-github without a worker", "linux", worker, `printf '%s' '{}' | ao review post-github`, false},
		{"unknown worker", "linux", "", `printf '%s' '{}' | ao review post-github --session `, false},
		{"unsafe worker", "linux", "a b", `printf '%s' '{}' | ao review post-github --session a b`, false},
		{"command after post-github", "linux", worker, `printf '%s' '{}' | ao review post-github --session emberswarm-207; touch x`, false},
		{"command inside the body", "linux", worker, `printf '%s' ''$(touch x)'' | ao review post-github --session emberswarm-207`, false},
		{"body that leaves its quotes in fish", "linux", worker, `printf '%s' 'a\'\''; touch x; '\''b\' | ao review post-github --session emberswarm-207`, false},
		{"direct GitHub post", "linux", worker, `printf '%s' '{}' | gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id'`, false},
		{"direct GitHub post on Windows", "windows", worker, `'{}' | gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id'`, false},
		{"Windows form on POSIX", "linux", worker, `'touch' | ao review post-github --session emberswarm-207`, false},
		{"Windows post-github", "windows", worker, `'{"body":"LGTM"}' | ao review post-github --session emberswarm-207`, true},
		{"Windows submit", "windows", worker, `'"LGTM"' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body-json -`, true},
		{"Windows submit with printf", "windows", worker, `printf '%s' '"LGTM"' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body-json -`, true},
		{"Windows submit for another worker", "windows", worker, `'"LGTM"' | ao review submit --session other --run run-1 --verdict approved --body-json -`, false},
		{"Windows body that leaves its quotes", "windows", worker, `'"a'; touch x; '"' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body-json -`, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := reviewerSubmitAllowed(tc.command, tc.worker, tc.goos); got != tc.want {
				t.Fatalf("reviewerSubmitAllowed(%q) = %v, want %v", tc.command, got, tc.want)
			}
		})
	}
}
