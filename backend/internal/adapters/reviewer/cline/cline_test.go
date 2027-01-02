package cline

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestReviewCommandUsesSystemPromptWithoutAutoApproval(t *testing.T) {
	root := t.TempDir()
	system := filepath.Join(root, "system.md")
	if err := os.WriteFile(system, []byte("review only"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := &Reviewer{resolveBinary: func(context.Context) (string, error) { return "/opt/cline", nil }}
	spec, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{TaskPromptRoot: root, SystemPromptFile: system, Prompt: "read task"})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(spec.Argv, []string{"/opt/cline", "-s", "review only"}) || spec.InitialMessage != "read task" {
		t.Fatalf("spec = %+v", spec)
	}
	promptless, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{})
	if err != nil {
		t.Fatal(err)
	}
	wantEnv := map[string]string{"CLINE_TRUST_WORKSPACE": "1", "CLINE_DISABLE_CLINE_PASS_NOTICE": "1"}
	if !maps.Equal(spec.Env, wantEnv) || !maps.Equal(promptless.Env, wantEnv) {
		t.Fatalf("env = %v and %v, want %v", spec.Env, promptless.Env, wantEnv)
	}
	for _, forbidden := range []string{"--auto-approve", "--yolo"} {
		if slices.Contains(spec.Argv, forbidden) {
			t.Fatalf("argv enables %q: %#v", forbidden, spec.Argv)
		}
	}
}

func TestErrorOriginStack(t *testing.T) {
	r := &Reviewer{resolveBinary: func(context.Context) (string, error) { return "/opt/cline", nil }}
	_, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{TaskPromptRoot: t.TempDir(), SystemPromptFile: filepath.Join(t.TempDir(), "missing.md")})
	errorstest.RequireOriginStack(t, err, "adapters/reviewer/cline")
}
