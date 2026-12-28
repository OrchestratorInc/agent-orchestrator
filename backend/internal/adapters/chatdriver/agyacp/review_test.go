package agyacp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
			raw:  map[string]any{"CommandLine": "git diff main...HEAD"},
			want: "allow-once",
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
			raw:  map[string]any{"CommandLine": `printf '%s' 'LGTM' | ao review submit --session emberswarm-207 --run run-1 --verdict approved --body -`},
			want: "allow-once",
		},
		{
			name: "review submit pipe rejected for other worker",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": `printf '%s' 'LGTM' | ao review submit --session other-worker --run run-1 --verdict approved --body -`},
			want: "reject-once",
		},
		{
			name: "git diff with --output rejected",
			kind: acpsdk.ToolKindExecute,
			raw:  map[string]any{"CommandLine": "git diff --output=/tmp/evil.patch"},
			want: "reject-once",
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
